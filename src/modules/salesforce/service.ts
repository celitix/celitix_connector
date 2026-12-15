// Salesforce Sales Cloud: "Sign in with Salesforce" (authorization code with PKCE), a small
// REST client, and polling for new and changed records.
//
// Records are found by polling SystemModstamp, not by Change Data Capture (which needs the
// gRPC Pub/Sub API). Polling cannot see every intermediate change or any deletion.
// Tokens are only ever sent to Salesforce hosts, through the SSRF-safe client.
//
// Stored per connection: shopDomain "<instance host>/<org id>", clientId = the login host
// (login.salesforce.com or the org's My Domain), and in webhookStatus the poll state.
import { createHash, randomBytes } from "node:crypto";
import { Prisma, type Store } from "../../../generated/prisma/client";
import {
  decrypt,
  encrypt,
  randomId,
  safeEqual,
  sha256,
} from "../../lib/crypto";
import { env, features, salesforce as settings } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { type Rec, rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { type SafeResponse, safeRequest } from "../../lib/safeHttp";
import { addLog } from "../activity/activityLog";
import { drainSoon } from "../events/worker";
import { enabledEvents } from "../integrations/catalog";
import { OBJECTS, SALESFORCE_EVENTS, SYSTEM_FIELDS } from "./events";

const STATE_TTL_MS = 10 * 60_000;
/** A guess: a 401 refreshes early anyway. */
const TOKEN_LIFETIME_MS = 30 * 60_000;
/** Each poll re-reads a minute, so a late commit is not missed. */
const OVERLAP_MS = 60_000;
const PAGE_SIZE = 200;
/** Per object and poll; the rest is read at the next poll. */
const MAX_PAGES = 10;
const METADATA_TTL_MS = 10 * 60_000;
/** Modified this long after creation = it was updated. */
const CHANGED_AFTER_MS = 5_000;
const TICK_MS = 30_000;
const CONFLICT = "This Salesforce org is already connected to another account";

const LOGIN_HOST = "login.salesforce.com";
/** A customer's own My Domain (a sandbox signs in through name--x.sandbox.my.salesforce.com). */
const MY_DOMAIN =
  /^[a-z0-9][a-z0-9-]{1,60}(\.(sandbox|develop|scratch|demo|trailblaze))?\.my\.salesforce\.com$/;
/** Where a token may say the org lives. Tokens are only ever sent to such a host. */
const SALESFORCE_HOST =
  /^[a-z0-9][a-z0-9.-]{0,120}\.(salesforce\.com|force\.com)$/;
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const RECORD_ID = /^[A-Za-z0-9]{15,18}$/;
const NEXT_PAGE =
  /^\/services\/data\/v\d{1,3}\.\d\/query\/[A-Za-z0-9_-]{1,60}$/;

/** Swapped in tests; production always uses the SSRF-safe client. */
export const salesforceHttp = { request: safeRequest };

const trustedHost = (value: unknown): URL | null => {
  let url: URL;
  try {
    url = new URL(text(value) ?? "");
  } catch {
    return null;
  }
  const clean =
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    SALESFORCE_HOST.test(url.hostname);
  return clean ? url : null;
};

const loginHostOf = (store: Store) => {
  const host = store.clientId ?? "";
  return host === LOGIN_HOST || MY_DOMAIN.test(host) ? host : null;
};
const instanceOf = (store: Store) => {
  const host = store.shopDomain.split("/")[0] ?? "";
  if (!SALESFORCE_HOST.test(host))
    throw new HttpError(409, "Reconnect Salesforce first");
  return host;
};

/** Salesforce's time ("2026-12-09T10:00:00.000+0000") in milliseconds. */
const toMs = (value: unknown) =>
  Date.parse((text(value) ?? "").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));

const definitionOf = (name: string) =>
  SALESFORCE_EVENTS.find((e) => e.event === name);

// ---- HTTP ----

