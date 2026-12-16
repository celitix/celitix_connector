// Connecting, verifying and disconnecting Shopify stores. Every lookup is scoped to the
// signed-in account's userSrno.
import { Prisma, type Store } from "../../../generated/prisma/client";
import { decrypt, encrypt, randomId, sha256 } from "../../lib/crypto";
import { env, features, shopifyScopes } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { ms, rec } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { addLog } from "../activity/activityLog";
import { enabledEvents, eventByKey } from "../integrations/catalog";
import { freshworksConnector } from "../freshworks/service";
import { formsConnector, sheetsConnector } from "../google/service";
import * as lsq from "../leadsquared/service";
import * as woo from "../woocommerce/service";
import { salesforceConnector } from "../salesforce/service";
import { slackConnector } from "../slack/service";
import { crmConnector } from "../zoho/crm.service";
import { deskConnector } from "../zoho/desk.service";

/** Every platform but Shopify has its own service; Shopify is handled here. */
const CONNECTORS = {
  woocommerce: woo,
  leadsquared: lsq,
  googlesheets: sheetsConnector,
  googleforms: formsConnector,
  zoho: crmConnector,
  zohodesk: deskConnector,
  freshdesk: freshworksConnector,
  freshsales: freshworksConnector,
  slack: slackConnector,
  salesforce: salesforceConnector,
} as const;
const connectorOf = (store: Store) =>
  Object.hasOwn(CONNECTORS, store.platform)
    ? CONNECTORS[store.platform as keyof typeof CONNECTORS]
    : null;
import { readShop, SHOP_QUERY, shopifyClient } from "./adminClient";
import { buildAuthorizeUrl, type TokenSet, tokenApi } from "./oauth";
import { isShopDomain, normalizeShopDomain } from "./shopDomain";
import {
  parseWebhookStatus,
  removeWebhooks,
  syncWebhooks,
} from "./webhookTopics";

const STATE_TTL_MS = 10 * 60_000;
/** Statuses without credentials: another account may claim the domain by proving access. */
const RELEASED = ["disconnected", "uninstalled"];

const isUniqueViolation = (error: unknown) => rec(error).code === "P2002";

/** Never includes credentials. */
export const toPublicStore = (store: Store) => ({
  id: store.id,
  shopDomain: store.shopDomain,
  name: store.name,
  email: store.email,
  currency: store.currency,
  timezone: store.timezone,
  authType: store.authType,
  scopes: store.scopes ? store.scopes.split(",") : [],
  status: store.status,
  webhooks: parseWebhookStatus(store.webhookStatus),
  lastWebhookAt: ms(store.lastWebhookAt),
  enabledEvents: enabledEvents(store),
  connectedAt: ms(store.connectedAt ?? store.createdAt),
  createdAt: ms(store.createdAt),
});

const parseId = (id: unknown): number => {
  const value =
    typeof id === "string" && /^\d{1,10}$/.test(id) ? Number(id) : NaN;
  if (!Number.isSafeInteger(value) || value < 1)
    throw new HttpError(404, "Store not found");
  return value;
};

export const requireStore = async (
  id: unknown,
  userSrno: number,
): Promise<Store> => {
  const store = await prisma.store.findFirst({
    where: { id: parseId(id), userSrno },
  });
  if (!store) throw new HttpError(404, "Store not found");
  return store;
};

export const listStores = (userSrno: number) =>
  prisma.store.findMany({
    where: { userSrno },
    orderBy: [{ connectedAt: "desc" }, { id: "desc" }],
  });

const requireShop = (raw: unknown): string => {
  const shop = normalizeShopDomain(raw);
  if (!shop)
    throw new HttpError(
      400,
      "Enter a valid store domain, e.g. my-store.myshopify.com",
    );
  return shop;
};

const credential = (value: unknown, name: string): string => {
  const result = typeof value === "string" ? value.trim() : "";
  if (
    result.length < 10 ||
    result.length > 255 ||
    !/^[\x21-\x7e]+$/.test(result)
  ) {
    throw new HttpError(400, `Enter a valid ${name}`);
  }
  return result;
};

