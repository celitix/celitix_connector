// Zoho's sign-in redirect and its webhooks. None of these has a panel session: the
// redirect only parks the code, Zoho CRM notifications echo the channel's secret token,
// and Zoho Desk deliveries carry the account's secret key in their address.
import express, { Router } from "express";
import type { Store } from "../../../generated/prisma/client";
import { decrypt, encrypt, safeEqual, sha256 } from "../../lib/crypto";
import { env } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { type Rec, rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { addLog } from "../activity/activityLog";
import { drainSoon } from "../events/worker";
import { parkOauthCode } from "./client";
import { channelId, fetchRecord, RECORD_ID } from "./crm.service";
import { orgOf } from "./desk.service";
import { CRM_EVENTS, DESK_TOPICS, readDeskPayload } from "./events";

export const zohoOauthRouter = Router();
export const zohoWebhookRouter = Router();

const OPERATIONS: Record<string, string> = {
  insert: "create",
  create: "create",
  update: "edit",
  edit: "edit",
};
/** Records read from one notification at most (Zoho sends up to 100 ids). */
const MAX_RECORDS = 25;
/** Desk events stored from one delivery at most. */
const MAX_DESK_EVENTS = 100;

const statusPage = (params: Record<string, string>) =>
  `${env.PANEL_URL}/integrations/connection-status?${new URLSearchParams(params).toString()}`;

// Zoho CRM and Zoho Desk share one Zoho client, so one redirect address.
zohoOauthRouter.get("/oauth/zoho/callback", async (req, res) => {
  const { state, code, error, location } = req.query;
  const { product, pendingId } = await parkOauthCode({
    state,
    code: error ? null : code,
    location,
  });
  res.redirect(
    302,
    statusPage(
      pendingId
        ? { [`${product}_pending`]: pendingId }
        : { [`${product}_error`]: error ? "denied" : "expired" },
    ),
  );
});

const storeFor = async (raw: string, platform: string) => {
  const id = /^\d{1,10}$/.test(raw) ? Number(raw) : 0;
  const store = id ? await prisma.store.findUnique({ where: { id } }) : null;
  return store?.platform === platform && store.status === "active"
    ? store
    : null;
};

/** Hashes are compared in constant time, so timing says nothing about the secret. */
const matches = (store: Store, given: string) => {
  const secret = decrypt(store.webhookSecretEnc);
  return (
    Boolean(secret && given) && safeEqual(sha256(given), sha256(secret ?? ""))
  );
};

/** Stores one event; the same delivery again is stored once (unique store_id + webhook_id). */
const storeEvent = async (
  store: Store,
  data: {
    webhookId: string;
    topic: string;
    resourceId: string | null;
    payload: Rec;
    reference: string | null;
  },
) => {
  const row = await prisma.event
    .create({
      data: {
        userSrno: store.userSrno,
        storeId: store.id,
        webhookId: data.webhookId,
        topic: data.topic,
        resourceId: data.resourceId,
        customerId: data.resourceId,
        payloadEnc: encrypt(JSON.stringify(data.payload)) ?? "",
        reference: data.reference,
        nextAttemptAt: new Date(),
      },
      select: { id: true },
    })
    .catch((error: unknown) => {
      if (rec(error).code === "P2002") return null;
      throw error;
    });
  return Boolean(row);
};

const received = async (store: Store, connector: string, count: number) => {
  if (!count) return;
  await prisma.store.update({
    where: { id: store.id },
    data: { lastWebhookAt: new Date() },
  });
  logger.info(
    {
      userSrno: store.userSrno,
      connector,
      connectionId: store.id,
      events: count,
    },
    `${connector}_${store.userSrno} webhook received`,
  );
  drainSoon();
};

const parseJson = (raw: unknown): unknown => {
  if (!Buffer.isBuffer(raw)) throw new HttpError(400, "Invalid webhook");
  try {
    return JSON.parse(raw.toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
};

// Zoho CRM notifications carry only record ids, so each record is then read from Zoho.
zohoWebhookRouter.post(
  "/webhooks/zoho/:storeId",
  express.raw({ type: () => true, limit: "512kb" }),
  async (req, res) => {
    const body = rec(parseJson(req.body));
    const store = await storeFor(req.params.storeId, "zoho");
    const operation = OPERATIONS[text(body.operation) ?? ""];
    const module = text(body.module) ?? "";
    const definition = CRM_EVENTS.find(
      (e) => e.topic === `${module}.${operation ?? ""}`,
    );
    if (!store || !matches(store, text(body.token) ?? "")) {
      logger.warn(
        { storeId: req.params.storeId },
        "Rejected Zoho notification",
      );
      throw new HttpError(401, "Invalid token");
    }
    // Only our own channel for this event is accepted.
    if (!definition || text(body.channel_id) !== channelId(store, definition)) {
      res.json({ received: true });
      return;
    }
    const ids = (Array.isArray(body.ids) ? body.ids : [])
      .map((id) => text(id) ?? "")
      .filter((id) => RECORD_ID.test(id))
      .slice(0, MAX_RECORDS);

    let created = 0;
    for (const id of ids) {
      let record: Rec;
      try {
        record = await fetchRecord(store, module, id);
      } catch (error) {
        await addLog(
          store,
          "warn",
          "webhooks",
          `Could not read a record: ${(error as Error).message}`,
        );
        // Zoho retries a failed notification.
        throw new HttpError(502, "Could not read the record");
      }
      if (
        await storeEvent(store, {
          webhookId: sha256(
            `${definition.topic}:${id}:${text(body.server_time) ?? ""}`,
          ),
          topic: definition.topic,
          resourceId: id,
          payload: record,
          reference: id,
        })
      )
        created += 1;
    }
    await received(store, "zoho", created);
    res.json({ received: true });
  },
);

// Zoho Desk checks the address with GET before accepting a webhook.
zohoWebhookRouter.get("/webhooks/zohodesk/:storeId", (_req, res) => {
  res.json({ status: "ok" });
});

zohoWebhookRouter.post(
  "/webhooks/zohodesk/:storeId",
  express.raw({ type: () => true, limit: "2mb" }),
  async (req, res) => {
    const raw: unknown = req.body;
    if (!Buffer.isBuffer(raw)) throw new HttpError(400, "Invalid webhook");
    const store = await storeFor(req.params.storeId, "zohodesk");
    const key = typeof req.query.key === "string" ? req.query.key : "";
    if (!store || !matches(store, key)) {
      logger.warn(
        { storeId: req.params.storeId },
        "Rejected Zoho Desk webhook",
      );
      throw new HttpError(401, "Invalid webhook key");
    }
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8") || "[]");
    } catch {
      // The validation call carries no events.
      res.json({ received: true });
      return;
    }
    const org = orgOf(store);
    let created = 0;
    for (const entry of (Array.isArray(body) ? body : []).slice(
      0,
      MAX_DESK_EVENTS,
    )) {
      const item = rec(entry);
      const topic = text(item.eventType) ?? "";
      if (!DESK_TOPICS.includes(topic) || !item.payload) continue;
      // An event of another organization is not this account's.
      const from = text(item.orgId);
      if (from && from !== org) continue;
      const payload = readDeskPayload(item.payload);
      const id = text(payload.id)?.slice(0, 64) ?? null;
      if (
        await storeEvent(store, {
          webhookId: sha256(
            `${topic}:${id ?? ""}:${text(item.eventTime) ?? ""}`,
          ),
          topic,
          resourceId: id,
          payload,
          reference: (text(payload.ticketNumber) ?? id)?.slice(0, 100) ?? null,
        })
      )
        created += 1;
    }
    await received(store, "zohodesk", created);
    res.json({ received: true });
  },
);