/** Errors are 400 (the user's org), 409, 429 or 502; never 401, which is the panel's. */
const send = async (
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; data: unknown }> => {
  let response: SafeResponse;
  try {
    response = await salesforceHttp.request(url, options);
  } catch {
    throw new HttpError(
      502,
      "Could not reach Salesforce: the request failed or timed out",
    );
  }
  let data: unknown = null;
  try {
    if (response.text) data = JSON.parse(response.text);
  } catch {
    throw new HttpError(502, `Salesforce responded with ${response.status}`);
  }
  return { status: response.status, data };
};

class SalesforceTokenError extends HttpError {
  constructor(readonly code: string) {
    super(
      400,
      `Salesforce rejected the sign-in (${code.slice(0, 60)}). Please connect again.`,
    );
  }
}

const tokenRequest = async (host: string, params: Record<string, string>) => {
  const { data } = await send(`https://${host}/services/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const result = rec(data);
  if (!text(result.access_token))
    throw new SalesforceTokenError(text(result.error) ?? "no token");
  return result;
};

/** Concurrent refreshes for a connection are shared. */
const refreshing = new Map<number, Promise<string>>();

const accessToken = async (store: Store): Promise<string> => {
  const fresh = await prisma.store.findFirst({
    where: { id: store.id, userSrno: store.userSrno, platform: "salesforce" },
  });
  if (!fresh || fresh.status !== "active")
    throw new HttpError(409, "Reconnect Salesforce first");
  const current = decrypt(fresh.accessTokenEnc);
  if (current && (fresh.tokenExpiresAt?.getTime() ?? 0) > Date.now() + 60_000)
    return current;

  const running = refreshing.get(fresh.id);
  if (running) return running;
  const task = (async () => {
    const refreshToken = decrypt(fresh.refreshTokenEnc);
    const host = loginHostOf(fresh);
    if (!refreshToken || !host)
      throw new HttpError(409, "Reconnect Salesforce first");
    try {
      const data = await tokenRequest(host, {
        grant_type: "refresh_token",
        client_id: env.SF_CLIENT_ID,
        client_secret: env.SF_CLIENT_SECRET,
        refresh_token: refreshToken,
      });
      const token = text(data.access_token) ?? "";
      const rotated = text(data.refresh_token);
      await prisma.store.update({
        where: { id: fresh.id },
        data: {
          accessTokenEnc: encrypt(token),
          tokenExpiresAt: new Date(Date.now() + TOKEN_LIFETIME_MS),
          ...(rotated ? { refreshTokenEnc: encrypt(rotated) } : {}),
        },
      });
      return token;
    } catch (error) {
      if (
        error instanceof SalesforceTokenError &&
        error.code === "invalid_grant"
      ) {
        await prisma.store.update({
          where: { id: fresh.id },
          data: { status: "reauth_required", accessTokenEnc: null },
        });
        await addLog(
          fresh,
          "error",
          "auth",
          "Salesforce no longer accepts this connection. Reconnect it.",
        );
        throw new HttpError(
          409,
          "Salesforce access was revoked or expired. Reconnect the account.",
        );
      }
      throw error;
    } finally {
      refreshing.delete(fresh.id);
    }
  })();
  refreshing.set(fresh.id, task);
  return task;
};

/**
 * `path` is relative to /services/data/<version>, or absolute with `absolute` (the
 * version list and a query's next page). Only the store's own Salesforce host is called.
 */
const call = async (
  store: Store,
  path: string,
  { absolute = false } = {},
): Promise<unknown> => {
  if (!path.startsWith("/") || path.includes("..") || path.includes("//"))
    throw new HttpError(400, "Invalid Salesforce path");
  const url = `https://${instanceOf(store)}${absolute ? "" : `/services/data/${settings.apiVersion}`}${path}`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { status, data } = await send(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${await accessToken(store)}`,
        Accept: "application/json",
      },
    });
    // The session may simply have expired: refresh once and ask again.
    if (status === 401 && attempt === 0) {
      await prisma.store.update({
        where: { id: store.id },
        data: { tokenExpiresAt: new Date(0) },
      });
      continue;
    }
    if (status >= 200 && status < 300) return data;
    const code = Array.isArray(data) ? text(rec(data[0]).errorCode) : null;
    if (status === 403 && code === "REQUEST_LIMIT_EXCEEDED")
      throw new HttpError(
        429,
        "The Salesforce API limit of this org is used up. Try again later.",
      );
    throw new HttpError(
      502,
      `Salesforce error: ${(code ?? `status ${status}`).slice(0, 100)}`,
    );
  }
  throw new HttpError(502, "Salesforce did not accept the access token");
};

