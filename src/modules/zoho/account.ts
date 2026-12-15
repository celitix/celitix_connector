// Saving and disconnecting Zoho accounts, the same for Zoho CRM and Zoho Desk.
import { Prisma, type Store } from "../../../generated/prisma/client";
import { encrypt, randomId } from "../../lib/crypto";
import { features } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { rec } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { addLog } from "../activity/activityLog";
import { RELEASED, revoke, type ZohoProduct, type ZohoTokens } from "./client";

const isUniqueViolation = (error: unknown) => rec(error).code === "P2002";

/** Refuses an account another panel account holds, before a one-time code is spent. */
export const assertAvailable = async (
  domain: string,
  userSrno: string,
  message: string,
) => {
  const taken = await prisma.store.findUnique({
    where: { shopDomain: domain },
  });
  if (taken && taken.userSrno !== userSrno && !RELEASED.includes(taken.status))
    throw new HttpError(409, message);
};

export interface SaveInput {
  userSrno: string;
  platform: ZohoProduct;
  domain: string;
  authType: "oauth" | "self_client";
  clientId: string;
  clientSecret: string;
  tokens: ZohoTokens;
  /** What the user typed, then the name Zoho gave, then the default. */
  name: string;
  fallbackName: string;
  conflict: string;
  /** Proves the access works; the account is not left connected otherwise. */
  check: (store: Store) => Promise<unknown>;
  sync: (store: Store) => Promise<Store>;
}

/** Saves an account whose tokens were just issued, then checks they work. */
export const saveAccount = async (input: SaveInput): Promise<Store> => {
  const { userSrno, platform, domain, tokens } = input;
  if (!tokens.refreshToken)
    throw new HttpError(400, "Zoho did not return a refresh token");
  const fields = {
    userSrno,
    platform,
    shopDomain: domain,
    authType: input.authType,
    clientId: input.clientId,
    clientSecretEnc: encrypt(input.clientSecret),
    refreshTokenEnc: encrypt(tokens.refreshToken),
    accessTokenEnc: encrypt(tokens.accessToken),
    tokenExpiresAt: tokens.expiresAt,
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
        existing.platform === platform
      ) {
        reconnected = true;
        return tx.store.update({
          where: { id: existing.id },
          data: {
            ...fields,
            name: input.name || existing.name || input.fallbackName,
            webhookSecretEnc:
              existing.webhookSecretEnc ?? encrypt(randomId().slice(0, 50)),
          },
        });
      }
      if (existing) {
        if (!RELEASED.includes(existing.status))
          throw new HttpError(409, input.conflict);
        // Released by its previous owner: its history goes with it.
        await tx.store.delete({ where: { id: existing.id } });
      }
      return tx.store.create({
        data: {
          ...fields,
          name: input.name || input.fallbackName,
          // Zoho CRM channel tokens are at most 50 characters.
          webhookSecretEnc: encrypt(randomId().slice(0, 50)),
          enabledEvents: [],
        },
      });
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, input.conflict);
    throw error;
  }

  try {
    await input.check(store);
  } catch (error) {
    // Without usable access nothing is left connected.
    if (reconnected)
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
    reconnected ? "Account reconnected" : "Account connected",
  );

  if (features.webhooksEnabled) {
    try {
      store = await input.sync(store);
    } catch (error) {
      logger.warn(
        { err: error, storeId: store.id },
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

/** Saves the confirmed events and pauses the messages of the rest. */
export const saveEvents = async (
  store: Store,
  previous: string[],
  confirmed: string[],
) => {
  const removed = previous.filter((n) => !confirmed.includes(n));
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

/**
 * First call disconnects and keeps the history; a second call removes the account.
 * `removeWebhooks` returns false when something may be left behind at Zoho.
 */
export const disconnectAccount = async (
  store: Store,
  removeWebhooks: () => Promise<boolean>,
) => {
  if (store.status === "disconnected") {
    await prisma.store.delete({ where: { id: store.id } });
    return { removed: true, webhooksRemoved: true, mappingsDisabled: true };
  }
  const webhooksRemoved =
    store.status === "active" ? await removeWebhooks() : true;
  await revoke(store);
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
        refreshTokenEnc: null,
        tokenExpiresAt: null,
        // Anything left behind at Zoho can no longer be verified.
        webhookSecretEnc: null,
        webhookStatus: Prisma.DbNull,
      },
    }),
  ]);
  await addLog(
    store,
    webhooksRemoved ? "info" : "warn",
    "auth",
    `Disconnected${webhooksRemoved ? "" : " (some webhooks may remain in Zoho)"}`,
  );
  return { removed: false, webhooksRemoved, mappingsDisabled: true };
};
