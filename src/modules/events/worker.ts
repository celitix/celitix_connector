// Processes queued events with exponential backoff on failure. Safe to run in several
// processes: an event is claimed atomically before it is worked on.
import type { Event, Store } from "../../../generated/prisma/client";
import { decrypt } from "../../lib/crypto";
import { env } from "../../lib/env";
import { type Rec, rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { addLog } from "../activity/activityLog";
import { runMessages } from "../messaging/messenger";
import { prepare as prepareSlack } from "../slack/service";
import { COMPLIANCE_TOPICS, UNINSTALL_TOPIC } from "../shopify/webhookTopics";
import { Prisma } from "../../../generated/prisma/client";

const MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 30_000;
/** A worker that holds an event longer than this is assumed dead. */
const STALE_LOCK_MS = 10 * 60_000;

const finish = (id: number, status: string, error: string | null = null) =>
  prisma.event.update({
    where: { id },
    data: {
      status,
      error: error?.slice(0, 500) ?? null,
      processedAt: new Date(),
      lockedAt: null,
    },
  });

const handleSystemEvent = async (event: Event, payload: Rec, store: Store) => {
  if (event.topic === UNINSTALL_TOPIC) {
    await prisma.$transaction([
      prisma.store.update({
        where: { id: store.id },
        data: {
          status: "uninstalled",
          accessTokenEnc: null,
          refreshTokenEnc: null,
          tokenExpiresAt: null,
          refreshExpiresAt: null,
          webhookStatus: Prisma.DbNull,
        },
      }),
      prisma.messageRule.updateMany({
        where: { storeId: store.id },
        data: { enabled: false },
      }),
    ]);
    await addLog(
      store,
      "warn",
      "auth",
      "The app was uninstalled from Shopify. Credentials were removed.",
    );
  } else if (event.topic === "customers/data_request") {
    await addLog(
      store,
      "warn",
      "privacy",
      `Action required: customer data request ${text(rec(payload.data_request).id) ?? ""} for customer ${text(rec(payload.customer).id) ?? "unknown"}. Respond within 30 days.`,
    );
  } else if (event.topic === "customers/redact") {
    const customerId = text(rec(payload.customer).id);
    const orders = (
      Array.isArray(payload.orders_to_redact) ? payload.orders_to_redact : []
    )
      .map(text)
      .filter((o): o is string => Boolean(o));
    await prisma.event.deleteMany({
      where: {
        storeId: store.id,
        id: { not: event.id },
        OR: [
          ...(customerId ? [{ customerId }] : []),
          ...(orders.length
            ? [{ resourceId: { in: orders } }, { reference: { in: orders } }]
            : []),
        ],
      },
    });
    await addLog(
      store,
      "info",
      "privacy",
      "Stored data for a customer was deleted at Shopify's request.",
    );
  } else if (event.topic === "shop/redact") {
    // Everything of the store goes, this event included (cascade).
    await prisma.$transaction([
      prisma.activityLog.deleteMany({
        where: { shopDomain: store.shopDomain, userSrno: store.userSrno },
      }),
      prisma.store.delete({ where: { id: store.id } }),
    ]);
    return false;
  }
  return true;
};

const processEvent = async (event: Event) => {
  const store = await prisma.store.findFirst({
    where: { id: event.storeId, userSrno: event.userSrno },
  });
  if (!store) return;
  let payload = rec(JSON.parse(decrypt(event.payloadEnc) ?? "{}"));

  if (
    event.topic === UNINSTALL_TOPIC ||
    COMPLIANCE_TOPICS.includes(event.topic)
  ) {
    if (await handleSystemEvent(event, payload, store))
      await finish(event.id, "processed");
    return;
  }
  if (store.status === "reauth_required") {
    // Failed, so it can be retried after reconnecting.
    await finish(event.id, "failed", "Store needs to be reconnected");
    return;
  }
  if (store.status !== "active") {
    await finish(event.id, "skipped", `Store is ${store.status}`);
    return;
  }

  // Slack stores ids only; the names are looked up just before messaging.
  if (store.platform === "slack") payload = await prepareSlack(store, payload);

  const { failures, total, duplicates, skipped } = await runMessages(
    event,
    payload,
    store,
  );
  if (!failures.length) {
    // Nothing was sent: say why, instead of just "processed".
    const quiet = total > 0 && duplicates + skipped === total;
    await finish(
      event.id,
      !quiet ? "processed" : skipped ? "skipped" : "duplicate",
    );
    return;
  }
  const message = failures
    .map((f) => f.message)
    .join("; ")
    .slice(0, 500);
  if (failures.some((f) => f.retryable) && event.attempts < MAX_ATTEMPTS) {
    await prisma.event.update({
      where: { id: event.id },
      data: {
        status: "pending",
        error: message,
        lockedAt: null,
        nextAttemptAt: new Date(
          Date.now() + BASE_DELAY_MS * 2 ** (event.attempts - 1),
        ),
      },
    });
  } else {
    await finish(event.id, "failed", message);
  }
};

/** Takes the next due event, or null. Only one worker can win a given event. */
const claimNext = async (): Promise<Event | null> => {
  for (let tries = 0; tries < 5; tries += 1) {
    const candidate = await prisma.event.findFirst({
      where: { status: "pending", nextAttemptAt: { lte: new Date() } },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    if (!candidate) return null;
    const { count } = await prisma.event.updateMany({
      where: { id: candidate.id, status: "pending" },
      data: {
        status: "processing",
        attempts: { increment: 1 },
        lockedAt: new Date(),
      },
    });
    if (count === 1)
      return prisma.event.findUnique({ where: { id: candidate.id } });
  }
  return null;
};

let active: Promise<void> | null = null;

/** Processes everything that is due. Concurrent calls share one run. */
export const drain = (): Promise<void> => {
  active ??= (async () => {
    for (let event = await claimNext(); event; event = await claimNext()) {
      try {
        await processEvent(event);
      } catch (err) {
        logger.error({ err, eventId: event.id }, "Event processing crashed");
        await finish(event.id, "failed", "Internal processing error").catch(
          () => undefined,
        );
      }
    }
  })().finally(() => {
    active = null;
  });
  return active;
};

/** Runs drain after the current request has been answered. */
export const drainSoon = () =>
  setImmediate(() => {
    drain().catch((err: unknown) => logger.error({ err }, "Worker failed"));
  });

const purge = async () => {
  const cutoff = new Date(Date.now() - env.EVENT_RETENTION_DAYS * 86_400_000);
  await prisma.event.deleteMany({
    where: {
      receivedAt: { lt: cutoff },
      status: { in: ["processed", "failed", "skipped", "duplicate"] },
    },
  });
  await prisma.activityLog.deleteMany({ where: { createdAt: { lt: cutoff } } });
  await prisma.oauthState.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });
};

const releaseStaleLocks = () =>
  prisma.event.updateMany({
    where: {
      status: "processing",
      lockedAt: { lt: new Date(Date.now() - STALE_LOCK_MS) },
    },
    data: { status: "pending", lockedAt: null },
  });

let timer: NodeJS.Timeout | undefined;
let purgeTimer: NodeJS.Timeout | undefined;

export const startWorker = (intervalMs = 2000) => {
  const onError = (err: unknown) =>
    logger.error({ err }, "Worker housekeeping failed");
  void releaseStaleLocks().catch(onError);
  void purge().catch(onError);
  timer = setInterval(() => {
    drain().catch((err: unknown) => logger.error({ err }, "Worker failed"));
  }, intervalMs);
  purgeTimer = setInterval(() => {
    void releaseStaleLocks().then(purge).catch(onError);
  }, 15 * 60_000);
};

export const stopWorker = async () => {
  clearInterval(timer);
  clearInterval(purgeTimer);
  await active;
};