/** The fields of an object this user may read, from describe; cached for a while. */
const metadata = new Map<string, { at: number; fields: string[] }>();

const readableFields = async (store: Store, object: string) => {
  const definition = Object.hasOwn(OBJECTS, object) ? OBJECTS[object] : null;
  if (!definition) throw new HttpError(400, "Unsupported Salesforce object");
  const key = `${store.id}:${object}`;
  const cached = metadata.get(key);
  if (cached && cached.at > Date.now() - METADATA_TTL_MS) return cached.fields;
  const describe = rec(await call(store, `/sobjects/${object}/describe`));
  if (describe.queryable !== true)
    throw new HttpError(
      409,
      `${object} cannot be read with this Salesforce account`,
    );
  const have = new Set(
    (Array.isArray(describe.fields) ? describe.fields : []).map((f) =>
      text(rec(f).name),
    ),
  );
  const fields = [...SYSTEM_FIELDS, ...definition.fields].filter(
    (name) => have.has(name) && IDENTIFIER.test(name),
  );
  if (!SYSTEM_FIELDS.every((name) => fields.includes(name)))
    throw new HttpError(
      409,
      `${object} has no change time to look for new records`,
    );
  metadata.set(key, { at: Date.now(), fields });
  return fields;
};

/** Proves the access works and that the org offers the pinned API version. */
const check = async (store: Store) => {
  const versions = await call(store, "/services/data/", { absolute: true });
  if (
    !Array.isArray(versions) ||
    !versions.some((v) => `v${text(rec(v).version)}` === settings.apiVersion)
  ) {
    throw new HttpError(
      409,
      `This Salesforce org does not offer API ${settings.apiVersion}. Set SF_API_VERSION.`,
    );
  }
  await call(store, "/limits");
};

// ---- poll state ----

interface PollState {
  failed: { topic: string; error: string }[];
  /** Per object: the newest SystemModstamp seen (ms). */
  watermarks: Record<string, number>;
  /** Per object: when its events were switched on; nothing older is sent. */
  startedAt: Record<string, number>;
  stats: Record<string, Rec>;
  syncedAt: number;
  lastPollAt: number;
  nextPollAt: number;
}

const numbers = (value: unknown): Record<string, number> =>
  Object.fromEntries(
    Object.entries(rec(value)).flatMap(([k, v]) =>
      Object.hasOwn(OBJECTS, k) && Number.isFinite(Number(v))
        ? [[k, Number(v)]]
        : [],
    ),
  );

const stateOf = (store: Store): PollState => {
  const s = rec(store.webhookStatus);
  return {
    failed: (Array.isArray(s.failed) ? s.failed : []).map((f) => ({
      topic: text(rec(f).topic) ?? "",
      error: text(rec(f).error) ?? "",
    })),
    watermarks: numbers(s.watermarks),
    startedAt: numbers(s.startedAt),
    stats: rec(s.stats) as Record<string, Rec>,
    syncedAt: Number(s.syncedAt) || 0,
    lastPollAt: Number(s.lastPollAt) || 0,
    nextPollAt: Number(s.nextPollAt) || 0,
  };
};

