// GraphQL Admin API client: keeps tokens fresh and retries throttled requests.
import type { Store } from "../../../generated/prisma/client";
import { decrypt, encrypt } from "../../lib/crypto";
import { env } from "../../lib/env";
import { rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { addLog } from "../activity/activityLog";
import { ShopifyAuthError, tokenApi } from "./oauth";

export class ShopifyApiError extends Error {
  readonly status: number | undefined;
  readonly retryable: boolean;

  constructor(
    message: string,
    {
      status,
      retryable = false,
    }: { status?: number; retryable?: boolean } = {},
  ) {
    super(message);
    this.name = "ShopifyApiError";
    this.status = status;
    this.retryable = retryable;
  }
}

const EXPIRY_MARGIN_MS = 60_000;
const REJECTED_TOKEN = "Shopify rejected the access token";
const refreshing = new Map<number, Promise<string>>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const requireReauth = async (
  store: Store,
  reason: string,
): Promise<ShopifyApiError> => {
  await prisma.store.update({
    where: { id: store.id },
    data: { status: "reauth_required" },
  });
  await addLog(store, "error", "auth", `Reconnect required: ${reason}`);
  return new ShopifyApiError("This store needs to be reconnected", {
    status: 401,
  });
};

const canRenew = (store: Store) =>
  store.authType === "client_credentials" || Boolean(store.refreshTokenEnc);

const renew = async (store: Store): Promise<string> => {
  const oauth = store.authType === "oauth";
  const clientSecret = oauth
    ? env.SHOPIFY_API_SECRET
    : (decrypt(store.clientSecretEnc) ?? "");
  const clientId = oauth ? env.SHOPIFY_API_KEY : (store.clientId ?? "");
  try {
    const tokens =
      store.authType === "client_credentials"
        ? await tokenApi.clientCredentials({
            shop: store.shopDomain,
            clientId,
            clientSecret,
          })
        : await tokenApi.refresh({
            shop: store.shopDomain,
            clientId,
            clientSecret,
            refreshToken: decrypt(store.refreshTokenEnc) ?? "",
          });
    await prisma.store.update({
      where: { id: store.id },
      data: {
        accessTokenEnc: encrypt(tokens.accessToken),
        // Refresh tokens rotate on use; keep the old one only if none was issued.
        ...(tokens.refreshToken
          ? { refreshTokenEnc: encrypt(tokens.refreshToken) }
          : {}),
        tokenExpiresAt: tokens.expiresAt,
        refreshExpiresAt: tokens.refreshExpiresAt,
      },
    });
    return tokens.accessToken;
  } catch (error) {
    if (error instanceof ShopifyAuthError && error.permanent) {
      throw await requireReauth(store, error.message);
    }
    logger.warn({ err: error, shop: store.shopDomain }, "Token renewal failed");
    throw new ShopifyApiError("Could not renew the Shopify access token", {
      retryable: true,
    });
  }
};

const accessToken = async (
  storeId: number,
  force: boolean,
): Promise<{ store: Store; token: string }> => {
  const store = await prisma.store.findUnique({ where: { id: storeId } });
  if (!store || store.status !== "active") {
    throw new ShopifyApiError("This store is not connected", { status: 409 });
  }
  const expired = store.tokenExpiresAt
    ? store.tokenExpiresAt.getTime() - EXPIRY_MARGIN_MS <= Date.now()
    : false;
  if (canRenew(store) && (expired || force)) {
    // One renewal at a time per store (in this process).
    let pending = refreshing.get(store.id);
    if (!pending) {
      pending = renew(store).finally(() => refreshing.delete(store.id));
      refreshing.set(store.id, pending);
    }
    return { store, token: await pending };
  }
  return { store, token: decrypt(store.accessTokenEnc) ?? "" };
};

const ERROR_MESSAGES: Record<number, string> = {
  401: REJECTED_TOKEN,
  402: "The Shopify store is frozen (payment required)",
  403: "The app is not allowed to perform this request. Check its access scopes.",
  404: "Shopify store or API version not found",
  423: "The Shopify store is locked",
};

const send = async (
  shop: string,
  token: string,
  query: string,
  variables?: unknown,
): Promise<unknown> => {
  let response: Response;
  try {
    response = await fetch(
      `https://${shop}/admin/api/${env.SHOPIFY_API_VERSION}/graphql.json`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Access-Token": token,
        },
        body: JSON.stringify({ query, variables }),
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      },
    );
  } catch {
    throw new ShopifyApiError("Could not reach Shopify", { retryable: true });
  }
  const body = rec(await response.json().catch(() => null));
  const errors = body.errors;
  const throttled =
    response.status === 429 ||
    (Array.isArray(errors) &&
      errors.some((e) => rec(rec(e).extensions).code === "THROTTLED"));
  if (throttled) {
    throw new ShopifyApiError("Shopify rate limit reached", {
      status: 429,
      retryable: true,
    });
  }
  if (!response.ok) {
    throw new ShopifyApiError(
      ERROR_MESSAGES[response.status] ?? `Shopify error (${response.status})`,
      {
        status: response.status,
        retryable: response.status >= 500,
      },
    );
  }
  if (errors) {
    const message = Array.isArray(errors)
      ? errors.map((e) => text(rec(e).message) ?? "").join("; ")
      : (text(errors) ?? "Shopify error");
    throw new ShopifyApiError(message.slice(0, 300));
  }
  if (!body.data)
    throw new ShopifyApiError("Empty response from Shopify", {
      retryable: true,
    });
  return body.data;
};

