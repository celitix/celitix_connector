// Google Sheets and Google Forms by "Sign in with Google" (authorization code + PKCE).
// Scopes: openid email drive.file, so only the files the user picks in Google Picker are
// reachable. Google says when a file changes (Drive push for sheets, Forms watches through
// Pub/Sub for forms); the file is then read. A slow backup check catches a missed
// notification. Each row or response is sent at most once.
// Every call goes to a fixed Google address through the SSRF-safe client.
import {
  createHash,
  createHmac,
  createPublicKey,
  type JsonWebKeyInput,
  verify as verifySignature,
} from "node:crypto";
import { Prisma, type Store } from "../../../generated/prisma/client";
import {
  decrypt,
  encrypt,
  randomId,
  safeEqual,
  sha256,
} from "../../lib/crypto";
import { env, features, google as settings } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { pathId } from "../../lib/http";
import { type Rec, rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import {
  type SafeRequestOptions,
  safeRequest,
  UnsafeUrlError,
} from "../../lib/safeHttp";
import { addLog } from "../activity/activityLog";
import { drainSoon } from "../events/worker";
import { enabledEvents, type EventDefinition } from "../integrations/catalog";
import { normalizePhone } from "../integrations/payload";
import {
  buildPayload,
  type Change,
  type Column,
  FORMS_EVENTS,
  SHEETS_EVENTS,
  type Source,
  sourceOf,
} from "./events";

const SCOPES = "openid email https://www.googleapis.com/auth/drive.file";
const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const STATE_TTL_MS = 10 * 60_000;
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
/** Responses are read again this far back, so none is missed. */
const OVERLAP = 60_000;
const MAX_ROWS = 100_000;
/** A large sheet is far over the default response limit. */
const MAX_BYTES = 25 * 1024 * 1024;
const MAX_PAGES = 50;
const HOUR = 60 * 60_000;
/** The longest Drive allows for a file channel. */
const DRIVE_LIFETIME = 24 * HOUR;
/** Forms watches live 7 days. */
const RENEW_BELOW = { drive: 3 * HOUR, forms: 24 * HOUR };
const PUSH_RETRY = 15 * 60_000;
/** More vanished rows than this, and over half of them, is not trusted. */
const MASS_DELETE = 10;
const BATCH = 1000;

const OAUTH_TOKEN = "https://oauth2.googleapis.com/token";
const OAUTH_REVOKE = "https://oauth2.googleapis.com/revoke";
const OAUTH_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_CERTS = "https://www.googleapis.com/oauth2/v3/certs";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";
const FORMS_API = "https://forms.googleapis.com/v1/forms";

export const GOOGLE_PLATFORMS = ["googlesheets", "googleforms"] as const;
export type GooglePlatform = (typeof GOOGLE_PLATFORMS)[number];
export const isGooglePlatform = (value: unknown): value is GooglePlatform =>
  (GOOGLE_PLATFORMS as readonly unknown[]).includes(value);

interface Product {
  name: string;
  mimeType: string;
  events: EventDefinition[];
  domain: (source: Source) => string;
}

const PRODUCTS: Record<GooglePlatform, Product> = {
  googlesheets: {
    name: "Google Sheets",
    mimeType: "application/vnd.google-apps.spreadsheet",
    events: SHEETS_EVENTS,
    domain: (s) =>
      `docs.google.com/spreadsheets/d/${s.fileId}#gid=${s.sheetId ?? 0}`,
  },
  googleforms: {
    name: "Google Forms",
    mimeType: "application/vnd.google-apps.form",
    events: FORMS_EVENTS,
    domain: (s) => `docs.google.com/forms/d/${s.fileId}`,
  },
};

/** Swapped in tests; production always uses the SSRF-safe client. */
export const googleHttp = { request: safeRequest };

// ---- stored state ----

interface SyncState {
  nextDue: number;
  lastSyncAt: number;
  lastError: string | null;
  warning?: string | null;
  pending: number;
  baseline: number;
}

interface Push {
  kind: "drive" | "forms";
  id?: string;
  resourceId?: string;
  fileId?: string;
  expiresAt?: number;
  error?: string;
  retryAt?: number;
}

interface GoogleState {
  registered: string[];
  failed: { topic: string; error: string }[];
  syncedAt?: number;
  source: Source | null;
  sync?: SyncState | null;
  push?: Push | null;
}

const stateOf = (store: Store): GoogleState => {
  const v = rec(store.webhookStatus);
  return {
    ...(v as Partial<GoogleState>),
    registered: Array.isArray(v.registered) ? (v.registered as string[]) : [],
    failed: Array.isArray(v.failed) ? (v.failed as GoogleState["failed"]) : [],
    source: sourceOf(store),
  };
};

const asJson = (value: unknown) =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

const freshStore = (id: number) =>
  prisma.store.findUniqueOrThrow({ where: { id } });

/** Merges into the stored state; returns the store as saved. */
const saveState = async (id: number, changes: Partial<GoogleState>) => {
  const store = await freshStore(id);
  return prisma.store.update({
    where: { id },
    data: { webhookStatus: asJson({ ...stateOf(store), ...changes }) },
  });
};

const productOf = (store: Store): Product => {
  if (!isGooglePlatform(store.platform))
    throw new HttpError(404, "Not a Google account");
  return PRODUCTS[store.platform];
};

const thingOf = (store: Store) =>
  store.platform === "googleforms" ? "response" : "row";

const pollMs = (store: Store) =>
  store.platform === "googleforms"
    ? settings.formsPollMs
    : settings.sheetsPollMs;

/** A keyed hash, so a stored hash reveals nothing of the row. */
const keyed = (purpose: string, value: string, encoding: "hex" | "base64url") =>
  createHmac("sha256", env.ENCRYPTION_KEY)
    .update(`${purpose}:${value}`)
    .digest(encoding);

// ---- talking to Google ----

class GoogleError extends HttpError {
  constructor(
    status: number,
    message: string,
    readonly code: string | null = null,
  ) {
    super(status, message);
  }
}

/** Errors are 400 (the user's choice), 409 or 502; never 401, which is the panel's. */
const send = async (url: string, options: SafeRequestOptions = {}) => {
  let response;
  try {
    response = await googleHttp.request(url, {
      timeoutMs: 30_000,
      maxBytes: MAX_BYTES,
      ...options,
    });
  } catch (error) {
    const reason =
      error instanceof UnsafeUrlError
        ? error.message
        : "the request failed or timed out";
    throw new HttpError(502, `Could not reach Google: ${reason}`);
  }
  let data: Rec = {};
  try {
    if (response.text) data = rec(JSON.parse(response.text));
  } catch {
    throw new HttpError(502, `Google responded with ${response.status}`);
  }
  return { status: response.status, data };
};

const form = (params: Record<string, string>): SafeRequestOptions => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(params).toString(),
});

const tokenRequest = async (params: Record<string, string>) => {
  const { status, data } = await send(
    OAUTH_TOKEN,
    form({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      ...params,
    }),
  );
  const accessToken = text(data.access_token);
  if (status !== 200 || !accessToken) {
    const code = text(data.error);
    throw new GoogleError(
      400,
      `Google sign-in failed (${(code ?? String(status)).slice(0, 60)}). Please connect again.`,
      code,
    );
  }
  return {
    accessToken,
    refreshToken: text(data.refresh_token),
    idToken: text(data.id_token),
    scope: text(data.scope) ?? "",
    expiresAt: new Date(Date.now() + (Number(data.expires_in) || 3600) * 1000),
  };
};