/** "registered" is what the panel shows as working: the chosen events not failing. */
const saveState = (
  store: Store,
  state: PollState,
  events = enabledEvents(store),
) => {
  const registered = events
    .map((name) => definitionOf(name)?.topic)
    .filter(
      (topic): topic is string =>
        Boolean(topic) && !state.failed.some((f) => f.topic === topic),
    );
  return prisma.store.update({
    where: { id: store.id },
    data: {
      webhookStatus: {
        ...state,
        registered,
      } as unknown as Prisma.InputJsonValue,
    },
  });
};

const objectsOf = (events: string[]) => [
  ...new Set(
    events.flatMap((name) => {
      const object = definitionOf(name)?.object;
      return object ? [object] : [];
    }),
  ),
];

// ---- polling ----

const soql = (object: string, fields: string[], sinceMs: number) =>
  `SELECT ${fields.join(",")} FROM ${object} WHERE SystemModstamp >= ${new Date(sinceMs).toISOString()} ` +
  `ORDER BY SystemModstamp ASC, Id ASC LIMIT ${PAGE_SIZE}`;

/** Reads what changed in one object and queues an event for each new or updated record. */
const pollObject = async (store: Store, object: string, state: PollState) => {
  const fields = await readableFields(store, object);
  const name = OBJECTS[object]?.name ?? "";
  const watermark = state.watermarks[object] ?? Date.now();
  const startedAt = state.startedAt[object] ?? Date.now();
  const wanted = new Set(enabledEvents(store));
  const creating = wanted.has(`${name}_created`);
  const updating = wanted.has(`${name}_updated`);

  let page = rec(
    await call(
      store,
      `/query?q=${encodeURIComponent(soql(object, fields, watermark - OVERLAP_MS))}`,
    ),
  );
  let latest = watermark;
  let queued = 0;
  let seen = 0;
  for (let n = 1; ; n += 1) {
    for (const raw of Array.isArray(page.records) ? page.records : []) {
      const record = rec(raw);
      seen += 1;
      const id = text(record.Id) ?? "";
      if (!RECORD_ID.test(id)) continue;
      const created = toMs(record.CreatedDate);
      const modified = toMs(record.SystemModstamp);
      if (Number.isNaN(modified)) continue;
      latest = Math.max(latest, modified);
      // Only the fields asked for are kept (no "attributes" or anything else).
      const row = Object.fromEntries(
        fields.flatMap((f) => (record[f] == null ? [] : [[f, record[f]]])),
      );
      const enqueue = async (operation: string, identity: string) => {
        const topic = `${object}.${operation}`;
        const inserted = await prisma.event
          .create({
            data: {
              userSrno: store.userSrno,
              storeId: store.id,
              // The same record (or change) is stored once, however often it is read.
              webhookId: sha256(`${topic}:${identity}`),
              topic,
              resourceId: id,
              customerId: id,
              payloadEnc: encrypt(JSON.stringify(row)) ?? "",
              reference: id,
              nextAttemptAt: new Date(),
            },
            select: { id: true },
          })
          .catch((error: unknown) => {
            if (rec(error).code === "P2002") return null;
            throw error;
          });
        if (inserted) queued += 1;
      };
      // Nothing from before the event was switched on: no history is ever sent.
      if (creating && created >= startedAt) await enqueue("create", id);
      if (
        updating &&
        modified >= startedAt &&
        modified - created > CHANGED_AFTER_MS
      )
        await enqueue("update", `${id}:${modified}`);
    }
    const next = text(page.nextRecordsUrl);
    if (!next || n >= MAX_PAGES) break;
    if (!NEXT_PAGE.test(next))
      throw new HttpError(502, "Unexpected next page from Salesforce");
    page = rec(await call(store, next, { absolute: true }));
  }
  return {
    queued,
    seen,
    watermark: latest,
    since: watermark - OVERLAP_MS,
    more: Boolean(text(page.nextRecordsUrl)),
  };
};

