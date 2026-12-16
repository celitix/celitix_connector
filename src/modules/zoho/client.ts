// What Zoho CRM and Zoho Desk share: data centres, tokens and the "Sign in with Zoho"
// flow (one server-based client and one redirect address for both products).
// Keys are only ever sent to Zoho's own hosts (a fixed list), through the SSRF-safe client.
import type { Store } from "../../../generated/prisma/client";
import {
  decrypt,
  encrypt,
  randomId,
  safeEqual,
  sha256,
} from "../../lib/crypto";
import { env, features } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { type Rec, rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { type SafeResponse, safeRequest } from "../../lib/safeHttp";

export const ZOHO_REGIONS = {
  in: {
    accounts: "accounts.zoho.in",
    api: "www.zohoapis.in",
    desk: "desk.zoho.in",
  },
  com: {
    accounts: "accounts.zoho.com",
    api: "www.zohoapis.com",
    desk: "desk.zoho.com",
  },
  eu: {
    accounts: "accounts.zoho.eu",
    api: "www.zohoapis.eu",
    desk: "desk.zoho.eu",
  },
  au: {
    accounts: "accounts.zoho.com.au",
    api: "www.zohoapis.com.au",
    desk: "desk.zoho.com.au",
  },
  jp: {
    accounts: "accounts.zoho.jp",
    api: "www.zohoapis.jp",
    desk: "desk.zoho.jp",
  },
} as const;
export type RegionName = keyof typeof ZOHO_REGIONS;
export type Region = (typeof ZOHO_REGIONS)[RegionName];

/** The two products that share the Zoho sign-in. */
export type ZohoProduct = "zoho" | "zohodesk";
const PRODUCTS: string[] = ["zoho", "zohodesk"];

const STATE_TTL_MS = 10 * 60_000;
/** Statuses without credentials: another account may claim the account by proving access. */
export const RELEASED = ["disconnected"];

/** Swapped in tests; production always uses the SSRF-safe client. */
export const zohoHttp = { request: safeRequest };

export const redirectUri = () => `${env.PUBLIC_URL}/oauth/zoho/callback`;

const isRegionName = (name: unknown): name is RegionName =>
  typeof name === "string" && Object.hasOwn(ZOHO_REGIONS, name);

export const regionNamed = (name: unknown): Region => {
  if (!isRegionName(name))
    throw new HttpError(400, "Choose your Zoho data centre");
  return ZOHO_REGIONS[name];
};

/** The region a saved account lives in, from the host its domain starts with. */
export const regionOf = (store: Store): Region => {
  const host = store.shopDomain.split("/")[0];
  const region = Object.values(ZOHO_REGIONS).find(
    (r) => r.api === host || r.desk === host,
  );
  if (!region) throw new HttpError(409, "Reconnect the account first");
  return region;
};

/** Zoho says where the account really lives ("us" is our "com"); else the chosen one. */
export const regionFromLocation = (
  location: unknown,
  fallback: RegionName,
): RegionName => {
  const named = location === "us" ? "com" : location;
  return isRegionName(named) ? named : fallback;
};

/** The server client's secret for a data centre. */
export const secretFor = (name: RegionName): string =>
  ({
    in: env.ZOHO_CLIENT_SECRET_IN,
    com: env.ZOHO_CLIENT_SECRET_COM,
    eu: env.ZOHO_CLIENT_SECRET_EU,
    au: env.ZOHO_CLIENT_SECRET_AU,
    jp: env.ZOHO_CLIENT_SECRET_JP,
  })[name] || env.ZOHO_CLIENT_SECRET;

/** A Self Client value the user pasted (client id, secret or grant code). */
export const credential = (value: unknown, name: string): string => {
  const result = typeof value === "string" ? value.trim() : "";
  if (!/^[\x21-\x7e]{10,255}$/.test(result))
    throw new HttpError(400, `Enter a valid ${name}`);
  return result;
};

/** Errors are 400 (the user's keys) or 502; never 401, which is the panel's. */
export const send = async (
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; data: Rec }> => {
  let response: SafeResponse;
  try {
    response = await zohoHttp.request(url, options);
  } catch {
    throw new HttpError(
      502,
      "Could not reach Zoho: the request failed or timed out",
    );
  }
  let data: Rec = {};
  if (response.text) {
    try {
      data = rec(JSON.parse(response.text));
    } catch {
      throw new HttpError(502, `Zoho responded with ${response.status}`);
    }
  }
  return { status: response.status, data };
};

/** Zoho refused a code or refresh token; `code` is Zoho's own error name. */
export class ZohoTokenError extends HttpError {
  constructor(readonly code: string) {
    super(
      400,
      `Zoho rejected the details (${code.slice(0, 60)}). Check the region, client details and that the code is new.`,
    );
  }
}

export interface ZohoTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date;
}

