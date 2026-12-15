// Zoho CRM: connecting by sign-in or with a Self Client, its notification channels, and
// reading the records they name (notifications carry only record ids).
import type { Store } from "../../../generated/prisma/client";
import { decrypt, sha256 } from "../../lib/crypto";
import { env, features } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { type Rec, rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { addLog } from "../activity/activityLog";
import { enabledEvents } from "../integrations/catalog";
import {
  assertAvailable,
  disconnectAccount,
  saveAccount,
  saveEvents,
} from "./account";
import {
  accessToken,
  credential,
  type Region,
  regionNamed,
  regionOf,
  redirectUri,
  secretFor,
  send,
  startSignIn,
  takeSignIn,
  tokenRequest,
} from "./client";
import {
  CRM_EVENTS,
  CRM_FIELDS,
  CRM_LINKS,
  CRM_PERSON_FIELDS,
  type CrmEvent,
  pick,
} from "./events";

const DAY = 24 * 60 * 60_000;
const LIFETIME = 6 * DAY; // Zoho allows at most one week.
const RENEW_BELOW = 2 * DAY;
const RENEW_EVERY = 60 * 60_000;
const CONFLICT =
  "This Zoho CRM account is already connected to another account";

const SCOPES = [
  "ZohoCRM.notifications.ALL",
  ...Object.keys(CRM_FIELDS).map(
    (module) => `ZohoCRM.modules.${module.toLowerCase()}.READ`,
  ),
].join(",");

/** Zoho record ids are digits; they go into URL paths, so nothing else is accepted. */
export const RECORD_ID = /^\d{1,30}$/;

const api = async (
  store: Store,
  path: string,
  { method = "GET", body }: { method?: string; body?: Rec } = {},
): Promise<Rec> => {
  const { status, data } = await send(
    `https://${regionOf(store).api}/crm/v8/${path}`,
    {
      method,
      headers: {
        Authorization: `Zoho-oauthtoken ${await accessToken(store)}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
  );
  const watch = Array.isArray(data.watch) ? data.watch.map(rec) : [];
  const failed = watch.find((item) => item.status === "error");
  if (status < 200 || status >= 300 || failed) {
    const code = text(failed?.code) ?? text(data.code) ?? `status ${status}`;
    throw new HttpError(502, `Zoho error: ${code.slice(0, 100)}`);
  }
  return data;
};

/** Proves the access works; Zoho answers 204 when there are no leads. */
const check = (store: Store) => api(store, "Leads?fields=Last_Name&per_page=1");

/** One channel per event; the number is stable so it can be renewed and removed. */
export const channelId = (store: { id: number }, definition: CrmEvent) =>
  String(
    1_000_000_000_000 + store.id * 100 + CRM_EVENTS.indexOf(definition) + 1,
  );

/** When each topic's channel expires (ms), kept with the webhook status. */
const expiryOf = (store: Store): Record<string, number> =>
  Object.fromEntries(
    Object.entries(rec(rec(store.webhookStatus).expiry)).flatMap(([t, v]) =>
      typeof v === "number" ? [[t, v]] : [],
    ),
  );

const channel = (store: Store, definition: CrmEvent) => {
  const token = decrypt(store.webhookSecretEnc);
  if (!token) throw new HttpError(409, "Reconnect the account first");
  return {
    watch: [
      {
        channel_id: channelId(store, definition),
        events: [definition.topic],
        notify_url: `${env.PUBLIC_URL}/webhooks/zoho/${store.id}`,
        token,
        channel_expiry: new Date(Date.now() + LIFETIME)
          .toISOString()
          .replace(/\.\d+Z$/, "+00:00"),
      },
    ],
  };
};

const removeChannel = (store: Store, definition: CrmEvent) =>
  api(store, `actions/watch?channel_ids=${channelId(store, definition)}`, {
    method: "DELETE",
  });

/** Leaves one live channel per selected event, renewing those close to expiry. */
const sync = async (store: Store, events = enabledEvents(store)) => {
  if (!features.webhooksEnabled) {
    throw new HttpError(
      409,
      "Webhooks need PUBLIC_URL to be a public https:// address",
    );
  }
  const now = Date.now();
  const expiry = expiryOf(store);
  const failed: { topic: string; error: string }[] = [];
  for (const definition of CRM_EVENTS) {
    const { topic } = definition;
    const wanted = events.includes(definition.event);
    const until = expiry[topic] ?? 0;
    try {
      if (wanted && until <= now + RENEW_BELOW) {
        const body = channel(store, definition);
        // PATCH renews a live channel; one that is gone has to be created again.
        const renewed =
          until > now &&
          (await api(store, "actions/watch", { method: "PATCH", body }).then(
            () => true,
            () => false,
          ));
        if (!renewed)
          await api(store, "actions/watch", { method: "POST", body });
        expiry[topic] = now + LIFETIME;
      }
      if (!wanted && until) {
        if (until > now) await removeChannel(store, definition);
        delete expiry[topic];
      }
    } catch (error) {
      failed.push({ topic, error: (error as Error).message });
      if ((expiry[topic] ?? 0) <= now) delete expiry[topic];
    }
  }
  const registered = Object.keys(expiry);
  const updated = await prisma.store.update({
    where: { id: store.id },
    data: {
      webhookStatus: { registered, failed, expiry, syncedAt: now },
    },
  });
  if (failed.length)
    await addLog(
      store,
      "warn",
      "webhooks",
      `Zoho channels failed: ${failed[0]?.error ?? ""}`,
    );
  return updated;
};

const domainOf = (region: Region, key: string) =>
  `${region.api}/${sha256(key).slice(0, 8)}`;

/** Self Client: the user supplies their own client and a one-time grant code. */
export const connect = async (userSrno: string, body: Rec): Promise<Store> => {
  const region = regionNamed(body.region);
  const clientId = credential(body.clientId, "Client ID");
  const clientSecret = credential(body.clientSecret, "Client secret");
  const code = credential(body.code, "grant code");
  // One connection per client, without showing the client id.
  const domain = domainOf(region, clientId);
  await assertAvailable(domain, userSrno, CONFLICT);
  const tokens = await tokenRequest(region, {
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    code,
  });
  return saveAccount({
    userSrno,
    platform: "zoho",
    domain,
    authType: "self_client",
    clientId,
    clientSecret,
    tokens,
    name: (text(body.name) ?? "").trim().slice(0, 100),
    fallbackName: "Zoho CRM",
    conflict: CONFLICT,
    check,
    sync: (s) => sync(s),
  });
};

/** Sign in with Zoho: returns Zoho's permission page. */
export const startOauth = (userSrno: string, body: Rec) =>
  startSignIn(userSrno, "zoho", body.region, "", SCOPES);

export const completeOauth = async (userSrno: string, pendingId: unknown) => {
  const { code, regionName } = await takeSignIn(userSrno, "zoho", pendingId);
  const region = regionNamed(regionName);
  const clientSecret = secretFor(regionName);
  const tokens = await tokenRequest(region, {
    grant_type: "authorization_code",
    client_id: env.ZOHO_CLIENT_ID,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri(),
  });
  // The client is shared by every user, so the panel account is part of the key.
  const domain = domainOf(region, `${env.ZOHO_CLIENT_ID}:${userSrno}`);
  return saveAccount({
    userSrno,
    platform: "zoho",
    domain,
    authType: "oauth",
    clientId: env.ZOHO_CLIENT_ID,
    clientSecret,
    tokens,
    name: "",
    fallbackName: "Zoho CRM",
    conflict: CONFLICT,
    check,
    sync: (s) => sync(s),
  });
};

export const verify = async (store: Store) => {
  await check(store);
  await addLog(store, "info", "auth", "Connection verified");
  return store;
};

export const syncWebhooks = (store: Store) => sync(store);

/** Saves only the events whose channels Zoho accepted. */
export const setEvents = async (store: Store, requested: unknown) => {
  if (
    !Array.isArray(requested) ||
    requested.length > 50 ||
    requested.some((name) => !CRM_EVENTS.some((e) => e.event === name))
  ) {
    throw new HttpError(400, "Choose supported events only");
  }
  if (store.status !== "active")
    throw new HttpError(409, "Reconnect the account first");
  const chosen = [...new Set(requested as string[])];
  const expiry = expiryOf(await sync(store, chosen));
  const confirmed = chosen.filter((name) => {
    const topic = CRM_EVENTS.find((e) => e.event === name)?.topic;
    return topic ? Boolean(expiry[topic]) : false;
  });
  return saveEvents(store, enabledEvents(store), confirmed);
};

export const disconnect = (store: Store) =>
  disconnectAccount(store, async () => {
    const now = Date.now();
    const expiry = expiryOf(store);
    let removed = true;
    for (const definition of CRM_EVENTS.filter(
      (e) => (expiry[e.topic] ?? 0) > now,
    )) {
      try {
        await removeChannel(store, definition);
      } catch (error) {
        removed = false;
        logger.warn(
          { err: error, storeId: store.id },
          "Could not remove a Zoho channel",
        );
      }
    }
    return removed;
  });

/** The stored record: its own fields, plus the linked person's contact details. */
export const fetchRecord = async (
  store: Store,
  module: string,
  id: string,
): Promise<Rec> => {
  const read = async (from: string, recordId: string) => {
    const fields = [...(CRM_FIELDS[from] ?? []), ...(CRM_LINKS[from] ?? [])];
    const data = await api(
      store,
      `${from}/${recordId}?fields=${fields.join(",")}`,
    );
    return rec(Array.isArray(data.data) ? data.data[0] : null);
  };
  const record = await read(module, id);
  const kept = { id, ...pick(record, CRM_FIELDS[module] ?? []) };
  for (const link of CRM_LINKS[module] ?? []) {
    const linked = text(rec(record[link]).id) ?? "";
    // Who_Id is a contact; What_Id names its module in $se_module.
    const target = link === "What_Id" ? text(record.$se_module) : "Contacts";
    if (
      !RECORD_ID.test(linked) ||
      !target ||
      !["Leads", "Contacts", "Accounts"].includes(target)
    )
      continue;
    const person = await read(target, linked);
    return { ...kept, ...pick(person, CRM_PERSON_FIELDS) };
  }
  return kept;
};

/** Zoho channels live for less than a week, so they are renewed regularly. */
export const renewAll = async () => {
  if (!features.webhooksEnabled) return;
  const stores = await prisma.store.findMany({
    where: { platform: "zoho", status: "active" },
  });
  for (const store of stores) {
    if (!enabledEvents(store).length) continue;
    try {
      await sync(store);
    } catch (err) {
      logger.warn({ err, storeId: store.id }, "Zoho channel renewal failed");
    }
  }
};

let timer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;

const run = () => {
  running ??= renewAll()
    .catch((err: unknown) => {
      logger.error({ err }, "Zoho channel renewal failed");
    })
    .finally(() => {
      running = null;
    });
  return running;
};

export const startRenewal = () => {
  if (timer) return;
  void run();
  timer = setInterval(() => void run(), RENEW_EVERY);
  timer.unref();
};

export const stopRenewal = async () => {
  if (timer) clearInterval(timer);
  timer = null;
  await running;
};

export const crmConnector = {
  verify,
  syncWebhooks,
  setEvents,
  disconnect,
};
