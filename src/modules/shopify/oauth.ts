// Shopify token endpoints and signature checks.
import { hmac, safeEqual } from "../../lib/crypto";
import { rec, text } from "../../lib/json";

export class ShopifyAuthError extends Error {
  readonly status: number | undefined;
  readonly permanent: boolean;

  constructor(
    message: string,
    {
      status,
      permanent = false,
    }: { status?: number; permanent?: boolean } = {},
  ) {
    super(message);
    this.name = "ShopifyAuthError";
    this.status = status;
    this.permanent = permanent;
  }
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  refreshExpiresAt: Date | null;
  scopes: string;
}

export const buildAuthorizeUrl = (p: {
  shop: string;
  apiKey: string;
  scopes: string[];
  redirectUri: string;
  state: string;
}): string => {
  const query = new URLSearchParams({
    client_id: p.apiKey,
    scope: p.scopes.join(","),
    redirect_uri: p.redirectUri,
    state: p.state,
  });
  return `https://${p.shop}/admin/oauth/authorize?${query.toString()}`;
};

/** OAuth redirect signature: hex HMAC of the sorted query string without `hmac`. */
export const verifyCallbackHmac = (
  params: URLSearchParams,
  secret: string,
): boolean => {
  const provided = params.get("hmac");
  if (!provided || !secret) return false;
  const message = [...params.entries()]
    .filter(([key]) => key !== "hmac")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  return safeEqual(hmac(secret, message, "hex"), provided);
};

/** Webhook signature: base64 HMAC of the raw request body. */
export const verifyWebhookHmac = (
  raw: Buffer,
  header: string,
  secret: string | null,
): boolean =>
  Boolean(header && secret) &&
  safeEqual(hmac(secret as string, raw, "base64"), header);

const requestToken = async (
  shop: string,
  params: Record<string, string>,
): Promise<TokenSet> => {
  let response: Response;
  try {
    response = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams(params).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ShopifyAuthError("Could not reach Shopify");
  }
  const body = rec(await response.json().catch(() => null));
  const accessToken = text(body.access_token);
  if (!response.ok || !accessToken) {
    const permanent =
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 429;
    throw new ShopifyAuthError(
      (
        text(body.error_description) ??
        text(body.error) ??
        `Shopify rejected the token request (${response.status})`
      ).slice(0, 200),
      { status: response.status, permanent },
    );
  }
  const now = Date.now();
  const expiresIn = Number(body.expires_in);
  const refreshIn = Number(body.refresh_token_expires_in);
  return {
    accessToken,
    refreshToken: text(body.refresh_token),
    expiresAt: expiresIn > 0 ? new Date(now + expiresIn * 1000) : null,
    refreshExpiresAt: refreshIn > 0 ? new Date(now + refreshIn * 1000) : null,
    scopes: text(body.scope) ?? "",
  };
};

export const tokenApi = {
  /** `expiring=1` asks for an expiring offline token (required for newer apps). */
  exchangeCode: (p: {
    shop: string;
    clientId: string;
    clientSecret: string;
    code: string;
  }) =>
    requestToken(p.shop, {
      client_id: p.clientId,
      client_secret: p.clientSecret,
      code: p.code,
      expiring: "1",
    }),
  refresh: (p: {
    shop: string;
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  }) =>
    requestToken(p.shop, {
      client_id: p.clientId,
      client_secret: p.clientSecret,
      grant_type: "refresh_token",
      refresh_token: p.refreshToken,
    }),
  clientCredentials: (p: {
    shop: string;
    clientId: string;
    clientSecret: string;
  }) =>
    requestToken(p.shop, {
      grant_type: "client_credentials",
      client_id: p.clientId,
      client_secret: p.clientSecret,
    }),
};