/** The ID token comes straight from Google over TLS; its claims are still checked. */
const identityOf = (idToken: string | null) => {
  let claims: Rec;
  try {
    claims = rec(
      JSON.parse(
        Buffer.from(String(idToken).split(".")[1] ?? "", "base64url").toString(
          "utf8",
        ),
      ),
    );
  } catch {
    throw new HttpError(502, "Google returned an invalid ID token");
  }
  const audience = [claims.aud].flat();
  const sub = text(claims.sub);
  if (
    !ISSUERS.includes(String(claims.iss)) ||
    !audience.includes(env.GOOGLE_CLIENT_ID) ||
    !(Number(claims.exp) * 1000 > Date.now()) ||
    !sub
  ) {
    throw new HttpError(
      502,
      "Google returned an ID token that does not match this app",
    );
  }
  return {
    sub: sub.slice(0, 255),
    email: text(claims.email)?.slice(0, 200) ?? null,
  };
};

/** One refresh per connection at a time. */
const refreshing = new Map<number, Promise<string>>();

const accessToken = async (id: number): Promise<string> => {
  const store = await freshStore(id);
  if (store.status === "reauth_required")
    throw new HttpError(409, "Sign in with Google again");
  const current = decrypt(store.accessTokenEnc);
  if (
    current &&
    store.tokenExpiresAt &&
    store.tokenExpiresAt.getTime() > Date.now() + 60_000
  ) {
    return current;
  }
  let task = refreshing.get(id);
  if (!task) {
    task = (async () => {
      const refreshToken = decrypt(store.refreshTokenEnc);
      if (!refreshToken) throw new HttpError(409, "Sign in with Google again");
      try {
        const tokens = await tokenRequest({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        });
        await prisma.store.update({
          where: { id },
          data: {
            accessTokenEnc: encrypt(tokens.accessToken),
            tokenExpiresAt: tokens.expiresAt,
          },
        });
        return tokens.accessToken;
      } catch (error) {
        if (error instanceof GoogleError && error.code === "invalid_grant") {
          await prisma.store.update({
            where: { id },
            data: { status: "reauth_required" },
          });
          await addLog(
            store,
            "warn",
            "auth",
            "Google access was removed. Sign in with Google again.",
          );
          throw new HttpError(409, "Sign in with Google again");
        }
        throw error;
      }
    })().finally(() => refreshing.delete(id));
    refreshing.set(id, task);
  }
  return task;
};