const polling = new Set<number>();

/** Looks for new and changed records of one connection. Returns how many were queued. */
const pollStore = async (store: Store): Promise<number> => {
  if (polling.has(store.id)) return 0;
  polling.add(store.id);
  try {
    const state = stateOf(store);
    const failed: PollState["failed"] = [];
    let queued = 0;
    let again = false;
    for (const object of objectsOf(enabledEvents(store))) {
      const topics = SALESFORCE_EVENTS.filter((e) => e.object === object).map(
        (e) => e.topic,
      );
      if (!state.watermarks[object]) {
        // Just switched on: start from now, so old records are not messaged.
        state.watermarks[object] = Date.now();
        state.startedAt[object] = Date.now();
        continue;
      }
      try {
        const result = await pollObject(store, object, state);
        queued += result.queued;
        state.watermarks[object] = result.watermark;
        // What the last look found, to see why nothing was sent: counts and times only.
        state.stats[object] = {
          seen: result.seen,
          queued: result.queued,
          since: result.since,
          at: Date.now(),
        };
        again = again || result.more;
      } catch (error) {
        const message =
          error instanceof HttpError ? error.message : "Reading failed";
        for (const topic of topics) failed.push({ topic, error: message });
        await addLog(
          store,
          "warn",
          "webhooks",
          `Could not read ${object}: ${message}`,
        );
      }
    }
    const fresh = await prisma.store.findFirst({
      where: { id: store.id, userSrno: store.userSrno },
    });
    // Disconnected while reading: nothing is written back.
    if (fresh?.status !== "active") return queued;
    await saveState(fresh, {
      ...state,
      failed,
      lastPollAt: Date.now(),
      syncedAt: Date.now(),
      nextPollAt: Date.now() + (again ? 0 : settings.pollSeconds * 1000),
    });
    if (queued) {
      await prisma.store.update({
        where: { id: store.id },
        data: { lastWebhookAt: new Date() },
      });
      logger.info(
        {
          userSrno: store.userSrno,
          connector: "salesforce",
          connectionId: store.id,
          queued,
        },
        `salesforce_${store.userSrno} records found: ${queued}`,
      );
      drainSoon();
    }
    return queued;
  } finally {
    polling.delete(store.id);
  }
};

/** Every active connection with events on, when its next look is due. */
export const pollDue = async () => {
  const stores = await prisma.store.findMany({
    where: { platform: "salesforce", status: "active" },
  });
  for (const store of stores) {
    if (!enabledEvents(store).length) continue;
    if (stateOf(store).nextPollAt > Date.now()) continue;
    try {
      await pollStore(store);
    } catch (err) {
      logger.warn({ err, storeId: store.id }, "Salesforce polling failed");
      const fresh = await prisma.store.findFirst({
        where: { id: store.id, userSrno: store.userSrno },
      });
      if (fresh?.status === "active")
        await saveState(fresh, {
          ...stateOf(fresh),
          nextPollAt: Date.now() + settings.pollSeconds * 1000,
        });
    }
  }
};

let timer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;

const tick = () => {
  running ??= pollDue()
    .catch((err: unknown) => {
      logger.error({ err }, "Salesforce polling failed");
    })
    .finally(() => {
      running = null;
    });
  return running;
};

export const startPolling = () => {
  if (timer) return;
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref();
};

export const stopPolling = async () => {
  if (timer) clearInterval(timer);
  timer = null;
  await running;
};

// ---- Sign in with Salesforce ----