const assertAvailable = async (
  shop: string,
  userSrno: number,
): Promise<void> => {
  const existing = await prisma.store.findUnique({
    where: { shopDomain: shop },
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

const requireWebhooks = () => {
  if (!features.webhooksEnabled) {
    throw new HttpError(
      409,
      "Webhooks need PUBLIC_URL to be a public https:// address",
    );
  }
};

const topicsFor = (events: string[]) =>
  events
    .map((key) => eventByKey(key)?.topic)
    .filter((t): t is string => Boolean(t));

const sync = async (
  store: Store,
  events = enabledEvents(store),
): Promise<Store> => {
  requireWebhooks();
  const status = await syncWebhooks(store.id, topicsFor(events));
  const updated = await prisma.store.update({
    where: { id: store.id },
    data: { webhookStatus: { ...status } },
  });
  await addLog(
    store,
    status.failed.length ? "warn" : "info",
    "webhooks",
    `Webhooks synced: ${status.registered.length} active, ${status.failed.length} failed`,
  );
  return updated;
};

/** Verifies the credentials against Shopify, then creates or updates the store. */
const save = async (p: {
  userSrno: number;
  shop: string;
  authType: "oauth" | "access_token" | "client_credentials";
  tokens: TokenSet;
  clientId?: string | null;
  clientSecret?: string | null;
}) => {
  const details = readShop(
    await shopifyClient.queryWithToken(
      p.shop,
      p.tokens.accessToken,
      SHOP_QUERY,
    ),
  );
  // The token must belong to the store that was named.
  if (!isShopDomain(details.domain) || details.domain !== p.shop) {
    throw new HttpError(400, "These credentials belong to a different store");
  }
  const fields = {
    userSrno: p.userSrno,
    platform: "shopify",
    shopDomain: p.shop,
    name: details.name,
    email: details.email,
    currency: details.currency,
    timezone: details.timezone,
    scopes: details.scopes,
    authType: p.authType,
    clientId: p.clientId ?? null,
    clientSecretEnc: encrypt(p.clientSecret),
    accessTokenEnc: encrypt(p.tokens.accessToken),
    refreshTokenEnc: encrypt(p.tokens.refreshToken),
    tokenExpiresAt: p.tokens.expiresAt,
    refreshExpiresAt: p.tokens.refreshExpiresAt,
    status: "active",
    connectedAt: new Date(),
  };

  let reconnected = false;
  let store: Store;
  try {
    store = await prisma.$transaction(async (tx) => {
      const existing = await tx.store.findUnique({
        where: { shopDomain: p.shop },
      });
      if (existing && existing.userSrno === p.userSrno) {
        reconnected = true;
        return tx.store.update({
          where: { id: existing.id },
          data: { ...fields, webhookStatus: Prisma.DbNull },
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
      return tx.store.create({ data: { ...fields, enabledEvents: [] } });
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

  if (features.webhooksEnabled) {
    try {
      store = await sync(store);
    } catch (error) {
      logger.warn(
        { err: error, shop: p.shop },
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
  return toPublicStore(store);
};

export const startOauth = async (userSrno: number, raw: unknown) => {
  if (!features.shopifyOauthEnabled) {
    throw new HttpError(409, "OAuth is not configured on the server");
  }
  const shop = requireShop(raw);
  await assertAvailable(shop, userSrno);
  const state = randomId();
  await prisma.oauthState.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });
  await prisma.oauthState.create({
    data: {
      stateHash: sha256(state),
      userSrno,
      platform: "shopify",
      shopDomain: shop,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    },
  });
  return {
    authorizeUrl: buildAuthorizeUrl({
      shop,
      state,
      apiKey: env.SHOPIFY_API_KEY,
      scopes: shopifyScopes,
      redirectUri: `${env.PUBLIC_URL}/oauth/callback`,
    }),
  };
};

/**
 * Called by Shopify's redirect (no panel session). The code is only parked here; the
 * signed-in owner of the flow must complete it from the panel.
 */
export const parkOauthCode = async (p: {
  state: string;
  shop: string;
  code: string;
}) => {
  if (!p.state || !p.code) return null;
  const stateHash = sha256(p.state);
  const pendingId = randomId();
  // Succeeds once per state, and only for the shop the flow was started for.
  const { count } = await prisma.oauthState.updateMany({
    where: {
      stateHash,
      platform: "shopify",
      shopDomain: p.shop,
      pendingId: null,
      expiresAt: { gte: new Date() },
    },
    data: { pendingId, codeEnc: encrypt(p.code) },
  });
  return count === 1 ? pendingId : null;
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
        platform: "shopify",
        expiresAt: { gte: new Date() },
      },
    });
    if (!row) return null;
    const { count } = await tx.oauthState.deleteMany({
      where: { stateHash: row.stateHash },
    });
    return count === 1 ? row : null;
  });
  if (!record || !isShopDomain(record.shopDomain)) throw invalid();
  await assertAvailable(record.shopDomain, userSrno);
  const tokens = await tokenApi.exchangeCode({
    shop: record.shopDomain,
    clientId: env.SHOPIFY_API_KEY,
    clientSecret: env.SHOPIFY_API_SECRET,
    code: decrypt(record.codeEnc) ?? "",
  });
  return save({ userSrno, shop: record.shopDomain, authType: "oauth", tokens });
};

export const connectWithCredentials = async (
  userSrno: number,
  body: Record<string, unknown>,
) => {
  const shop = requireShop(body.shop);
  await assertAvailable(shop, userSrno);
  const clientSecret = credential(
    body.clientSecret,
    "API secret key / client secret",
  );

  if (body.authType === "access_token") {
    const accessToken = credential(body.accessToken, "Admin API access token");
    return save({
      userSrno,
      shop,
      clientSecret,
      authType: "access_token",
      tokens: {
        accessToken,
        refreshToken: null,
        expiresAt: null,
        refreshExpiresAt: null,
        scopes: "",
      },
    });
  }
  if (body.authType === "client_credentials") {
    const clientId = credential(body.clientId, "client ID");
    const tokens = await tokenApi.clientCredentials({
      shop,
      clientId,
      clientSecret,
    });
    return save({
      userSrno,
      shop,
      clientId,
      clientSecret,
      authType: "client_credentials",
      tokens,
    });
  }
  throw new HttpError(400, "Unknown connection method");
};

// verify, syncStoreWebhooks, setEvents and disconnect serve every platform: other
// platforms than Shopify are handed to their own service.

export const verify = async (userSrno: number, id: unknown) => {
  const store = await requireStore(id, userSrno);
  const other = connectorOf(store);
  if (other) return toPublicStore(await other.verify(store));
  const details = readShop(await shopifyClient.query(store.id, SHOP_QUERY));
  const updated = await prisma.store.update({
    where: { id: store.id },
    data: {
      name: details.name,
      email: details.email,
      currency: details.currency,
      timezone: details.timezone,
      scopes: details.scopes,
    },
  });
  await addLog(updated, "info", "auth", "Connection verified");
  return toPublicStore(updated);
};

export const syncStoreWebhooks = async (userSrno: number, id: unknown) => {
  const store = await requireStore(id, userSrno);
  return toPublicStore(
    await (connectorOf(store)?.syncWebhooks(store) ?? sync(store)),
  );
};

/** Connectors whose webhooks the user adds by hand (Freshworks has no webhook API). */
const MANUAL_SETUP: Record<string, typeof freshworksConnector> = {
  freshdesk: freshworksConnector,
  freshsales: freshworksConnector,
};
const manualOf = (store: Store) =>
  Object.hasOwn(MANUAL_SETUP, store.platform)
    ? (MANUAL_SETUP[store.platform] as typeof freshworksConnector)
    : null;

/** What the user pastes to add the webhook by hand. */
export const webhookSetup = async (userSrno: number, id: unknown) => {
  const store = await requireStore(id, userSrno);
  const connector = manualOf(store);
  if (!connector)
    throw new HttpError(404, "This account has no manual webhook setup");
  return connector.setup(store);
};

/** Lets Celitix add the webhook itself, where the platform allows it. */
export const webhookAutoSetup = async (userSrno: number, id: unknown) => {
  const store = await requireStore(id, userSrno);
  const connector = manualOf(store);
  if (!connector)
    throw new HttpError(404, "This account has no automatic webhook setup");
  return connector.setup(await connector.autoSetup(store));
};

/** Saves only the events Shopify confirmed; the rest are reported as failed. */
export const setEvents = async (
  userSrno: number,
  id: unknown,
  requested: unknown,
) => {
  const store = await requireStore(id, userSrno);
  const other = connectorOf(store);
  if (other) return other.setEvents(store, requested);
  if (
    !Array.isArray(requested) ||
    requested.length > 50 ||
    requested.some((key) => !eventByKey(key))
  ) {
    throw new HttpError(400, "Choose supported events only");
  }
  if (store.status !== "active")
    throw new HttpError(409, "Reconnect the store first");
  const selected = [...new Set(requested as string[])];
  const synced = await sync(store, selected);
  const failed = new Set(
    parseWebhookStatus(synced.webhookStatus)?.failed.map((f) => f.topic),
  );
  const confirmed = selected.filter(
    (key) => !failed.has(eventByKey(key)?.topic ?? ""),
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
      where: { storeId: store.id, userSrno, event: { in: removed } },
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
export const disconnect = async (userSrno: number, id: unknown) => {
  const store = await requireStore(id, userSrno);
  const other = connectorOf(store);
  if (other) return other.disconnect(store);
  if (store.status === "disconnected") {
    await prisma.store.delete({ where: { id: store.id } });
    return { removed: true, webhooksRemoved: true, mappingsDisabled: true };
  }
  let webhooksRemoved = true;
  if (store.status === "active" && env.PUBLIC_URL) {
    try {
      await removeWebhooks(store.id);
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
      where: { storeId: store.id, userSrno },
      data: { enabled: false },
    }),
    prisma.store.update({
      where: { id: store.id },
      data: {
        status: "disconnected",
        clientSecretEnc: null,
        accessTokenEnc: null,
        refreshTokenEnc: null,
        tokenExpiresAt: null,
        refreshExpiresAt: null,
        webhookStatus: Prisma.DbNull,
      },
    }),
  ]);
  await addLog(
    store,
    webhooksRemoved ? "info" : "warn",
    "auth",
    `Disconnected ${store.shopDomain}${webhooksRemoved ? "" : " (some webhooks may remain in Shopify)"}`,
  );
  return { removed: false, webhooksRemoved, mappingsDisabled: true };
};