const api = async (
  store: Store,
  url: string,
  { method = "GET", body }: { method?: string; body?: unknown } = {},
): Promise<Rec> => {
  const { status, data } = await send(url, {
    method,
    headers: {
      Authorization: `Bearer ${await accessToken(store.id)}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const error = rec(data.error);
  if (status === 401) {
    // Refreshed on the next call.
    await prisma.store.update({
      where: { id: store.id },
      data: { tokenExpiresAt: new Date(0) },
    });
    throw new HttpError(
      502,
      "Google did not accept the access; it is tried again",
    );
  }
  if (method !== "GET" && status >= 400) {
    throw new HttpError(
      502,
      `Google error: ${(text(error.message) ?? String(status)).slice(0, 150)}`,
    );
  }
  if (status === 403 || status === 404) {
    // A disabled API is the operator's setup, not the user's file: say which one.
    const reason = (text(error.message) ?? "").slice(0, 200);
    const details = JSON.stringify(error.details ?? error.errors ?? "");
    if (
      /has not been used|is disabled|SERVICE_DISABLED|accessNotConfigured/i.test(
        reason + details,
      )
    ) {
      throw new HttpError(
        409,
        `A Google API is not enabled for this Cloud project: ${reason}`,
      );
    }
    throw new HttpError(
      400,
      `The file cannot be opened. Choose it again with Google Picker. (Google: ${status}${reason ? ` ${reason}` : ""})`,
    );
  }
  if (status < 200 || status >= 300) {
    throw new HttpError(
      502,
      `Google error: ${(text(error.status) ?? String(status)).slice(0, 60)}`,
    );
  }
  return data;
};

const requireActive = (store: Store) => {
  const product = productOf(store);
  if (store.status !== "active")
    throw new HttpError(409, "Sign in with Google again");
  return product;
};

// ---- the file and its columns or questions ----

const fileIdOf = (value: unknown) => {
  const id = typeof value === "string" ? value.trim() : "";
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(id))
    throw new HttpError(400, "Choose a file with Google Picker");
  return id;
};

/** Sheet column letters: 0 → A, 26 → AA. */
export const columnLetter = (index: number) => {
  let result = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    result = String.fromCharCode(65 + ((n - 1) % 26)) + result;
  }
  return result;
};
export const columnIndex = (letter: string) =>
  [...letter].reduce((total, char) => total * 26 + char.charCodeAt(0) - 64, 0) -
  1;

const cell = (value: unknown) => text(value)?.trim() ?? "";

const trimRow = (row: unknown): string[] => {
  const cells = (Array.isArray(row) ? row : []).map(cell);
  while (cells.length && !cells.at(-1)) cells.pop();
  return cells;
};

const headersOf = (row: unknown): Column[] =>
  trimRow(row)
    .map((name, index) => ({
      key: columnLetter(index),
      name: name.slice(0, 100),
    }))
    .filter((c) => c.name);

const questionsOf = (data: Rec): Column[] =>
  (Array.isArray(data.items) ? data.items : []).flatMap((item) => {
    const i = rec(item);
    const id = text(rec(rec(i.questionItem).question).questionId);
    return id && /^[A-Za-z0-9_-]{1,64}$/.test(id)
      ? [{ key: id, name: (text(i.title) ?? "Untitled").slice(0, 100) }]
      : [];
  });

interface Tab {
  sheetId: number;
  title: string;
}

/** The spreadsheet's title and its tabs. */
const sheetInfo = async (store: Store, fileId: string) => {
  const data = await api(
    store,
    `${SHEETS_API}/${fileId}?fields=properties.title,sheets.properties(sheetId,title,index)`,
  );
  const tabs: Tab[] = (Array.isArray(data.sheets) ? data.sheets : [])
    .map((s) => rec(rec(s).properties))
    .map((p) => ({ sheetId: Number(p.sheetId), title: text(p.title) ?? "" }))
    .filter((t) => Number.isSafeInteger(t.sheetId) && t.title);
  return {
    name: (text(rec(data.properties).title) ?? "").slice(0, 200),
    tabs,
  };
};

const range = (title: string, rows: string) =>
  encodeURIComponent(`'${title.replace(/'/g, "''")}'!${rows}`);

const readRows = async (
  store: Store,
  fileId: string,
  title: string,
  rows: string,
): Promise<unknown[]> => {
  const data = await api(
    store,
    `${SHEETS_API}/${fileId}/values/${range(title, rows)}?valueRenderOption=FORMATTED_VALUE&majorDimension=ROWS`,
  );
  return Array.isArray(data.values) ? (data.values as unknown[]) : [];
};

/** What the picked file holds: its tabs and columns, or its questions. */
const inspectFile = async (store: Store, body: Rec) => {
  const product = requireActive(store);
  const fileId = fileIdOf(body.fileId);
  const file = await api(
    store,
    `${DRIVE_API}/files/${fileId}?fields=id,name,mimeType,trashed`,
  );
  if (file.mimeType !== product.mimeType)
    throw new HttpError(400, `Choose a ${product.name} file`);
  if (file.trashed === true)
    throw new HttpError(400, "This file is in the trash");
  const name = (text(file.name) ?? "").slice(0, 200);
  if (store.platform === "googleforms") {
    const data = await api(store, `${FORMS_API}/${fileId}`);
    return {
      fileId,
      name: (text(rec(data.info).title) ?? name).slice(0, 200),
      columns: questionsOf(data),
    };
  }
  const { tabs } = await sheetInfo(store, fileId);
  if (!tabs.length) throw new HttpError(400, "This sheet has no tabs");
  const wanted =
    body.sheetId == null || body.sheetId === "" ? null : Number(body.sheetId);
  const tab = wanted == null ? tabs[0] : tabs.find((t) => t.sheetId === wanted);
  if (!tab) throw new HttpError(400, "This tab no longer exists");
  const [header] = await readRows(store, fileId, tab.title, "1:1");
  // Each tab is its own connection: say which tabs are taken. Only the account's own
  // connections are named; another account's is only reported as taken.
  const domains = tabs.map((t) =>
    PRODUCTS.googlesheets.domain({ fileId, sheetId: t.sheetId } as Source),
  );
  const owners = await prisma.store.findMany({
    where: { shopDomain: { in: domains }, status: { not: "disconnected" } },
    select: { id: true, name: true, userSrno: true, shopDomain: true },
  });
  const marked = tabs.map((t, i) => {
    const owner = owners.find((o) => o.shopDomain === domains[i]);
    const own = owner?.userSrno === store.userSrno;
    return {
      ...t,
      connectedAs: owner && own ? owner.name : null,
      connectedId: owner && own ? owner.id : null,
      takenByOtherAccount: Boolean(owner && !own),
    };
  });
  return {
    fileId,
    name,
    tabs: marked,
    sheetId: tab.sheetId,
    tabTitle: tab.title,
    columns: headersOf(header),
  };
};

// ---- rows already seen ----

interface Snapshot {
  hash: string;
  snapshotEnc: string | null;
}
interface SeenRow {
  state: string;
  hash: string | null;
  snapshotEnc: string | null;
  version: number;
}

const snapshotOf = (values: Record<string, string>): Snapshot => {
  const json = JSON.stringify(values);
  return {
    hash: keyed("google-row", json, "hex").slice(0, 32),
    snapshotEnc: encrypt(json),
  };
};

const knownRows = async (store: Store) =>
  new Map<string, SeenRow>(
    (
      await prisma.googleRow.findMany({
        where: { storeId: store.id, userSrno: store.userSrno },
        select: {
          rowId: true,
          state: true,
          hash: true,
          snapshotEnc: true,
          version: true,
        },
      })
    ).map((r) => [r.rowId, r]),
  );

type Tx = Prisma.TransactionClient;

const addRows = async (
  db: Tx | typeof prisma,
  store: Store,
  rows: ({ id: string } & Partial<Snapshot>)[],
  state: string,
) => {
  for (let i = 0; i < rows.length; i += BATCH) {
    await db.googleRow.createMany({
      data: rows.slice(i, i + BATCH).map((r) => ({
        userSrno: store.userSrno,
        storeId: store.id,
        rowId: r.id,
        state,
        hash: r.hash ?? null,
        snapshotEnc: r.snapshotEnc ?? null,
      })),
      skipDuplicates: true,
    });
  }
};

interface Item {
  id: string;
  submittedAt?: string | null;
  phone: string | null | undefined;
  columns: { key: string; name: string; value: string }[];
  change?: Change;
}

/**
 * The same lead ID can come back in another file or tab, so the event and the message
 * dedupe key name the source too. Long IDs are hashed to fit the columns.
 */
const eventOf = (
  store: Store,
  source: Source,
  item: Item,
  topic: string,
  version = 0,
): Prisma.EventCreateManyInput => {
  const prefix = sha256(`${source.fileId}#${source.sheetId ?? ""}`).slice(
    0,
    12,
  );
  const key = `${prefix}:${item.id.length <= 50 ? item.id : sha256(item.id).slice(0, 48)}`;
  return {
    userSrno: store.userSrno,
    storeId: store.id,
    webhookId: `${topic}:${key}${version ? `:${version}` : ""}`.slice(0, 255),
    topic,
    resourceId: key,
    customerId: item.id.length <= 64 ? item.id : null,
    payloadEnc: encrypt(JSON.stringify(buildPayload(item))) ?? "",
    reference: item.id.slice(0, 100),
    sourceName: (source.tabTitle
      ? `${source.name} · ${source.tabTitle}`
      : source.name
    ).slice(0, 255),
    nextAttemptAt: new Date(),
  };
};

class DuplicateEvent extends Error {}

/** Marks the row sent and queues its event together: both happen or neither does. */
const queueRow = async (
  store: Store,
  source: Source,
  item: Item,
  topic: string,
  snapshot?: Snapshot,
): Promise<boolean> => {
  try {
    return await prisma.$transaction(async (tx) => {
      const { count } = await tx.googleRow.createMany({
        data: [
          {
            userSrno: store.userSrno,
            storeId: store.id,
            rowId: item.id,
            state: "sent",
            hash: snapshot?.hash ?? null,
            snapshotEnc: snapshot?.snapshotEnc ?? null,
          },
        ],
        skipDuplicates: true,
      });
      if (count !== 1) return false;
      const created = await tx.event.createMany({
        data: [eventOf(store, source, item, topic)],
        skipDuplicates: true,
      });
      if (created.count !== 1) throw new DuplicateEvent();
      return true;
    });
  } catch (error) {
    if (error instanceof DuplicateEvent) return false;
    throw error;
  }
};

/** Saves a row's new values (or its deletion) and queues its events together. */
const changeRow = (
  store: Store,
  rowId: string,
  values: SeenRow,
  events: Prisma.EventCreateManyInput[] = [],
) =>
  prisma.$transaction(async (tx) => {
    await tx.googleRow.updateMany({
      where: { storeId: store.id, userSrno: store.userSrno, rowId },
      data: {
        state: values.state,
        hash: values.hash,
        snapshotEnc: values.snapshotEnc,
        version: values.version,
      },
    });
    if (!events.length) return 0;
    return (await tx.event.createMany({ data: events, skipDuplicates: true }))
      .count;
  });

// ---- reading the file ----

/** Columns a rule's message needs: a new row waits until they are filled. */
const requiredKeys = async (store: Store, thing: string) => {
  const keys = new Set<string>();
  // Only the "new" event waits for values; update and delete events send what is there.
  const first = productOf(store).events[0]?.event ?? "";
  if (!enabledEvents(store).includes(first)) return keys;
  const rules = await prisma.messageRule.findMany({
    where: {
      storeId: store.id,
      userSrno: store.userSrno,
      event: first,
      enabled: true,
    },
    select: { variables: true },
  });
  const pattern = new RegExp(`^${thing}\\.(?:q_)?([A-Za-z0-9_-]+)$`);
  for (const rule of rules) {
    for (const binding of Object.values(rec(rule.variables))) {
      const match = pattern.exec(text(rec(binding).field) ?? "");
      if (match?.[1] && match[1] !== "id" && match[1] !== "submitted_at")
        keys.add(match[1]);
    }
  }
  return keys;
};

/**
 * A message may name a column the file does not have (e.g. after choosing another file):
 * rows never wait for it; the setup screen warns instead.
 */
const checkedKeys = async (store: Store, source: Source) => {
  const thing = thingOf(store);
  const known = new Set(source.columns.map((c) => c.key));
  const wanted = [...(await requiredKeys(store, thing))];
  return {
    required: new Set(wanted.filter((key) => known.has(key))),
    missing: wanted
      .filter((key) => !known.has(key))
      .map((key) => `${thing}.${thing === "response" ? `q_${key}` : key}`),
  };
};

/** A sheet row: its lead ID and the values of the connected columns. */
const rowOf = (source: Source, row: unknown) => {
  const cells = Array.isArray(row) ? row : [];
  return {
    id: cell(cells[columnIndex(source.idKey ?? "A")]).slice(0, 200),
    values: Object.fromEntries(
      source.columns.map((c) => [
        c.key,
        cell(cells[columnIndex(c.key)]).slice(0, 2000),
      ]),
    ),
  };
};

const columnsOf = (source: Source, values: Record<string, string>) =>
  source.columns.map((c) => ({
    key: c.key,
    name: c.name,
    value: values[c.key] ?? "",
  }));

type On = Record<string, boolean>;

interface SyncResult {
  sent?: number;
  pending?: number;
  missing?: string[];
  warning?: string | null;
  paused?: string | null;
  error?: string;
  name?: string;
  tabTitle?: string;
  cursor?: number;
}

const syncSheet = async (
  store: Store,
  source: Source,
  on: On,
): Promise<SyncResult> => {
  const { name, tabs } = await sheetInfo(store, source.fileId);
  const tab = tabs.find((t) => t.sheetId === source.sheetId);
  if (!tab)
    return { paused: "The connected tab was deleted. Choose the tab again." };
  const rows = await readRows(
    store,
    source.fileId,
    tab.title,
    `1:${MAX_ROWS + 1}`,
  );
  const header = headersOf(rows[0]);
  const signature = (cols: Column[]) =>
    cols.map((c) => `${c.key}=${c.name}`).join("|");
  if (signature(header) !== signature(source.columns)) {
    return {
      paused: "The header row changed. Open setup and save the columns again.",
    };
  }
  const known = await knownRows(store);
  const { required, missing } = await checkedKeys(store, source);
  const present = new Set<string>();
  const nameOf = (key: string) =>
    source.columns.find((c) => c.key === key)?.name ?? key;
  let sent = 0;
  let pending = 0;
  for (const row of rows.slice(1)) {
    const { id, values } = rowOf(source, row);
    if (!id || present.has(id)) continue; // a repeated ID further down is the same lead
    present.add(id);
    const snapshot = snapshotOf(values);
    const old = known.get(id);
    const item: Item = {
      id,
      phone: values[source.phoneKey],
      columns: columnsOf(source, values),
    };

    if (!old) {
      if (!on.row_ready) {
        await addRows(prisma, store, [{ id, ...snapshot }], "skipped");
        continue;
      }
      const ready =
        normalizePhone(values[source.phoneKey]) &&
        [...required].every((key) => values[key]);
      if (!ready) {
        pending += 1; // checked again on the next run
        continue;
      }
      if (await queueRow(store, source, item, "row.ready", snapshot)) sent += 1;
      continue;
    }
    if (old.state !== "deleted" && old.hash === snapshot.hash) continue;
    const version = old.version + 1;
    const state = old.state === "deleted" ? "sent" : old.state;
    // Rows saved before values were kept, or a row back after deletion: remember, send nothing.
    const previousJson = decrypt(old.snapshotEnc);
    if (!previousJson || old.state === "deleted") {
      await changeRow(store, id, { state, version, ...snapshot });
      continue;
    }
    const previous = rec(JSON.parse(previousJson));
    const changed = source.columns.filter(
      (c) => cell(previous[c.key]) !== values[c.key],
    );
    const events: Prisma.EventCreateManyInput[] = [];
    if (on.row_updated && changed.length) {
      const change = { columns: changed.map((c) => c.name).join(", ") };
      events.push(
        eventOf(store, source, { ...item, change }, "row.updated", version),
      );
    }
    const watched =
      source.watchKey && changed.find((c) => c.key === source.watchKey);
    if (on.column_changed && watched && source.watchKey) {
      const change = {
        column: nameOf(source.watchKey),
        oldValue: cell(previous[source.watchKey]),
        newValue: values[source.watchKey],
      };
      events.push(
        eventOf(
          store,
          source,
          { ...item, change },
          "row.column_changed",
          version,
        ),
      );
    }
    sent += await changeRow(store, id, { state, version, ...snapshot }, events);
  }

  // Rows gone from the sheet. A read cut short, or most rows vanishing at once (a filter,
  // a cleared range), is not taken as deletions.
  let warning: string | null = null;
  let gone = [...known.entries()].filter(
    ([id, row]) =>
      row.state !== "deleted" && row.snapshotEnc && !present.has(id),
  );
  const tracked = [...known.values()].filter(
    (row) => row.state !== "deleted",
  ).length;
  if (rows.length > MAX_ROWS) {
    gone = [];
  } else if (gone.length > MASS_DELETE && gone.length > tracked / 2) {
    warning = `${gone.length} rows disappeared at once, so they were not treated as deleted.`;
    gone = [];
  }
  for (const [id, row] of gone) {
    const values = rec(JSON.parse(decrypt(row.snapshotEnc) ?? "{}"));
    const strings = Object.fromEntries(
      source.columns.map((c) => [c.key, cell(values[c.key])]),
    );
    const events = on.row_deleted
      ? [
          eventOf(
            store,
            source,
            {
              id,
              phone: strings[source.phoneKey],
              columns: columnsOf(source, strings),
            },
            "row.deleted",
            row.version + 1,
          ),
        ]
      : [];
    sent += await changeRow(
      store,
      id,
      {
        state: "deleted",
        version: row.version + 1,
        hash: row.hash,
        snapshotEnc: row.snapshotEnc,
      },
      events,
    );
  }
  if (on.column_changed && !source.watchKey) {
    warning =
      "Column Value Changed is on, but no column is chosen. Choose the column to watch in setup.";
  }
  return { sent, pending, missing, warning, name, tabTitle: tab.title };
};

const answerOf = (response: Rec, key: string) => {
  const answers = rec(rec(rec(response.answers)[key]).textAnswers).answers;
  return (Array.isArray(answers) ? answers : [])
    .map((a) => cell(rec(a).value))
    .filter(Boolean)
    .join(", ")
    .slice(0, 2000);
};

const syncForm = async (
  store: Store,
  source: Source,
  on: On,
): Promise<SyncResult> => {
  const live = Boolean(on.response_submitted);
  const cutoff = source.cutoff ?? 0;
  let cursor = source.cursor ?? cutoff;
  const since = new Date(Math.max(cutoff, cursor - OVERLAP)).toISOString();
  const seen = new Set((await knownRows(store)).keys());
  const { required, missing } = await checkedKeys(store, source);
  let sent = 0;
  let pending = 0;
  let pageToken = "";
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = new URLSearchParams({
      filter: `timestamp >= ${since}`,
      pageSize: "5000",
    });
    if (pageToken) query.set("pageToken", pageToken);
    const data = await api(
      store,
      `${FORMS_API}/${source.fileId}/responses?${query.toString()}`,
    );
    for (const entry of Array.isArray(data.responses) ? data.responses : []) {
      const response = rec(entry);
      const id = (text(response.responseId) ?? "").slice(0, 200);
      const createTime = text(response.createTime) ?? "";
      const submitted = Date.parse(
        text(response.lastSubmittedTime) ?? createTime,
      );
      if (submitted > cursor) cursor = submitted;
      // Edited older responses come back with a new time; only new ones count.
      if (!id || seen.has(id) || !(Date.parse(createTime) >= cutoff)) continue;
      seen.add(id);
      if (!live) {
        await addRows(prisma, store, [{ id }], "skipped");
        continue;
      }
      const phone = answerOf(response, source.phoneKey);
      if (
        !normalizePhone(phone) ||
        [...required].some((key) => !answerOf(response, key))
      ) {
        pending += 1; // an edit brings it back
        continue;
      }
      const columns = source.columns.map((c) => ({
        key: c.key,
        name: c.name,
        value: answerOf(response, c.key),
      }));
      if (
        await queueRow(
          store,
          source,
          { id, submittedAt: createTime, phone, columns },
          "response.new",
        )
      )
        sent += 1;
    }
    pageToken = text(data.nextPageToken) ?? "";
    if (!pageToken) break;
  }
  return { sent, pending, missing, cursor };
};

const runSync = async (id: number): Promise<Store> => {
  let store = await freshStore(id);
  const source = sourceOf(store);
  if (!isGooglePlatform(store.platform) || store.status !== "active" || !source)
    return store;
  const state = stateOf(store);
  const on: On = Object.fromEntries(
    enabledEvents(store).map((name) => [name, true]),
  );
  let result: SyncResult;
  try {
    result = source.paused
      ? { paused: state.sync?.lastError ?? "Paused" }
      : store.platform === "googleforms"
        ? await syncForm(store, source, on)
        : await syncSheet(store, source, on);
  } catch (error) {
    result = { error: (error as Error).message.slice(0, 300) };
  }
  store = await freshStore(id);
  if (store.status !== "active") return store;
  const problem = result.paused ?? result.error ?? null;
  if (problem && problem !== state.sync?.lastError) {
    await addLog(store, "warn", "webhooks", `Sync stopped: ${problem}`);
  }
  if (!problem && state.sync?.lastError) {
    await addLog(store, "info", "webhooks", "Sync working again");
  }
  const thing = store.platform === "googleforms" ? "form" : "sheet";
  const warning = result.missing?.length
    ? `A message uses ${result.missing.join(", ")}, which is not in this ${thing}. Edit the message variables.`
    : result.missing
      ? (result.warning ?? null)
      : (state.sync?.warning ?? null);
  if (warning && warning !== state.sync?.warning) {
    await addLog(store, "warn", "webhooks", warning);
  }
  const nextSource: Source = {
    ...source,
    ...(result.paused ? { paused: true } : {}),
    ...(result.cursor ? { cursor: result.cursor } : {}),
    ...(result.name ? { name: result.name } : {}),
    ...(result.tabTitle ? { tabTitle: result.tabTitle } : {}),
  };
  // A renamed spreadsheet or tab renames the connection too.
  const label =
    store.platform === "googlesheets"
      ? `${nextSource.name} · ${nextSource.tabTitle ?? ""}`.slice(0, 100)
      : null;
  if (label && label !== store.name) {
    await prisma.store.update({ where: { id }, data: { name: label } });
  }
  if (result.sent) {
    await prisma.store.update({
      where: { id },
      data: { lastWebhookAt: new Date() },
    });
    drainSoon();
  }
  const topics = productOf(store).events.map((e) => e.topic);
  return saveState(id, {
    source: nextSource,
    syncedAt: Date.now(),
    registered: result.paused ? [] : topics,
    failed: result.paused
      ? topics.map((topic) => ({ topic, error: result.paused ?? "" }))
      : [],
    sync: {
      baseline: state.sync?.baseline ?? 0,
      nextDue: Date.now() + pollMs(store),
      lastSyncAt: Date.now(),
      lastError: problem,
      warning,
      pending: result.pending ?? state.sync?.pending ?? 0,
    },
  });
};

/** At most one sync per source at a time; a notification during a run runs it again. */
const syncing = new Map<number, Promise<Store>>();
const again = new Set<number>();

const sync = (id: number): Promise<Store> => {
  const running = syncing.get(id);
  if (running) {
    again.add(id);
    return running;
  }
  const task = (async () => {
    let result: Store;
    do {
      again.delete(id);
      result = await runSync(id);
    } while (again.has(id));
    return result;
  })().finally(() => syncing.delete(id));
  syncing.set(id, task);
  return task;
};

const syncLater = (id: number) => {
  sync(id).catch((error: unknown) =>
    logger.warn({ err: error, storeId: id }, "Google sync failed"),
  );
};

// ---- push notifications ----

const pushKind = (store: Store) =>
  store.platform === "googleforms" ? "forms" : "drive";
const pushAvailable = (store: Store) =>
  pushKind(store) === "forms"
    ? features.googleFormsPushEnabled
    : features.webhooksEnabled;

/** Drive sends it back with each notification, so a forged one is refused. */
const channelToken = async (store: Store): Promise<string> => {
  const current = decrypt(store.webhookSecretEnc);
  if (current) return current;
  const token = randomId();
  await prisma.store.update({
    where: { id: store.id },
    data: { webhookSecretEnc: encrypt(token) },
  });
  return token;
};

const watchForm = async (store: Store, source: Source) => {
  const body = {
    watch: {
      target: { topic: { topicName: env.GOOGLE_PUBSUB_TOPIC } },
      eventType: "RESPONSES",
    },
  };
  try {
    return await api(store, `${FORMS_API}/${source.fileId}/watches`, {
      method: "POST",
      body,
    });
  } catch (error) {
    // A form has one responses watch per Cloud project: renew one left behind.
    const { watches } = await api(
      store,
      `${FORMS_API}/${source.fileId}/watches`,
    );
    const old = (Array.isArray(watches) ? watches : [])
      .map(rec)
      .find((w) => w.eventType === "RESPONSES");
    const oldId = text(old?.id);
    if (!oldId || !/^[A-Za-z0-9_-]{1,128}$/.test(oldId)) throw error;
    return api(store, `${FORMS_API}/${source.fileId}/watches/${oldId}:renew`, {
      method: "POST",
    });
  }
};

const startPush = async (store: Store, source: Source): Promise<Push> => {
  if (pushKind(store) === "forms") {
    const watch = await watchForm(store, source);
    return {
      kind: "forms",
      id: text(watch.id) ?? undefined,
      fileId: source.fileId,
      expiresAt:
        Date.parse(text(watch.expireTime) ?? "") || Date.now() + 7 * 24 * HOUR,
    };
  }
  const id = `celitix-${store.id}-${randomId(12)}`;
  const channel = await api(
    store,
    `${DRIVE_API}/files/${source.fileId}/watch`,
    {
      method: "POST",
      body: {
        id,
        type: "web_hook",
        address: `${env.PUBLIC_URL}/webhooks/google/drive`,
        token: await channelToken(store),
        expiration: Date.now() + DRIVE_LIFETIME,
      },
    },
  );
  return {
    kind: "drive",
    id,
    resourceId: text(channel.resourceId) ?? undefined,
    fileId: source.fileId,
    expiresAt: Number(channel.expiration) || Date.now() + DRIVE_LIFETIME,
  };
};

const stopPush = async (store: Store, push: Push | null | undefined) => {
  if (!push?.id) return;
  try {
    if (push.kind === "forms") {
      await api(store, `${FORMS_API}/${push.fileId}/watches/${push.id}`, {
        method: "DELETE",
      });
    } else {
      await api(store, `${DRIVE_API}/channels/stop`, {
        method: "POST",
        body: { id: push.id, resourceId: push.resourceId },
      });
    }
  } catch (error) {
    logger.warn(
      { err: error, storeId: store.id },
      "Could not stop a Google push channel",
    );
  }
};

/** Keeps one live channel for the source, renewing it before it expires. */
const ensurePush = async (id: number) => {
  const store = await freshStore(id);
  const source = sourceOf(store);
  if (store.status !== "active" || !source || !pushAvailable(store)) return;
  const { push } = stateOf(store);
  const now = Date.now();
  const current =
    push?.id && push.fileId === source.fileId && (push.expiresAt ?? 0) > now
      ? push
      : null;
  if (current && (current.expiresAt ?? 0) - now > RENEW_BELOW[pushKind(store)])
    return;
  if ((push?.retryAt ?? 0) > now) return;
  try {
    let next: Push;
    if (current?.kind === "forms") {
      const watch = await api(
        store,
        `${FORMS_API}/${current.fileId}/watches/${current.id}:renew`,
        { method: "POST" },
      );
      next = {
        ...current,
        expiresAt:
          Date.parse(text(watch.expireTime) ?? "") || now + 7 * 24 * HOUR,
      };
    } else {
      // A new channel first, so no change is missed; then the old one is stopped.
      next = await startPush(store, source);
      await stopPush(store, push);
    }
    await saveState(id, { push: next });
    if (!current)
      await addLog(
        store,
        "info",
        "webhooks",
        "Instant updates from Google are on",
      );
  } catch (error) {
    const message = (error as Error).message.slice(0, 200);
    await saveState(id, {
      push: {
        ...(push ?? { kind: pushKind(store) }),
        error: message,
        retryAt: now + PUSH_RETRY,
      },
    });
    if (push?.error !== message) {
      await addLog(
        store,
        "warn",
        "webhooks",
        `Instant updates are off, the backup check still runs: ${message}`,
      );
    }
  }
};

/** Pub/Sub push requests carry a Google-signed OIDC token. */
let certs: { keys: Rec[]; fetchedAt: number } = { keys: [], fetchedAt: 0 };
const googleKeys = async (fresh = false) => {
  const age = Date.now() - certs.fetchedAt;
  if (age > HOUR || (fresh && age > 60_000)) {
    const { status, data } = await send(GOOGLE_CERTS);
    if (status === 200 && Array.isArray(data.keys)) {
      certs = { keys: data.keys.map(rec), fetchedAt: Date.now() };
    }
  }
  return certs.keys;
};

const verifyPushToken = async (authorization: unknown) => {
  const refuse = () => new HttpError(401, "Invalid push token");
  const parts = (typeof authorization === "string" ? authorization : "")
    .replace(/^Bearer /, "")
    .split(".");
  if (parts.length !== 3) throw refuse();
  const [head = "", body = "", signature = ""] = parts;
  let header: Rec;
  let claims: Rec;
  try {
    header = rec(JSON.parse(Buffer.from(head, "base64url").toString("utf8")));
    claims = rec(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
  } catch {
    throw refuse();
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw refuse();
  const find = (keys: Rec[]) =>
    keys.find((k) => k.kid === header.kid && k.kty === "RSA");
  const jwk = find(await googleKeys()) ?? find(await googleKeys(true));
  if (!jwk) throw refuse();
  let signed: boolean;
  try {
    signed = verifySignature(
      "RSA-SHA256",
      Buffer.from(`${head}.${body}`),
      createPublicKey({
        key: jwk as unknown as JsonWebKeyInput["key"],
        format: "jwk",
      }),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    signed = false;
  }
  if (
    !signed ||
    !ISSUERS.includes(String(claims.iss)) ||
    claims.aud !== settings.pubsubAudience ||
    !(Number(claims.exp) * 1000 > Date.now()) ||
    claims.email_verified !== true ||
    claims.email !== env.GOOGLE_PUBSUB_SERVICE_ACCOUNT
  ) {
    throw refuse();
  }
};

// ---- choosing the file ----

const setSourceOf = async (store: Store, body: Rec): Promise<Store> => {
  const product = requireActive(store);
  const found = await inspectFile(store, body);
  const keys = new Set(found.columns.map((c) => c.key));
  const phoneKey = typeof body.phoneKey === "string" ? body.phoneKey : "";
  if (!keys.has(phoneKey))
    throw new HttpError(400, "Choose the mobile number column");
  let source: Source = {
    fileId: found.fileId,
    name: found.name,
    phoneKey,
    columns: found.columns,
    paused: false,
  };
  if ("tabs" in found) {
    const idKey = typeof body.idKey === "string" ? body.idKey : "";
    if (!keys.has(idKey))
      throw new HttpError(400, "Choose the unique lead ID column");
    if (idKey === phoneKey)
      throw new HttpError(400, "The lead ID and mobile columns must differ");
    const watchKey = typeof body.watchKey === "string" ? body.watchKey : "";
    if (watchKey && !keys.has(watchKey))
      throw new HttpError(400, "Choose a column of this tab to watch");
    const last = found.columns.at(-1);
    if (!last)
      throw new HttpError(
        400,
        "The first row of this tab has no column titles",
      );
    source = {
      ...source,
      idKey,
      watchKey: watchKey || null,
      sheetId: found.sheetId,
      tabTitle: found.tabTitle,
      lastColumn: last.key,
    };
  } else {
    source = { ...source, cutoff: Date.now(), cursor: Date.now() };
  }
  const domain = product.domain(source);
  const before = sourceOf(store);
  const changed =
    before?.fileId !== source.fileId || before?.sheetId !== source.sheetId;

  // Rows already there when the source is saved are never sent (forms: the cutoff).
  let baseline: ({ id: string } & Snapshot)[] = [];
  if (changed && source.tabTitle) {
    const rows = await readRows(
      store,
      source.fileId,
      source.tabTitle,
      `A2:${source.lastColumn}`,
    );
    const items = new Map<string, { id: string } & Snapshot>();
    for (const row of rows.slice(0, MAX_ROWS)) {
      const { id, values } = rowOf(source, row);
      if (id && !items.has(id)) items.set(id, { id, ...snapshotOf(values) });
    }
    baseline = [...items.values()];
  }
  // Saving the same tab again (e.g. after a header change) keeps what was seen, so rows
  // added meanwhile are still sent.
  const kept = changed ? baseline.length : (stateOf(store).sync?.baseline ?? 0);
  const conflict = (own: boolean) =>
    new HttpError(
      409,
      own
        ? `This ${store.platform === "googleforms" ? "form" : "tab"} is already connected. Open that connection instead, or remove it first.`
        : `This ${store.platform === "googleforms" ? "form" : "tab"} is already connected to another account`,
    );

  try {
    await prisma.$transaction(
      async (tx) => {
        const taken = await tx.store.findUnique({
          where: { shopDomain: domain },
        });
        if (taken && taken.id !== store.id) {
          const own = taken.userSrno === store.userSrno;
          if (taken.status !== "disconnected") throw conflict(own);
          if (own) {
            // A disconnected connection lets go of the file but keeps its history.
            await tx.store.update({
              where: { id: taken.id },
              data: {
                shopDomain: `${taken.shopDomain.slice(0, 240)}~${taken.id}`,
              },
            });
          } else {
            // Released by its previous owner: its history goes with it.
            await tx.store.delete({ where: { id: taken.id } });
          }
        }
        if (changed) {
          await tx.googleRow.deleteMany({
            where: { storeId: store.id, userSrno: store.userSrno },
          });
          await addRows(tx, store, baseline, "baseline");
        }
        await tx.store.update({
          where: { id: store.id },
          data: {
            shopDomain: domain,
            name: (store.platform === "googlesheets"
              ? `${source.name} · ${source.tabTitle ?? ""}`
              : source.name
            ).slice(0, 100),
            // The first file starts with its main event on; later saves keep the choice.
            ...(before
              ? {}
              : { enabledEvents: [product.events[0]?.event ?? ""] }),
          },
        });
      },
      { timeout: 120_000, maxWait: 10_000 },
    );
  } catch (error) {
    if (rec(error).code === "P2002") throw conflict(false);
    throw error;
  }

  const saved = await saveState(store.id, {
    registered: product.events.map((e) => e.topic),
    failed: [],
    source,
    sync: {
      nextDue: Date.now() + pollMs(store),
      lastSyncAt: Date.now(),
      lastError: null,
      pending: 0,
      baseline: kept,
    },
  });
  await ensurePush(store.id);
  await addLog(
    saved,
    "info",
    "webhooks",
    store.platform === "googleforms"
      ? `Form connected: ${source.name}. Responses from now on are sent.`
      : changed
        ? `Sheet connected: ${kept} existing rows are skipped; new rows are sent.`
        : "Sheet columns saved",
  );
  // Resuming the same tab: rows added while it was paused are sent now.
  if (!changed) return sync(store.id);
  return freshStore(store.id);
};

// ---- sign-in ----

const verifierOf = (state: string) => keyed("google-pkce", state, "base64url");
const challengeOf = (verifier: string) =>
  createHash("sha256").update(verifier).digest("base64url");

const newSourceState = () => ({ registered: [], failed: [], source: null });

const saveAccount = async (
  userSrno: number,
  target: { platform: GooglePlatform; storeId: number | null },
  tokens: Awaited<ReturnType<typeof tokenRequest>>,
): Promise<Store> => {
  const { sub, email } = identityOf(tokens.idToken);
  const granted = tokens.scope.split(" ").filter(Boolean);
  if (!granted.includes(DRIVE_FILE_SCOPE)) {
    throw new HttpError(
      400,
      "Allow access to the files you choose, then connect again",
    );
  }
  let existing: Store | null = null;
  if (target.storeId) {
    existing = await prisma.store.findFirst({
      where: { id: target.storeId, userSrno, platform: target.platform },
    });
    if (!existing) throw new HttpError(404, "Account not found");
    if (existing.clientId !== sub) {
      throw new HttpError(
        400,
        `Sign in with the same Google account${existing.email ? ` (${existing.email})` : ""}`,
      );
    }
  }
  // Google sends a refresh token only with a new consent; keep the old one otherwise.
  const refresh = tokens.refreshToken
    ? encrypt(tokens.refreshToken)
    : existing?.refreshTokenEnc;
  if (!refresh)
    throw new HttpError(
      400,
      "Google did not return offline access. Please connect again.",
    );
  const fields = {
    email,
    authType: "oauth",
    clientId: sub,
    scopes: granted.join(",").slice(0, 2000),
    accessTokenEnc: encrypt(tokens.accessToken),
    refreshTokenEnc: refresh,
    tokenExpiresAt: tokens.expiresAt,
    status: "active",
    connectedAt: new Date(),
  };
  const store = existing
    ? await prisma.store.update({ where: { id: existing.id }, data: fields })
    : await prisma.store.create({
        data: {
          ...fields,
          userSrno,
          platform: target.platform,
          // Until a file is chosen.
          shopDomain: `google/${target.platform}/${randomId(12)}`,
          name: PRODUCTS[target.platform].name,
          enabledEvents: [],
          webhookStatus: newSourceState(),
        },
      });
  await addLog(
    store,
    "info",
    "auth",
    existing ? "Google account reconnected" : "Google account connected",
  );
  return store;
};

const requireOwn = async (userSrno: number, id: unknown): Promise<Store> => {
  const store = await prisma.store.findFirst({
    where: { id: pathId(id, "Account"), userSrno },
  });
  if (!store || !isGooglePlatform(store.platform))
    throw new HttpError(404, "Account not found");
  return store;
};

export const startOauth = async (userSrno: number, body: Rec) => {
  if (!features.googleOauthEnabled) {
    throw new HttpError(
      409,
      "Sign in with Google is not configured on the server",
    );
  }
  const platform = body.platform;
  if (!isGooglePlatform(platform))
    throw new HttpError(400, "Choose Google Sheets or Google Forms");
  const storeId =
    body.storeId == null || body.storeId === ""
      ? "new"
      : String((await requireOwn(userSrno, text(body.storeId) ?? "")).id);
  const state = randomId();
  await prisma.oauthState.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });
  await prisma.oauthState.create({
    data: {
      stateHash: sha256(state),
      userSrno,
      platform: "google",
      shopDomain: `${platform}:${storeId}`,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    },
  });
  const query = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: settings.redirectUri,
    response_type: "code",
    scope: SCOPES,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    code_challenge: challengeOf(verifierOf(state)),
    code_challenge_method: "S256",
    state,
  });
  return { authorizeUrl: `${OAUTH_AUTHORIZE}?${query.toString()}` };
};