const loginHostFrom = (body: Rec) => {
  const environment = text(body.environment) ?? "production";
  if (environment === "production") return LOGIN_HOST;
  if (environment === "custom") {
    const host = (text(body.myDomain) ?? "")
      .toLowerCase()
      .replace(/^https:\/\//, "")
      .replace(/\/+$/, "");
    if (MY_DOMAIN.test(host)) return host;
    throw new HttpError(
      400,
      "Enter your My Domain like yourcompany.my.salesforce.com",
    );
  }
  throw new HttpError(400, "Choose production or your My Domain");
};

export const startOauth = async (userSrno: string, body: unknown) => {
  if (!features.salesforceOauthEnabled)
    throw new HttpError(
      409,
      "Sign in with Salesforce is not configured on the server",
    );
  const host = loginHostFrom(rec(body));
  const state = randomId();
  const verifier = randomBytes(48).toString("base64url");
  await prisma.oauthState.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });
  await prisma.oauthState.create({
    data: {
      stateHash: sha256(state),
      userSrno,
      platform: "salesforce",
      shopDomain: host,
      // The PKCE verifier stays here until the code is parked.
      codeEnc: encrypt(JSON.stringify({ verifier })),
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    },
  });
  const query = new URLSearchParams({
    response_type: "code",
    client_id: env.SF_CLIENT_ID,
    redirect_uri: settings.redirectUri,
    scope: "api refresh_token",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  return {
    authorizeUrl: `https://${host}/services/oauth2/authorize?${query.toString()}`,
  };
};

/**
 * Called by Salesforce's redirect (no panel session): the code is only parked here,
 * encrypted with the verifier, until the account that started the flow completes it.
 */
export const parkOauthCode = async (p: { state: unknown; code: unknown }) => {
  const { state, code } = p;
  if (typeof state !== "string" || !state || state.length > 128) return null;
  if (typeof code !== "string" || !code || code.length > 2048) return null;
  const stateHash = sha256(state);
  const live = {
    stateHash,
    platform: "salesforce",
    expiresAt: { gte: new Date() },
  };
  const row = await prisma.oauthState.findFirst({ where: live });
  const stored = rec(JSON.parse(decrypt(row?.codeEnc) ?? "null"));
  if (!row) return null;
  // The same redirect can arrive twice: give the same answer for the same code.
  if (row.pendingId)
    return typeof stored.code === "string" && safeEqual(stored.code, code)
      ? row.pendingId
      : null;
  const verifier = text(stored.verifier);
  if (!verifier) return null;
  const pendingId = randomId();
  const { count } = await prisma.oauthState.updateMany({
    where: { ...live, pendingId: null },
    data: {
      pendingId,
      codeEnc: encrypt(JSON.stringify({ code, verifier })),
    },
  });
  return count === 1 ? pendingId : null;
};

const identityOf = async (data: Rec) => {
  const url = trustedHost(data.id);
  const match = url?.pathname.match(
    /^\/id\/([A-Za-z0-9]{15,18})\/([A-Za-z0-9]{15,18})$/,
  );
  if (!url || !match?.[1])
    throw new HttpError(
      502,
      "Salesforce returned an unexpected identity address",
    );
  const { status, data: identity } = await send(url.href, {
    headers: {
      Authorization: `Bearer ${text(data.access_token) ?? ""}`,
      Accept: "application/json",
    },
  });
  if (status !== 200 || !identity)
    throw new HttpError(502, "Could not read the Salesforce identity");
  return { orgId: match[1], identity: rec(identity) };
};

const saveAccount = async (
  userSrno: string,
  host: string,
  data: Rec,
): Promise<Store> => {
  const instance = trustedHost(data.instance_url);
  if (!instance)
    throw new HttpError(
      502,
      "Salesforce returned an unexpected instance address",
    );
  const refreshToken = text(data.refresh_token);
  if (!refreshToken)
    throw new HttpError(
      400,
      "Salesforce did not return a refresh token. Allow refresh_token in the app's scopes.",
    );
  const { orgId, identity } = await identityOf(data);
  const domain = `${instance.hostname}/${orgId}`;
  const username = (text(identity.username) ?? orgId).slice(0, 80);
  const fields = {
    userSrno,
    platform: "salesforce",
    shopDomain: domain,
    email: text(identity.email)?.slice(0, 200) ?? null,
    authType: "oauth",
    clientId: host,
    scopes: (text(data.scope) ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .join(",")
      .slice(0, 2000),
    accessTokenEnc: encrypt(text(data.access_token)),
    refreshTokenEnc: encrypt(refreshToken),
    tokenExpiresAt: new Date(Date.now() + TOKEN_LIFETIME_MS),
    webhookStatus: Prisma.DbNull,
    status: "active",
    connectedAt: new Date(),
  };

  // One org belongs to one account; a disconnected one may be claimed by proving access.
  let existing: Store | null = null;
  let store: Store;
  try {
    store = await prisma.$transaction(async (tx) => {
      const found = await tx.store.findUnique({
        where: { shopDomain: domain },
      });
      if (
        found &&
        found.userSrno === userSrno &&
        found.platform === "salesforce"
      ) {
        existing = found;
        return tx.store.update({ where: { id: found.id }, data: fields });
      }
      if (found) {
        if (found.status !== "disconnected") throw new HttpError(409, CONFLICT);
        // Released by its previous owner: its history goes with it.
        await tx.store.delete({ where: { id: found.id } });
      }
      return tx.store.create({
        data: {
          ...fields,
          name: `Salesforce (${username})`,
          enabledEvents: [],
        },
      });
    });
  } catch (error) {
    if (rec(error).code === "P2002") throw new HttpError(409, CONFLICT);
    throw error;
  }
  try {
    await check(store);
  } catch (error) {
    // Without usable access nothing is left connected.
    if (existing)
      await prisma.store.update({
        where: { id: store.id },
        data: { status: "reauth_required" },
      });
    else await prisma.store.delete({ where: { id: store.id } });
    throw error;
  }
  await addLog(
    store,
    "info",
    "auth",
    existing ? "Account reconnected" : "Account connected",
  );
  // Events that were on before reconnecting start from now.
  return saveState(store, {
    ...stateOf(store),
    syncedAt: Date.now(),
  });
};

/** Single use, and only for the account that started the flow. */
export const completeOauth = async (userSrno: string, pendingId: unknown) => {
  const invalid = () =>
    new HttpError(
      400,
      "This connection request is invalid or has expired. Please connect again.",
    );
  if (typeof pendingId !== "string" || !pendingId || pendingId.length > 64)
    throw invalid();
  const record = await prisma.$transaction(async (tx) => {
    const row = await tx.oauthState.findFirst({
      where: {
        pendingId,
        userSrno,
        platform: "salesforce",
        expiresAt: { gte: new Date() },
      },
    });
    if (!row) return null;
    const { count } = await tx.oauthState.deleteMany({
      where: { stateHash: row.stateHash },
    });
    return count === 1 ? row : null;
  });
  const parked = rec(JSON.parse(decrypt(record?.codeEnc) ?? "null"));
  const host = record?.shopDomain ?? "";
  const code = text(parked.code);
  const verifier = text(parked.verifier);
  if (
    !record ||
    !code ||
    !verifier ||
    (host !== LOGIN_HOST && !MY_DOMAIN.test(host))
  )
    throw invalid();
  const data = await tokenRequest(host, {
    grant_type: "authorization_code",
    code,
    client_id: env.SF_CLIENT_ID,
    client_secret: env.SF_CLIENT_SECRET,
    redirect_uri: settings.redirectUri,
    code_verifier: verifier,
  });
  return saveAccount(userSrno, host, data);
};

// ---- connector ----

export const verify = async (store: Store) => {
  await check(store);
  await addLog(store, "info", "auth", "Connection verified");
  return store;
};

/** Nothing is registered at Salesforce; "sync" reads what changed right now. */
export const syncWebhooks = async (store: Store) => {
  await pollStore(store);
  return (
    (await prisma.store.findFirst({
      where: { id: store.id, userSrno: store.userSrno },
    })) ?? store
  );
};

export const setEvents = async (store: Store, requested: unknown) => {
  if (
    !Array.isArray(requested) ||
    requested.some((name) => typeof name !== "string" || !definitionOf(name))
  ) {
    throw new HttpError(400, "Choose supported events only");
  }
  if (store.status !== "active")
    throw new HttpError(409, "Reconnect the account first");
  const chosen = [...new Set(requested as string[])];
  const failed: PollState["failed"] = [];
  // An object this user cannot read is reported, and its events are not switched on.
  const readable = new Set<string>();
  for (const object of objectsOf(chosen)) {
    try {
      await readableFields(store, object);
      readable.add(object);
    } catch (error) {
      const message =
        error instanceof HttpError ? error.message : "Reading failed";
      for (const e of SALESFORCE_EVENTS.filter((x) => x.object === object))
        failed.push({ topic: e.topic, error: message });
    }
  }
  const confirmed = chosen.filter((name) =>
    readable.has(definitionOf(name)?.object ?? ""),
  );
  const removed = enabledEvents(store).filter((n) => !confirmed.includes(n));

  const state = stateOf(store);
  const needed = objectsOf(confirmed);
  for (const object of Object.keys(state.watermarks)) {
    if (!needed.includes(object)) {
      delete state.watermarks[object];
      delete state.startedAt[object];
      delete state.stats[object];
    }
  }
  for (const object of needed) {
    // Switched on now: start from now, so old records are not messaged.
    if (!state.watermarks[object]) {
      state.watermarks[object] = Date.now();
      state.startedAt[object] = Date.now();
    }
  }
  const [updated] = await prisma.$transaction([
    prisma.store.update({
      where: { id: store.id },
      data: { enabledEvents: confirmed },
    }),
    prisma.messageRule.updateMany({
      where: {
        storeId: store.id,
        userSrno: store.userSrno,
        event: { in: removed },
      },
      data: { enabled: false },
    }),
  ]);
  if (failed[0])
    await addLog(
      store,
      "warn",
      "webhooks",
      `Salesforce events failed: ${failed[0].error}`,
    );
  await addLog(
    store,
    "info",
    "webhooks",
    `Events updated: ${confirmed.length} enabled`,
  );
  return saveState(
    updated,
    { ...state, failed, syncedAt: Date.now() },
    confirmed,
  );
};

/** First call disconnects and keeps the history; a second call removes the account. */
export const disconnect = async (store: Store) => {
  if (store.status === "disconnected") {
    await prisma.store.delete({ where: { id: store.id } });
    return { removed: true, webhooksRemoved: true, mappingsDisabled: true };
  }
  let revoked = true;
  const refreshToken = decrypt(store.refreshTokenEnc);
  const host = loginHostOf(store);
  if (refreshToken && host) {
    try {
      await send(`https://${host}/services/oauth2/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: refreshToken }).toString(),
      });
    } catch (err) {
      revoked = false;
      logger.warn(
        { err, storeId: store.id },
        "Could not revoke the Salesforce token",
      );
    }
  }
  await prisma.$transaction([
    prisma.messageRule.updateMany({
      where: { storeId: store.id, userSrno: store.userSrno },
      data: { enabled: false },
    }),
    prisma.store.update({
      where: { id: store.id },
      data: {
        status: "disconnected",
        accessTokenEnc: null,
        refreshTokenEnc: null,
        tokenExpiresAt: null,
        webhookStatus: Prisma.DbNull,
      },
    }),
  ]);
  for (const key of metadata.keys())
    if (key.startsWith(`${store.id}:`)) metadata.delete(key);
  await addLog(store, revoked ? "info" : "warn", "auth", "Disconnected");
  return { removed: false, webhooksRemoved: revoked, mappingsDisabled: true };
};

export const salesforceConnector = {
  verify,
  syncWebhooks,
  setEvents,
  disconnect,
};