const withThrottleRetry = async <T>(task: () => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      if (
        !(error instanceof ShopifyApiError) ||
        error.status !== 429 ||
        attempt >= 2
      )
        throw error;
      await sleep(1000 * (attempt + 1));
    }
  }
};

export const shopifyClient = {
  /** For validating credentials before a store row exists. */
  queryWithToken: (
    shop: string,
    token: string,
    query: string,
    variables?: unknown,
  ) => withThrottleRetry(() => send(shop, token, query, variables)),

  async query(
    storeId: number,
    query: string,
    variables?: unknown,
  ): Promise<unknown> {
    const attempt = async (force: boolean) => {
      const { store, token } = await accessToken(storeId, force);
      return withThrottleRetry(() =>
        send(store.shopDomain, token, query, variables),
      );
    };
    try {
      return await attempt(false);
    } catch (error) {
      if (
        !(error instanceof ShopifyApiError) ||
        error.message !== REJECTED_TOKEN
      )
        throw error;
      const store = await prisma.store.findUnique({ where: { id: storeId } });
      if (!store) throw error;
      if (!canRenew(store)) throw await requireReauth(store, error.message);
      return attempt(true);
    }
  },
};

export const SHOP_QUERY = `
  query ShopInfo {
    shop { name email myshopifyDomain currencyCode ianaTimezone }
    currentAppInstallation { accessScopes { handle } }
  }`;

export interface ShopDetails {
  domain: string | null;
  name: string | null;
  email: string | null;
  currency: string | null;
  timezone: string | null;
  scopes: string;
}

export const readShop = (data: unknown): ShopDetails => {
  const shop = rec(rec(data).shop);
  const scopes = rec(rec(rec(data).currentAppInstallation)).accessScopes;
  return {
    domain: text(shop.myshopifyDomain),
    name: text(shop.name)?.slice(0, 255) ?? null,
    email: text(shop.email)?.slice(0, 255) ?? null,
    currency: text(shop.currencyCode)?.slice(0, 16) ?? null,
    timezone: text(shop.ianaTimezone)?.slice(0, 64) ?? null,
    scopes: (Array.isArray(scopes) ? scopes : [])
      .map((s) => text(rec(s).handle))
      .filter((s): s is string => Boolean(s))
      .join(",")
      .slice(0, 2000),
  };
};