/**
 * Called by Google's redirect (no panel session): the code is only parked here, encrypted,
 * until the account that started the flow completes it in the panel.
 */
export const parkOauthCode = async (p: { state: unknown; code: unknown }) => {
  const { state, code } = p;
  if (typeof state !== "string" || !state || state.length > 128) return null;
  if (typeof code !== "string" || !code || code.length > 2048) return null;
  const stateHash = sha256(state);
  const live = {
    stateHash,
    platform: "google",
    expiresAt: { gte: new Date() },
  };
  const pendingId = randomId();
  const { count } = await prisma.oauthState.updateMany({
    where: { ...live, pendingId: null },
    data: {
      pendingId,
      codeEnc: encrypt(JSON.stringify({ code, verifier: verifierOf(state) })),
    },
  });
  if (count === 1) return pendingId;
  // The same redirect can arrive twice (a tunnel or the browser loading it again): give
  // the same answer. A different code for a used state is still refused.
  const row = await prisma.oauthState.findFirst({ where: live });
  const parked = rec(JSON.parse(decrypt(row?.codeEnc) ?? "null"));
  return row?.pendingId &&
    typeof parked.code === "string" &&
    safeEqual(parked.code, code)
    ? row.pendingId
    : null;
};

export const completeOauth = async (userSrno: number, pendingId: unknown) => {
  const invalid = () =>
    new HttpError(
      400,
      "This connection request is invalid or has expired. Please connect again.",
    );
  if (typeof pendingId !== "string" || !pendingId || pendingId.length > 64)
    throw invalid();
  // Single use, and only for the account that started the flow.
  const record = await prisma.$transaction(async (tx) => {
    const row = await tx.oauthState.findFirst({
      where: {
        pendingId,
        userSrno,
        platform: "google",
        expiresAt: { gte: new Date() },
      },
    });
    if (!row) return null;
    const { count } = await tx.oauthState.deleteMany({
      where: { stateHash: row.stateHash },
    });
    return count === 1 ? row : null;
  });
  const [platform, storeId] = (record?.shopDomain ?? "").split(":");
  const parked = rec(JSON.parse(decrypt(record?.codeEnc) ?? "null"));
  if (
    !record ||
    !isGooglePlatform(platform) ||
    typeof parked.code !== "string" ||
    typeof parked.verifier !== "string"
  ) {
    throw invalid();
  }
  const tokens = await tokenRequest({
    grant_type: "authorization_code",
    code: parked.code,
    code_verifier: parked.verifier,
    redirect_uri: settings.redirectUri,
  });
  return saveAccount(
    userSrno,
    {
      platform,
      storeId: storeId && storeId !== "new" ? Number(storeId) : null,
    },
    tokens,
  );
};

