// Connecting LeadSquared accounts through their API keys, and their webhooks.
// Keys are only ever sent to LeadSquared's own regional API hosts (a fixed list).
import { Prisma, type Store } from "../../../generated/prisma/client";
import { decrypt, encrypt, randomId, sha256 } from "../../lib/crypto";
import { env, features } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { type Rec, rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { type SafeResponse, safeRequest } from "../../lib/safeHttp";
import { addLog } from "../activity/activityLog";
import { enabledEvents } from "../integrations/catalog";
import { LSQ_EVENTS, type LsqEvent } from "./events";

export const LSQ_HOSTS = [
  "api.leadsquared.com",
  "api-us11.leadsquared.com",
  "api-in21.leadsquared.com",
  "api-in22.leadsquared.com",
  "api-me61.leadsquared.com",
  "api-ir31.leadsquared.com",
  "api-ca12.leadsquared.com",
];
/** Set on every webhook LeadSquared sends us; one secret per account. */
export const SECRET_HEADER = "X-Celitix-Secret";
const RELEASED = ["disconnected"];

/** Swapped in tests; production always uses the SSRF-safe client. */
export const lsqHttp = { request: safeRequest };

interface Credentials {
  host: string;
  accessKey: string;
  secretKey: string;
}

const isUniqueViolation = (error: unknown) => rec(error).code === "P2002";

const key = (value: unknown, name: string) => {
  const result = typeof value === "string" ? value.trim() : "";
  if (!/^[\x21-\x7e]{10,255}$/.test(result))
    throw new HttpError(400, `Enter a valid ${name}`);
  return result;
};

/**
 * What LeadSquared said went wrong. Not every error carries ExceptionMessage, so
 * otherwise the reply itself is shown, with anything secret we sent blanked out.
 */
const reasonOf = (
  response: SafeResponse,
  data: Rec | null,
  secrets: string[],
) => {
  let reason = text(data?.ExceptionMessage);
  if (!reason) {
    // Newer replies are "problem details": a detail line, sometimes with field errors.
    const problem = [
      text(data?.detail),
      data?.errors ? JSON.stringify(data.errors) : null,
    ]
      .filter(Boolean)
      .join(" ");
    const said =
      [text(data?.Message), text(data?.message), problem].find(
        (v) => typeof v === "string" && v,
      ) ??
      response.text
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    reason = `status ${response.status}${said && said !== "{}" ? `: ${said}` : ""}`;
  }
  return secrets
    .filter(Boolean)
    .reduce((t, secret) => t.replaceAll(secret, "***"), reason)
    .slice(0, 300);
};

/** Errors are 400 (the user's keys) or 502; never 401, which is the panel's. */
const call = async (
  { host, accessKey, secretKey }: Credentials,
  path: string,
  { method = "GET", body }: { method?: string; body?: Rec } = {},
): Promise<Rec> => {
  if (!LSQ_HOSTS.includes(host))
    throw new HttpError(400, "Choose your LeadSquared API host");
  let response: SafeResponse;
  try {
    response = await lsqHttp.request(`https://${host}/v2/Webhook.svc/${path}`, {
      method,
      headers: {
        Accept: "application/json",
        "x-LSQ-AccessKey": accessKey,
        "x-LSQ-SecretKey": secretKey,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new HttpError(
      502,
      "Could not reach LeadSquared: the request failed or timed out",
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new HttpError(
      400,
      "LeadSquared rejected the keys. Check the keys and the API host.",
    );
  }
  let data: Rec | null = null;
  try {
    const parsed: unknown = JSON.parse(response.text);
    data = parsed && typeof parsed === "object" ? (parsed as Rec) : null;
  } catch {
    // Reported below.
  }
  if (
    response.status < 200 ||
    response.status >= 300 ||
    !data ||
    data.Status === "Error"
  ) {
    const headers = JSON.parse(text(body?.CustomHeaders) ?? "[]") as unknown[];
    const secrets = [
      accessKey,
      secretKey,
      ...headers.map((h) => text(rec(h).Value) ?? ""),
    ];
    throw new HttpError(
      502,
      `LeadSquared error: ${reasonOf(response, data, secrets)}`,
    );
  }
  return data;
};

/** The cheapest call that proves the keys work. */
const check = (creds: Credentials) =>
  call(creds, "Retrieve", {
    method: "POST",
    body: {
      Parameter: { Type: "Webhook", WebhookEvent: "Lead_Post_Create" },
      Paging: { PageIndex: 1, PageSize: 1 },
    },
  });

const credentialsOf = (store: Store): Credentials => {
  const accessKey = decrypt(store.accessTokenEnc);
  const secretKey = decrypt(store.clientSecretEnc);
  if (!accessKey || !secretKey)
    throw new HttpError(409, "Reconnect the account first");
  return { host: store.shopDomain.split("/")[0] ?? "", accessKey, secretKey };
};

/** LeadSquared webhook ids by topic, kept with the webhook status. */
const webhookIds = (store: Store): Record<string, string> => {
  const ids = rec(rec(store.webhookStatus).ids);
  return Object.fromEntries(
    Object.entries(ids).flatMap(([topic, id]) => {
      const t = text(id);
      return t ? [[topic, t]] : [];
    }),
  );
};

const remove = (store: Store, id: string) =>
  call(credentialsOf(store), `Delete?webhookId=${encodeURIComponent(id)}`);

const create = async (store: Store, definition: LsqEvent) => {
  const secret = decrypt(store.webhookSecretEnc);
  if (!secret) throw new HttpError(409, "Reconnect the account first");
  const result = await call(credentialsOf(store), "Create", {
    method: "POST",
    body: {
      Description: `Celitix ${definition.label}`,
      // The payload does not name its event, so the address does.
      URL: `${env.PUBLIC_URL}/webhooks/leadsquared/${store.id}?topic=${definition.topic}`,
      Method: "POST",
      ContentType: "application/json",
      WebhookEvent: definition.code,
      // Part of LeadSquared's documented body, even when unused.
      IsSpecificLandingPage: false,
      // Like CustomHeaders, JSON written as text.
      WebhookProperties: definition.properties
        ? JSON.stringify(definition.properties)
        : null,
      NotifyOnFailure: false,
      // Must be JSON written as text: LeadSquared answers 400 to a real array.
      CustomHeaders: JSON.stringify([{ Key: SECRET_HEADER, Value: secret }]),
    },
  });
  const id = text(rec(result.Message).Id);
  if (!id) throw new HttpError(502, "LeadSquared did not return a webhook id");
  return id.slice(0, 100);
};

/** Leaves one webhook per selected event, and remembers their ids. */
const sync = async (store: Store, events = enabledEvents(store)) => {
  if (!features.webhooksEnabled) {
    throw new HttpError(
      409,
      "Webhooks need PUBLIC_URL to be a public https:// address",
    );
  }
  const ids = { ...webhookIds(store) };
  const failed: { topic: string; error: string }[] = [];
  for (const definition of LSQ_EVENTS) {
    const { topic } = definition;
    const wanted = events.includes(definition.event);
    try {
      if (wanted && !ids[topic]) ids[topic] = await create(store, definition);
      const existing = ids[topic];
      if (!wanted && existing) {
        await remove(store, existing);
        delete ids[topic];
      }
    } catch (error) {
      failed.push({ topic, error: (error as Error).message });
    }
  }
  const registered = Object.keys(ids);
  const updated = await prisma.store.update({
    where: { id: store.id },
    data: {
      webhookStatus: { registered, failed, ids, syncedAt: Date.now() },
    },
  });
  await addLog(
    store,
    failed.length ? "warn" : "info",
    "webhooks",
    `Webhooks synced: ${registered.length} active, ${failed.length} failed`,
  );
  return updated;
};

export const connect = async (userSrno: number, body: Rec): Promise<Store> => {
  const host = text(body.host) ?? "";
  if (!LSQ_HOSTS.includes(host))
    throw new HttpError(400, "Choose your LeadSquared API host");
  const creds: Credentials = {
    host,
    accessKey: key(body.accessKey, "Access key"),
    secretKey: key(body.secretKey, "Secret key"),
  };
  // One connection per access key, without showing the key.
  const domain = `${host}/${sha256(creds.accessKey).slice(0, 8)}`;
  const taken = await prisma.store.findUnique({
    where: { shopDomain: domain },
  });
  if (taken && taken.userSrno !== userSrno && !RELEASED.includes(taken.status))
    throw new HttpError(
      409,
      "These keys are already connected to another account",
    );
  await check(creds);
  const name = (text(body.name) ?? "").trim().slice(0, 100);
  const fields = {
    userSrno,
    platform: "leadsquared",
    shopDomain: domain,
    authType: "api_keys",
    accessTokenEnc: encrypt(creds.accessKey),
    clientSecretEnc: encrypt(creds.secretKey),
    status: "active",
    connectedAt: new Date(),
  };

  let reconnected = false;
  let store: Store;
  try {
    store = await prisma.$transaction(async (tx) => {
      const existing = await tx.store.findUnique({
        where: { shopDomain: domain },
      });
      if (
        existing &&
        existing.userSrno === userSrno &&
        existing.platform === "leadsquared"
      ) {
        reconnected = true;
        return tx.store.update({
          where: { id: existing.id },
          data: {
            ...fields,
            name: name || existing.name || "LeadSquared",
            webhookSecretEnc: existing.webhookSecretEnc ?? encrypt(randomId()),
          },
        });
      }
      if (existing) {
        if (!RELEASED.includes(existing.status))
          throw new HttpError(
            409,
            "These keys are already connected to another account",
          );
        // Released by its previous owner: its history goes with it.
        await tx.store.delete({ where: { id: existing.id } });
      }
      return tx.store.create({
        data: {
          ...fields,
          name: name || "LeadSquared",
          webhookSecretEnc: encrypt(randomId()),
          enabledEvents: [],
        },
      });
    });
  } catch (error) {
    if (isUniqueViolation(error))
      throw new HttpError(
        409,
        "These keys are already connected to another account",
      );
    throw error;
  }
  await addLog(
    store,
    "info",
    "auth",
    reconnected ? "Account reconnected" : "Account connected",
  );

  if (features.webhooksEnabled) {
    try {
      store = await sync(store);
    } catch (error) {
      logger.warn(
        { err: error, shop: domain },
        "Webhook sync failed after connect",
      );
      await addLog(
        store,
        "warn",
        "webhooks",
        `Webhook sync failed: ${(error as Error).message}`,
      );
    }
  }
  return store;
};

export const verify = async (store: Store) => {
  await check(credentialsOf(store));
  await addLog(store, "info", "auth", "Connection verified");
  return store;
};

export const syncWebhooks = (store: Store) => sync(store);

/** Saves only the events whose webhooks LeadSquared accepted. */
export const setEvents = async (store: Store, requested: unknown) => {
  if (
    !Array.isArray(requested) ||
    requested.length > 50 ||
    requested.some((name) => !LSQ_EVENTS.some((e) => e.event === name))
  ) {
    throw new HttpError(400, "Choose supported events only");
  }
  if (store.status !== "active")
    throw new HttpError(409, "Reconnect the account first");
  const chosen = [...new Set(requested as string[])];
  const synced = await sync(store, chosen);
  const ids = webhookIds(synced);
  const confirmed = chosen.filter((name) => {
    const topic = LSQ_EVENTS.find((e) => e.event === name)?.topic;
    return topic ? Boolean(ids[topic]) : false;
  });
  const removed = enabledEvents(store).filter((n) => !confirmed.includes(n));
  const [updated] = await prisma.$transaction([
    prisma.store.update({
      where: { id: store.id },
      data: { enabledEvents: confirmed },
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
    `Events updated: ${confirmed.length} enabled`,
  );
  return updated;
};

/** First call disconnects and keeps the history; a second call removes the account. */
export const disconnect = async (store: Store) => {
  if (store.status === "disconnected") {
    await prisma.store.delete({ where: { id: store.id } });
    return { removed: true, webhooksRemoved: true, mappingsDisabled: true };
  }
  let webhooksRemoved = true;
  for (const id of Object.values(webhookIds(store))) {
    try {
      await remove(store, id);
    } catch (error) {
      webhooksRemoved = false;
      logger.warn(
        { err: error, shop: store.shopDomain },
        "Could not remove a webhook",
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
        clientSecretEnc: null,
        accessTokenEnc: null,
        // Webhooks left behind in LeadSquared can no longer be verified.
        webhookSecretEnc: null,
        webhookStatus: Prisma.DbNull,
      },
    }),
  ]);
  await addLog(
    store,
    webhooksRemoved ? "info" : "warn",
    "auth",
    `Disconnected${webhooksRemoved ? "" : " (some webhooks may remain in LeadSquared)"}`,
  );
  return { removed: false, webhooksRemoved, mappingsDisabled: true };
};
