// Zoho Desk: connecting by sign-in or with a Self Client, and one webhook per account that
// carries every subscription (Desk editions allow only a few webhooks).
import type { Store } from "../../../generated/prisma/client";
import { decrypt } from "../../lib/crypto";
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
import { DESK_EVENTS } from "./events";

const WEBHOOK_SCOPES = [
  "Desk.webhooks.READ",
  "Desk.webhooks.CREATE",
  "Desk.webhooks.UPDATE",
  "Desk.webhooks.DELETE",
];
/** Signing in also lists the user's Desk organizations, so nobody looks up the id. */
const SIGN_IN_SCOPES = [
  "Desk.basic.READ",
  "Desk.settings.READ",
  ...WEBHOOK_SCOPES,
].join(",");
export const ORG_ID = /^\d{3,20}$/;
const CONFLICT =
  "This Zoho Desk organization is already connected to another account";

class DeskError extends HttpError {
  constructor(
    readonly upstream: number,
    code: string,
  ) {
    super(502, `Zoho Desk error: ${code.slice(0, 100)}`);
  }
}

export const orgOf = (store: { shopDomain: string }) =>
  store.shopDomain.split("/")[1] ?? "";

const api = async (
  store: Store,
  path: string,
  { method = "GET", body }: { method?: string; body?: Rec } = {},
): Promise<Rec> => {
  const { status, data } = await send(
    `https://${regionOf(store).desk}/api/v1/${path}`,
    {
      method,
      headers: {
        Authorization: `Zoho-oauthtoken ${await accessToken(store)}`,
        orgId: orgOf(store),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
  );
  if (status < 200 || status >= 300)
    throw new DeskError(status, text(data.errorCode) ?? `status ${status}`);
  return data;
};

/** Our webhook was deleted in Zoho Desk itself. */
const gone = (error: unknown) =>
  (error instanceof DeskError && error.upstream === 404) ||
  /NOT_FOUND/i.test((error as Error).message);

/** Proves the access and the organization id work. */
const check = (store: Store) => api(store, "webhooks");

const webhookIdOf = (store: Store) => {
  const id = text(rec(store.webhookStatus).webhookId);
  return id && /^\d{1,30}$/.test(id) ? id : null;
};

const deleteWebhook = async (store: Store, id: string) => {
  try {
    await api(store, `webhooks/${id}`, { method: "DELETE" });
  } catch (error) {
    if (!gone(error)) throw error;
  }
};

/** One webhook carries every selected subscription. */
const sync = async (store: Store, events = enabledEvents(store)) => {
  if (!features.webhooksEnabled) {
    throw new HttpError(
      409,
      "Webhooks need PUBLIC_URL to be a public https:// address",
    );
  }
  const topics = [
    ...new Set(
      DESK_EVENTS.filter((e) => events.includes(e.event)).map((e) => e.topic),
    ),
  ];
  let webhookId = webhookIdOf(store);
  const failed: { topic: string; error: string }[] = [];
  let registered: string[] = [];
  try {
    if (!topics.length) {
      if (webhookId) await deleteWebhook(store, webhookId);
      webhookId = null;
    } else {
      const key = decrypt(store.webhookSecretEnc);
      if (!key) throw new HttpError(409, "Reconnect the account first");
      // Desk sends no signature, so the address carries the account's secret key.
      const query = new URLSearchParams({ key });
      const body = {
        name: "Celitix",
        url: `${env.PUBLIC_URL}/webhooks/zohodesk/${store.id}?${query.toString()}`,
        subscriptions: Object.fromEntries(topics.map((topic) => [topic, null])),
        isEnabled: true,
      };
      // Updates ours; one deleted in Zoho Desk is created again.
      const updated = webhookId
        ? await api(store, `webhooks/${webhookId}`, {
            method: "PATCH",
            body,
          }).catch((error: unknown) => {
            if (gone(error)) return null;
            throw error;
          })
        : null;
      if (!updated) {
        const created = await api(store, "webhooks", { method: "POST", body });
        webhookId = text(created.id);
        if (!webhookId || !/^\d{1,30}$/.test(webhookId))
          throw new HttpError(502, "Zoho Desk did not return a webhook id");
      }
      registered = topics;
    }
  } catch (error) {
    const message = (error as Error).message;
    failed.push(...topics.map((topic) => ({ topic, error: message })));
    await addLog(store, "warn", "webhooks", `Webhook sync failed: ${message}`);
  }
  return prisma.store.update({
    where: { id: store.id },
    data: {
      webhookStatus: { webhookId, registered, failed, syncedAt: Date.now() },
    },
  });
};

/** The Desk organizations this sign-in may use; the only call without an orgId header. */
const organizations = async (region: Region, token: string) => {
  const { status, data } = await send(
    `https://${region.desk}/api/v1/organizations`,
    { headers: { Authorization: `Zoho-oauthtoken ${token}` } },
  );
  if (status < 200 || status >= 300)
    throw new DeskError(status, text(data.errorCode) ?? `status ${status}`);
  return (Array.isArray(data.data) ? data.data : [])
    .map((o) => {
      const org = rec(o);
      return {
        id: text(org.id) ?? "",
        name: (text(org.companyName) ?? text(org.portalName) ?? "").slice(
          0,
          100,
        ),
      };
    })
    .filter((org) => ORG_ID.test(org.id));
};

/** Which organization to connect: the one asked for, or the only one there is. */
const chooseOrg = (orgs: { id: string; name: string }[], wanted: string) => {
  if (!orgs.length)
    throw new HttpError(400, "This Zoho account has no Zoho Desk organization");
  if (wanted) {
    const found = orgs.find((org) => org.id === wanted);
    if (!found)
      throw new HttpError(
        400,
        "This Zoho account cannot use that Organization ID",
      );
    return found;
  }
  const [only] = orgs;
  if (orgs.length === 1 && only) return only;
  const list = orgs
    .slice(0, 10)
    .map((org) => `${org.name || "Unnamed"} (${org.id})`)
    .join(", ");
  throw new HttpError(
    400,
    `This Zoho account has several Desk organizations: ${list}. Enter the Organization ID and sign in again.`,
  );
};

const orgInput = (value: unknown, required: boolean) => {
  const org = (text(value) ?? "").trim();
  if ((required || org) && !ORG_ID.test(org))
    throw new HttpError(400, "Enter the numeric Organization ID");
  return org;
};

/** Self Client: the user supplies their own client, a one-time code and the org id. */
export const connect = async (userSrno: number, body: Rec): Promise<Store> => {
  const region = regionNamed(body.region);
  const org = orgInput(body.orgId, true);
  const clientId = credential(body.clientId, "Client ID");
  const clientSecret = credential(body.clientSecret, "Client secret");
  const code = credential(body.code, "grant code");
  const domain = `${region.desk}/${org}`;
  await assertAvailable(domain, userSrno, CONFLICT);
  const tokens = await tokenRequest(region, {
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    code,
  });
  return saveAccount({
    userSrno,
    platform: "zohodesk",
    domain,
    authType: "self_client",
    clientId,
    clientSecret,
    tokens,
    name: (text(body.name) ?? "").trim().slice(0, 100),
    fallbackName: "Zoho Desk",
    conflict: CONFLICT,
    check,
    sync: (s) => sync(s),
  });
};

/**
 * Sign in with Zoho: the server's own client, so the user copies nothing. The
 * Organization ID is needed only when the account has several Desk organizations.
 */
export const startOauth = (userSrno: number, body: Rec) =>
  startSignIn(
    userSrno,
    "zohodesk",
    body.region,
    orgInput(body.orgId, false),
    SIGN_IN_SCOPES,
  );

export const completeOauth = async (userSrno: number, pendingId: unknown) => {
  const { code, regionName, detail } = await takeSignIn(
    userSrno,
    "zohodesk",
    pendingId,
  );
  const region = regionNamed(regionName);
  const clientSecret = secretFor(regionName);
  const tokens = await tokenRequest(region, {
    grant_type: "authorization_code",
    client_id: env.ZOHO_CLIENT_ID,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri(),
  });
  const org = chooseOrg(
    await organizations(region, tokens.accessToken),
    ORG_ID.test(detail) ? detail : "",
  );
  const domain = `${region.desk}/${org.id}`;
  await assertAvailable(domain, userSrno, CONFLICT);
  return saveAccount({
    userSrno,
    platform: "zohodesk",
    domain,
    authType: "oauth",
    clientId: env.ZOHO_CLIENT_ID,
    clientSecret,
    tokens,
    name: org.name,
    fallbackName: "Zoho Desk",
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

/** Saves only the events Zoho Desk accepted. */
export const setEvents = async (store: Store, requested: unknown) => {
  if (
    !Array.isArray(requested) ||
    requested.length > 50 ||
    requested.some((name) => !DESK_EVENTS.some((e) => e.event === name))
  ) {
    throw new HttpError(400, "Choose supported events only");
  }
  if (store.status !== "active")
    throw new HttpError(409, "Reconnect the account first");
  const chosen = [...new Set(requested as string[])];
  const synced = await sync(store, chosen);
  const registered = rec(synced.webhookStatus).registered;
  const topics = Array.isArray(registered) ? registered : [];
  const confirmed = chosen.filter((name) =>
    topics.includes(DESK_EVENTS.find((e) => e.event === name)?.topic),
  );
  return saveEvents(store, enabledEvents(store), confirmed);
};

export const disconnect = (store: Store) =>
  disconnectAccount(store, async () => {
    const id = webhookIdOf(store);
    if (!id) return true;
    try {
      await deleteWebhook(store, id);
      return true;
    } catch (error) {
      logger.warn(
        { err: error, storeId: store.id },
        "Could not remove the Zoho Desk webhook",
      );
      return false;
    }
  });

export const deskConnector = {
  verify,
  syncWebhooks,
  setEvents,
  disconnect,
};