// ---- panel endpoints ----

/** For Google Picker in the browser: a short-lived token limited to drive.file. */
export const picker = async (userSrno: number, id: unknown) => {
  const store = await requireOwn(userSrno, id);
  const product = requireActive(store);
  if (!env.GOOGLE_PICKER_API_KEY || !env.GOOGLE_PROJECT_NUMBER) {
    throw new HttpError(409, "Google Picker is not configured on the server");
  }
  return {
    accessToken: await accessToken(store.id),
    apiKey: env.GOOGLE_PICKER_API_KEY,
    appId: env.GOOGLE_PROJECT_NUMBER,
    mimeType: product.mimeType,
  };
};

/** The connected file and how its sync is doing, for the setup screen. */
export const details = async (userSrno: number, id: unknown) => {
  const store = await requireOwn(userSrno, id);
  const { source, sync: state = null, push = null } = stateOf(store);
  return {
    id: store.id,
    platform: store.platform,
    email: store.email,
    status: store.status,
    pickerAvailable: Boolean(
      env.GOOGLE_PICKER_API_KEY && env.GOOGLE_PROJECT_NUMBER,
    ),
    source,
    sync: state,
    push: {
      available: pushAvailable(store),
      active: Boolean(
        push?.id &&
        (push.expiresAt ?? 0) > Date.now() &&
        !push.error &&
        push.fileId === source?.fileId,
      ),
      error: push?.error ?? null,
    },
  };
};

