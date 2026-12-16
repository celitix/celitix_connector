// Connecting WooCommerce stores through their REST API keys, and their webhooks.
// Keys are either pasted by the user or issued by the store itself: WooCommerce's
// authorize endpoint (/wc-auth/v1/authorize) lets the store admin approve Celitix and
// then POSTs new keys to our callback, so nothing has to be copied.
// Every store call goes through safeRequest: the address is the user's, so it must be a
// public https:// host (no requests into our own network).
import { Prisma, type Store } from "../../../generated/prisma/client";
import { decrypt, encrypt, randomId, sha256 } from "../../lib/crypto";
import { env, features } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { type Rec, rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import {
  parsePublicUrl,
  type SafeRequestOptions,
  safeRequest,
  UnsafeUrlError,
} from "../../lib/safeHttp";
import { addLog } from "../activity/activityLog";
import { enabledEvents } from "../integrations/catalog";
import { parseWebhookStatus } from "../shopify/webhookTopics";
import { WOO_EVENTS } from "./events";

const STATE_TTL_MS = 15 * 60_000;
const APP_NAME = "Celitix";
/** Statuses without credentials: another account may claim the site by proving access. */
const RELEASED = ["disconnected", "uninstalled"];

/** Swapped in tests; production always uses the SSRF-safe client. */
export const wooHttp = { request: safeRequest };

interface Credentials {
  key: string;
  secret: string;
}

const isUniqueViolation = (error: unknown) => rec(error).code === "P2002";

/** "https://Example.com/shop/" -> "example.com/shop" */
export const parseSiteUrl = (raw: unknown): string => {
  let value = typeof raw === "string" ? raw.trim() : "";
  if (value && !/^[a-z]+:\/\//i.test(value)) value = `https://${value}`;
  let url: URL;
  try {
    url = parsePublicUrl(value);
  } catch (error) {
    throw new HttpError(400, `Store URL: ${(error as Error).message}`);
  }
  const site = `${url.host}${url.pathname}`.replace(/\/+$/, "").toLowerCase();
  if (
    url.search ||
    url.hash ||
    !url.hostname.includes(".") ||
    site.length > 200
  ) {
    throw new HttpError(
      400,
      "Enter the store address, e.g. https://example.com",
    );
  }
  if (url.hostname.toLowerCase().endsWith(".myshopify.com")) {
    throw new HttpError(400, "This is a Shopify store. Connect it as Shopify.");
  }
  return site;
};

const apiKey = (value: unknown, prefix: "ck" | "cs", name: string) => {
  const result = typeof value === "string" ? value.trim() : "";
  if (!new RegExp(`^${prefix}_[A-Za-z0-9]{10,100}$`).test(result)) {
    throw new HttpError(400, `Enter the ${name} (starts with ${prefix}_)`);
  }
  return result;
};

const credentialsOf = (store: Store): Credentials => {
  const key = decrypt(store.accessTokenEnc);
  const secret = decrypt(store.clientSecretEnc);
  if (!key || !secret) throw new HttpError(409, "Reconnect the store first");
  return { key, secret };
};

/** Errors are 400 (the user's keys or site) or 502; never 401, which is the panel's. */
const call = async (
  site: string,
  { key, secret }: Credentials,
  path: string,
  { method = "GET", body }: { method?: string; body?: unknown } = {},
): Promise<unknown> => {
  const url = `https://${site}/wp-json${path}`;
  const send = async (target: string, auth: Record<string, string>) => {
    const options: SafeRequestOptions = {
      method,
      headers: {
        Accept: "application/json",
        ...auth,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    };
    try {
      return await wooHttp.request(target, options);
    } catch (error) {
      const reason =
        error instanceof UnsafeUrlError
          ? error.message
          : "the request failed or timed out";
      throw new HttpError(502, `Could not reach the store: ${reason}`);
    }
  };
  const basic = Buffer.from(`${key}:${secret}`).toString("base64");
  let response = await send(url, { Authorization: `Basic ${basic}` });
  // Some hosts drop the Authorization header, so WooCommerce sees no user at all. It
  // then accepts the keys in the query string (HTTPS only, per its docs).
  if (
    response.status === 401 &&
    response.text.includes('"woocommerce_rest_cannot_')
  ) {
    const query = new URLSearchParams({
      consumer_key: key,
      consumer_secret: secret,
    });
    response = await send(
      `${url}${url.includes("?") ? "&" : "?"}${query.toString()}`,
      {},
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new HttpError(
      400,
      "WooCommerce rejected the keys. Use keys with Read/Write permission.",
    );
  }
  if (response.status === 404) {
    throw new HttpError(
      400,
      "WooCommerce API not found. Check the URL and enable pretty permalinks.",
    );
  }
  if (response.status < 200 || response.status >= 300) {
    throw new HttpError(502, `The store responded with ${response.status}`);
  }
  try {
    return JSON.parse(response.text) as unknown;
  } catch {
    throw new HttpError(502, "The store did not return a WooCommerce response");
  }
};

/** Store name, currency and timezone. Also proves the keys work. */
const details = async (site: string, creds: Credentials) => {
  await call(site, creds, "/wc/v3/orders?per_page=1");
  const optional = (path: string) =>
    call(site, creds, path).then(rec, (): Rec => ({}));
  const [index, currency] = await Promise.all([
    optional("/"),
    optional("/wc/v3/data/currencies/current"),
  ]);
  return {
    name: (text(index.name) ?? site).slice(0, 200),
    currency: text(currency.code)?.slice(0, 16) ?? null,
    timezone: text(index.timezone_string)?.slice(0, 64) ?? null,
  };
};

const deliveryUrl = (store: Store) =>
  `${env.PUBLIC_URL}/webhooks/woocommerce/${store.id}`;

interface WooWebhook {
  id: number;
  topic: string;
  status: string;
  delivery_url: string;
}

const ownWebhooks = async (store: Store): Promise<WooWebhook[]> => {
  const list = await call(
    store.shopDomain,
    credentialsOf(store),
    "/wc/v3/webhooks?per_page=100",
  );
  return (Array.isArray(list) ? list : [])
    .map((hook) => {
      const h = rec(hook);
      return {
        id: Number(h.id),
        topic: text(h.topic) ?? "",
        status: text(h.status) ?? "",
        delivery_url: text(h.delivery_url) ?? "",
      };
    })
    .filter(
      (h) =>
        Number.isSafeInteger(h.id) && h.delivery_url === deliveryUrl(store),
    );
};

const removeWebhook = (store: Store, id: number) =>
  call(
    store.shopDomain,
    credentialsOf(store),
    `/wc/v3/webhooks/${id}?force=true`,
    { method: "DELETE" },
  );

const requireWebhooks = () => {
  if (!features.webhooksEnabled) {
    throw new HttpError(
      409,
      "Webhooks need PUBLIC_URL to be a public https:// address",
    );
  }
};

/** Leaves exactly one active webhook per topic needed by the selected events. */
const sync = async (store: Store, events = enabledEvents(store)) => {
  requireWebhooks();
  const secret = decrypt(store.webhookSecretEnc);
  if (!secret) throw new HttpError(409, "Reconnect the store first");
  const wanted = new Set(
    WOO_EVENTS.filter((e) => events.includes(e.event)).flatMap((e) => e.topics),
  );
  const registered: string[] = [];
  const failed: { topic: string; error: string }[] = [];
  for (const hook of await ownWebhooks(store)) {
    if (
      wanted.has(hook.topic) &&
      hook.status === "active" &&
      !registered.includes(hook.topic)
    ) {
      registered.push(hook.topic);
    } else await removeWebhook(store, hook.id);
  }
  for (const topic of wanted) {
    if (registered.includes(topic)) continue;
    try {
      await call(store.shopDomain, credentialsOf(store), "/wc/v3/webhooks", {
        method: "POST",
        body: {
          name: `Celitix ${topic}`,
          topic,
          delivery_url: deliveryUrl(store),
          secret,
          status: "active",
        },
      });
      registered.push(topic);
    } catch (error) {
      failed.push({ topic, error: (error as Error).message });
    }
  }
  const updated = await prisma.store.update({
    where: { id: store.id },
    data: { webhookStatus: { registered, failed, syncedAt: Date.now() } },
  });
  await addLog(
    store,
    failed.length ? "warn" : "info",
    "webhooks",
    `Webhooks synced: ${registered.length} active, ${failed.length} failed`,
  );
  return updated;
};

const assertAvailable = async (site: string, userSrno: number) => {
  const existing = await prisma.store.findUnique({
    where: { shopDomain: site },
  });
  if (
    existing &&
    existing.userSrno !== userSrno &&
    !RELEASED.includes(existing.status)
  ) {
    throw new HttpError(
      409,
      "This store is already connected to another account",
    );
  }
};

/** Checks the keys against the store and saves it (new, or the same store again). */
const saveStore = async (
  userSrno: number,
  site: string,
  creds: Credentials,
): Promise<Store> => {
  await assertAvailable(site, userSrno);
  const info = await details(site, creds);
  const fields = {
    ...info,
    userSrno,
    platform: "woocommerce",
    shopDomain: site,
    authType: "api_keys",
    clientId: null,
    clientSecretEnc: encrypt(creds.secret),
    accessTokenEnc: encrypt(creds.key),
    refreshTokenEnc: null,
    tokenExpiresAt: null,
    refreshExpiresAt: null,
    scopes: "read_write",
    status: "active",
    connectedAt: new Date(),
  };

  let reconnected = false;
  let store: Store;
  try {
    store = await prisma.$transaction(async (tx) => {
      const existing = await tx.store.findUnique({
        where: { shopDomain: site },
      });
      if (
        existing &&
        existing.userSrno === userSrno &&
        existing.platform === "woocommerce"
      ) {
        reconnected = true;
        return tx.store.update({
          where: { id: existing.id },
          data: {
            ...fields,
            // Kept, so webhooks already in WooCommerce still verify.
            webhookSecretEnc: existing.webhookSecretEnc ?? encrypt(randomId()),
            webhookStatus: Prisma.DbNull,
          },
        });
      }
      if (existing) {
        if (!RELEASED.includes(existing.status)) {
          throw new HttpError(
            409,
            "This store is already connected to another account",
          );
        }
        // Released by its previous owner: its history goes with it.
        await tx.store.delete({ where: { id: existing.id } });
      }
      // A new store starts with no events: the user picks them from its own list.
      return tx.store.create({
        data: {
          ...fields,
          webhookSecretEnc: encrypt(randomId()),
          enabledEvents: [],
        },
      });
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new HttpError(
        409,
        "This store is already connected to another account",
      );
    }
    throw error;
  }
  await addLog(
    store,
    "info",
    "auth",
    reconnected ? "Store reconnected" : "Store connected",
  );

  // Also with no events yet: records that the webhook API works.
  if (features.webhooksEnabled) {
    try {
      store = await sync(store);
    } catch (error) {
      logger.warn(
        { err: error, shop: site },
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

export const connect = (userSrno: number, body: Rec) => {
  const site = parseSiteUrl(body.siteUrl);
  return saveStore(userSrno, site, {
    key: apiKey(body.consumerKey, "ck", "Consumer key"),
    secret: apiKey(body.consumerSecret, "cs", "Consumer secret"),
  });
};

/**
 * "Connect with WooCommerce": the address of the store's own approval page. `user_id`
 * is a random, single-use value that ties the keys to this request and this account.
 */
export const startAuthorize = async (userSrno: number, body: Rec) => {
  if (!features.webhooksEnabled) {
    throw new HttpError(
      409,
      "Connecting with WooCommerce needs PUBLIC_URL to be a public https:// address",
    );
  }
  const site = parseSiteUrl(body.siteUrl);
  await assertAvailable(site, userSrno);
  const state = randomId();
  await prisma.oauthState.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });
  await prisma.oauthState.create({
    data: {
      stateHash: sha256(state),
      userSrno,
      platform: "woocommerce",
      shopDomain: site,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    },
  });
  const query = new URLSearchParams({
    app_name: APP_NAME,
    scope: "read_write", // webhooks need write access
    user_id: state,
    return_url: `${env.PUBLIC_URL}/oauth/woocommerce/return`,
    callback_url: `${env.PUBLIC_URL}/oauth/woocommerce/callback`,
  });
  return {
    authorizeUrl: `https://${site}/wc-auth/v1/authorize?${query.toString()}`,
  };
};

const liveState = (state: unknown) =>
  typeof state === "string" && state && state.length <= 128
    ? prisma.oauthState.findFirst({
        where: {
          stateHash: sha256(state),
          platform: "woocommerce",
          expiresAt: { gte: new Date() },
        },
      })
    : Promise.resolve(null);

/**
 * WooCommerce's POST with the new keys (no panel session). They are only parked here,
 * encrypted, until the account that started it finishes in the panel; the keys are
 * then checked against the site that account named.
 */
export const receiveKeys = async (body: Rec) => {
  const record = await liveState(body.user_id);
  if (!record)
    throw new HttpError(400, "Unknown or expired connection request");
  if (body.key_permissions !== "read_write") {
    throw new HttpError(400, "Celitix needs Read/Write access");
  }
  const creds: Credentials = {
    key: apiKey(body.consumer_key, "ck", "Consumer key"),
    secret: apiKey(body.consumer_secret, "cs", "Consumer secret"),
  };
  // Single use: a second delivery for the same request is refused.
  const { count } = await prisma.oauthState.updateMany({
    where: { stateHash: record.stateHash, pendingId: null },
    data: { pendingId: randomId(), codeEnc: encrypt(JSON.stringify(creds)) },
  });
  if (count !== 1) throw new HttpError(409, "These keys were already received");
};

/** Where the browser goes after the approval page: { pendingId } or { error }. */
export const returned = async (p: { success: unknown; userId: unknown }) => {
  const record = await liveState(p.userId);
  if (!record) return { error: "expired" };
  if (String(p.success) !== "1") return { error: "denied" };
  // Approved, but the keys never reached us (a firewall, or the store could not call
  // our address).
  if (!record.pendingId) return { error: "no_keys" };
  return { pendingId: record.pendingId };
};

export const completeAuthorize = async (
  userSrno: number,
  pendingId: unknown,
) => {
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
        platform: "woocommerce",
        expiresAt: { gte: new Date() },
      },
    });
    if (!row) return null;
    const { count } = await tx.oauthState.deleteMany({
      where: { stateHash: row.stateHash },
    });
    return count === 1 ? row : null;
  });
  const saved = rec(JSON.parse(decrypt(record?.codeEnc) ?? "null"));
  if (
    !record ||
    typeof saved.key !== "string" ||
    typeof saved.secret !== "string"
  )
    throw invalid();
  return saveStore(userSrno, record.shopDomain, {
    key: saved.key,
    secret: saved.secret,
  });
};

export const verify = async (store: Store) => {
  const info = await details(store.shopDomain, credentialsOf(store));
  const updated = await prisma.store.update({
    where: { id: store.id },
    data: info,
  });
  await addLog(updated, "info", "auth", "Connection verified");
  return updated;
};

export const syncWebhooks = (store: Store) => sync(store);

/** Saves only the events whose webhooks the store accepted. */
export const setEvents = async (store: Store, requested: unknown) => {
  if (
    !Array.isArray(requested) ||
    requested.length > 50 ||
    requested.some((key) => !WOO_EVENTS.some((e) => e.event === key))
  ) {
    throw new HttpError(400, "Choose supported events only");
  }
  if (store.status !== "active")
    throw new HttpError(409, "Reconnect the store first");
  const chosen = [...new Set(requested as string[])];
  const synced = await sync(store, chosen);
  const failed = new Set(
    parseWebhookStatus(synced.webhookStatus)?.failed.map((f) => f.topic),
  );
  const confirmed = chosen.filter(
    (key) =>
      !WOO_EVENTS.find((e) => e.event === key)?.topics.some((t) =>
        failed.has(t),
      ),
  );
  const removed = enabledEvents(store).filter(
    (key) => !confirmed.includes(key),
  );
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

/** First call disconnects and keeps the history; a second call removes the store. */
export const disconnect = async (store: Store) => {
  if (store.status === "disconnected") {
    await prisma.store.delete({ where: { id: store.id } });
    return { removed: true, webhooksRemoved: true, mappingsDisabled: true };
  }
  let webhooksRemoved = true;
  if (store.status === "active" && env.PUBLIC_URL) {
    try {
      for (const hook of await ownWebhooks(store))
        await removeWebhook(store, hook.id);
    } catch (error) {
      webhooksRemoved = false;
      logger.warn(
        { err: error, shop: store.shopDomain },
        "Could not remove webhooks",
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
        // Webhooks left behind in WooCommerce can no longer be verified.
        webhookSecretEnc: null,
        webhookStatus: Prisma.DbNull,
      },
    }),
  ]);
  await addLog(
    store,
    webhooksRemoved ? "info" : "warn",
    "auth",
    `Disconnected ${store.shopDomain}${webhooksRemoved ? "" : " (some webhooks may remain in WooCommerce)"}`,
  );
  return { removed: false, webhooksRemoved, mappingsDisabled: true };
};