export const tokenRequest = async (
  region: Region,
  params: Record<string, string>,
): Promise<ZohoTokens> => {
  const { data } = await send(`https://${region.accounts}/oauth/v2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const accessToken = text(data.access_token);
  if (!accessToken) throw new ZohoTokenError(text(data.error) ?? "no token");
  return {
    accessToken,
    refreshToken: text(data.refresh_token),
    expiresAt: new Date(Date.now() + (Number(data.expires_in) || 3600) * 1000),
  };
};

/** Zoho limits refreshes, so concurrent ones for an account are shared. */
const refreshing = new Map<number, Promise<string>>();

export const accessToken = async (store: Store): Promise<string> => {
  const fresh = await prisma.store.findFirst({
    where: { id: store.id, userSrno: store.userSrno },
  });
  if (!fresh || fresh.status !== "active")
    throw new HttpError(409, "Reconnect the account first");
  const current = decrypt(fresh.accessTokenEnc);
  if (
    current &&
    fresh.tokenExpiresAt &&
    fresh.tokenExpiresAt.getTime() > Date.now() + 60_000
  )
    return current;

  const running = refreshing.get(store.id);
  if (running) return running;
  const task = (async () => {
    const clientSecret = decrypt(fresh.clientSecretEnc);
    const refreshToken = decrypt(fresh.refreshTokenEnc);
    if (!fresh.clientId || !clientSecret || !refreshToken)
      throw new HttpError(409, "Reconnect the account first");
    try {
      const tokens = await tokenRequest(regionOf(fresh), {
        grant_type: "refresh_token",
        client_id: fresh.clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
      });
      await prisma.store.update({
        where: { id: fresh.id },
        data: {
          accessTokenEnc: encrypt(tokens.accessToken),
          tokenExpiresAt: tokens.expiresAt,
        },
      });
      return tokens.accessToken;
    } catch (error) {
      // A revoked or expired grant needs the user to connect again.
      if (error instanceof ZohoTokenError && error.code === "invalid_code") {
        await prisma.store.update({
          where: { id: fresh.id },
          data: { status: "reauth_required" },
        });
      }
      throw error;
    } finally {
      refreshing.delete(store.id);
    }
  })();
  refreshing.set(store.id, task);
  return task;
};

/** Best effort: ends the grant at Zoho when an account is disconnected. */
export const revoke = async (store: Store) => {
  const refreshToken = decrypt(store.refreshTokenEnc);
  if (!refreshToken) return;
  try {
    const query = new URLSearchParams({ token: refreshToken });
    await send(
      `https://${regionOf(store).accounts}/oauth/v2/token/revoke?${query.toString()}`,
      { method: "POST" },
    );
  } catch (err) {
    logger.warn({ err, storeId: store.id }, "Could not revoke the Zoho grant");
  }
};

// ---- "Sign in with Zoho" ----

export const requireOauth = () => {
  if (!features.zohoOauthEnabled) {
    throw new HttpError(
      409,
      "Sign in with Zoho is not configured on the server",
    );
  }
};

/**
 * Starts a sign-in for one product. `detail` is what the product needs back
 * (the chosen data centre, and for Zoho Desk the organization).
 */
export const startSignIn = async (
  userSrno: number,
  product: ZohoProduct,
  regionName: unknown,
  detail: string,
  scope: string,
) => {
  requireOauth();
  const region = regionNamed(regionName);
  const state = randomId();
  await prisma.oauthState.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });
  await prisma.oauthState.create({
    data: {
      stateHash: sha256(state),
      userSrno,
      platform: product,
      shopDomain: `${String(regionName)}:${detail}`,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    },
  });
  const query = new URLSearchParams({
    client_id: env.ZOHO_CLIENT_ID,
    response_type: "code",
    scope,
    redirect_uri: redirectUri(),
    access_type: "offline", // needed for a refresh token
    prompt: "consent",
    state,
  });
  return {
    authorizeUrl: `https://${region.accounts}/oauth/v2/auth?${query.toString()}`,
  };
};

/**
 * Called by Zoho's redirect (no panel session): the code is only parked here, encrypted,
 * until the account that started the flow completes it in the panel. Returns which
 * product the sign-in was for, so the browser lands on the right screen.
 */
export const parkOauthCode = async (p: {
  state: unknown;
  code: unknown;
  location: unknown;
}): Promise<{ product: ZohoProduct; pendingId: string | null }> => {
  const { state, code } = p;
  if (typeof state !== "string" || !state || state.length > 128)
    return { product: "zoho", pendingId: null };
  const stateHash = sha256(state);
  const row = await prisma.oauthState.findFirst({
    where: {
      stateHash,
      platform: { in: PRODUCTS },
      expiresAt: { gte: new Date() },
    },
  });
  if (!row) return { product: "zoho", pendingId: null };
  const product = row.platform as ZohoProduct;
  if (typeof code !== "string" || !code || code.length > 2048)
    return { product, pendingId: null };

  const [chosen = "", detail = ""] = row.shopDomain.split(":");
  const region = regionFromLocation(
    p.location,
    isRegionName(chosen) ? chosen : "com",
  );
  const pendingId = randomId();
  const { count } = await prisma.oauthState.updateMany({
    where: { stateHash, pendingId: null },
    data: {
      pendingId,
      codeEnc: encrypt(JSON.stringify({ code, region, detail })),
    },
  });
  if (count === 1) return { product, pendingId };
  // The same redirect can arrive twice (a tunnel or the browser loading it again): give
  // the same answer. A different code for a used state is still refused.
  const again = await prisma.oauthState.findFirst({ where: { stateHash } });
  const parked = rec(JSON.parse(decrypt(again?.codeEnc) ?? "null"));
  return {
    product,
    pendingId:
      again?.pendingId &&
      typeof parked.code === "string" &&
      safeEqual(parked.code, code)
        ? again.pendingId
        : null,
  };
};

/** Single use, and only for the account that started the flow. */
export const takeSignIn = async (
  userSrno: number,
  product: ZohoProduct,
  pendingId: unknown,
): Promise<{ code: string; regionName: RegionName; detail: string }> => {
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
        platform: product,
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
  if (
    !record ||
    typeof parked.code !== "string" ||
    !isRegionName(parked.region)
  )
    throw invalid();
  return {
    code: parked.code,
    regionName: parked.region,
    detail: text(parked.detail) ?? "",
  };
};