export const inspect = async (userSrno: number, id: unknown, body: Rec) =>
  inspectFile(await requireOwn(userSrno, id), body);

export const setSource = async (userSrno: number, id: unknown, body: Rec) =>
  setSourceOf(await requireOwn(userSrno, id), body);

/** Another tab of the same Google account, as a connection of its own: no new sign-in. */
export const addTab = async (userSrno: number, id: unknown, body: Rec) => {
  const store = await requireOwn(userSrno, id);
  requireActive(store);
  if (store.platform !== "googlesheets")
    throw new HttpError(400, "Only sheets have tabs");
  const target = await prisma.store.create({
    data: {
      userSrno,
      platform: store.platform,
      shopDomain: `google/${store.platform}/${randomId(12)}`,
      name: PRODUCTS.googlesheets.name,
      email: store.email,
      authType: "oauth",
      clientId: store.clientId,
      scopes: store.scopes,
      accessTokenEnc: store.accessTokenEnc,
      refreshTokenEnc: store.refreshTokenEnc,
      tokenExpiresAt: store.tokenExpiresAt,
      status: "active",
      connectedAt: new Date(),
      enabledEvents: [],
      webhookStatus: newSourceState(),
    },
  });
  try {
    return await setSourceOf(target, body);
  } catch (error) {
    // Nothing half made is left behind.
    await prisma.store
      .delete({ where: { id: target.id } })
      .catch(() => undefined);
    throw error;
  }
};

export const syncNow = async (userSrno: number, id: unknown) => {
  const store = await requireOwn(userSrno, id);
  requireActive(store);
  if (!sourceOf(store)) throw new HttpError(409, "Choose the file first");
  return sync(store.id);
};

// ---- background work ----

let polling = false;

/** Called regularly: keeps the push channels alive and runs the backup checks due. */
export const pollDue = async () => {
  if (polling) return;
  polling = true;
  try {
    const stores = await prisma.store.findMany({
      where: { platform: { in: [...GOOGLE_PLATFORMS] }, status: "active" },
      select: { id: true },
    });
    for (const { id } of stores) {
      try {
        await ensurePush(id);
        const store = await freshStore(id);
        const { source, sync: state } = stateOf(store);
        if (!source || source.paused || (state?.nextDue ?? 0) > Date.now())
          continue;
        syncLater(id);
      } catch (error) {
        logger.warn({ err: error, storeId: id }, "Google check failed");
      }
    }
  } finally {
    polling = false;
  }
};

/** Drive: "this file changed". Refused unless the channel and its token are ours. */
export const notifyDrive = async (p: {
  channelId: unknown;
  token: unknown;
  state: unknown;
}): Promise<"ok" | "unknown" | "refused"> => {
  const channelId = typeof p.channelId === "string" ? p.channelId : "";
  const match = /^celitix-(\d{1,10})-[A-Za-z0-9_-]+$/.exec(channelId);
  const store = match
    ? await prisma.store.findUnique({ where: { id: Number(match[1]) } })
    : null;
  if (
    !store ||
    !isGooglePlatform(store.platform) ||
    stateOf(store).push?.id !== channelId
  )
    return "unknown";
  const secret = decrypt(store.webhookSecretEnc);
  const token = typeof p.token === "string" ? p.token : "";
  if (!secret || !safeEqual(sha256(token), sha256(secret))) return "refused";
  if (p.state !== "sync" && store.status === "active") syncLater(store.id);
  return "ok";
};

/** Forms through Pub/Sub: "the form has a new response". */
export const notifyPubsub = async (authorization: unknown, body: unknown) => {
  if (!features.googleFormsPushEnabled) throw new HttpError(404, "Not found");
  await verifyPushToken(authorization);
  const attributes = rec(rec(rec(body).message).attributes);
  const formId = text(attributes.formId);
  if (attributes.eventType !== "RESPONSES" || !formId) return;
  // The form's address is the connection's unique key.
  const store = await prisma.store.findUnique({
    where: { shopDomain: `docs.google.com/forms/d/${formId}` },
  });
  if (store?.platform === "googleforms" && store.status === "active")
    syncLater(store.id);
};

/** Resolves when the syncs running now are done (for tests and shutdown). */
export const settled = () => Promise.allSettled([...syncing.values()]);

let timer: NodeJS.Timeout | null = null;
export const startPolling = (intervalMs = 30_000) => {
  if (timer) return;
  const run = () =>
    pollDue().catch((error: unknown) =>
      logger.error({ err: error }, "Google polling failed"),
    );
  timer = setInterval(() => void run(), intervalMs);
  timer.unref();
  void run();
};
export const stopPolling = async () => {
  if (timer) clearInterval(timer);
  timer = null;
  await settled();
};

// ---- the connector for one product (verify, sync, events, disconnect) ----

const otherUsers = async (store: Store) =>
  Boolean(
    store.clientId &&
    (await prisma.store.findFirst({
      where: {
        id: { not: store.id },
        clientId: store.clientId,
        platform: { in: [...GOOGLE_PLATFORMS] },
        status: "active",
      },
      select: { id: true },
    })),
  );

const connector = (platform: GooglePlatform) => ({
  verify: async (store: Store) => {
    await accessToken(store.id);
    await addLog(store, "info", "auth", "Connection verified");
    return freshStore(store.id);
  },
  syncWebhooks: (store: Store) => {
    requireActive(store);
    if (!sourceOf(store)) throw new HttpError(409, "Choose the file first");
    return sync(store.id);
  },
  setEvents: async (store: Store, requested: unknown) => {
    const { events } = PRODUCTS[platform];
    if (
      !Array.isArray(requested) ||
      requested.length > 50 ||
      requested.some((name) => !events.some((e) => e.event === name))
    ) {
      throw new HttpError(400, "Choose supported events only");
    }
    requireActive(store);
    const chosen = [...new Set(requested as string[])];
    const removed = enabledEvents(store).filter(
      (name) => !chosen.includes(name),
    );
    const [updated] = await prisma.$transaction([
      prisma.store.update({
        where: { id: store.id },
        data: { enabledEvents: chosen },
      }),
      // Messages of an event that is no longer received are paused, not deleted.
      prisma.messageRule.updateMany({
        where: {
          storeId: store.id,
          userSrno: store.userSrno,
          event: { in: removed },
        },
        data: { enabled: false },
      }),
    ]);
    await addLog(
      store,
      "info",
      "webhooks",
      `Events updated: ${chosen.length} enabled`,
    );
    return updated;
  },
  /** First call disconnects and keeps the history; a second call removes it. */
  disconnect: async (store: Store) => {
    if (store.status === "disconnected") {
      await prisma.store.delete({ where: { id: store.id } });
      return { removed: true, webhooksRemoved: true, mappingsDisabled: true };
    }
    let revoked = true;
    if (store.status === "active") {
      await stopPush(store, stateOf(store).push).catch(() => undefined);
    }
    // One Google grant serves every file of the account: revoke it with the last one.
    const token = decrypt(store.refreshTokenEnc);
    if (token && !(await otherUsers(store))) {
      try {
        const { status } = await send(OAUTH_REVOKE, form({ token }));
        revoked = status === 200 || status === 400; // 400: already invalid
      } catch (error) {
        revoked = false;
        logger.warn({ err: error, storeId: store.id }, "Google revoke failed");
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
          webhookSecretEnc: null,
          webhookStatus: asJson({ ...stateOf(store), push: null }),
        },
      }),
    ]);
    await addLog(
      store,
      revoked ? "info" : "warn",
      "auth",
      revoked
        ? "Disconnected"
        : "Disconnected; remove the app's access in your Google account",
    );
    return { removed: false, webhooksRemoved: revoked, mappingsDisabled: true };
  },
});

export const sheetsConnector = connector("googlesheets");
export const formsConnector = connector("googleforms");
