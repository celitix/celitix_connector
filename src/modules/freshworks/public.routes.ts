// Deliveries from Freshdesk automation rules, authenticated by the secret header set on
// the rule's webhook action (one secret per account).
import express, { Router } from "express";
import { decrypt, encrypt, safeEqual, sha256 } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import { rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { drainSoon } from "../events/worker";
import { FRESHDESK_TOPICS, FRESHSALES_TOPICS, readPayload } from "./events";
import { SECRET_HEADER } from "./service";

/** Topics each Freshworks product sends. */
const TOPICS: Record<string, string[]> = {
  freshdesk: FRESHDESK_TOPICS,
  freshsales: FRESHSALES_TOPICS,
};

export const freshworksWebhookRouter = Router();

freshworksWebhookRouter.post(
  "/webhooks/freshworks/:storeId",
  express.raw({ type: () => true, limit: "256kb" }),
  async (req, res) => {
    const raw: unknown = req.body;
    if (!Buffer.isBuffer(raw)) throw new HttpError(400, "Invalid webhook");
    const topic = typeof req.query.topic === "string" ? req.query.topic : "";
    const id = /^\d{1,10}$/.test(req.params.storeId)
      ? Number(req.params.storeId)
      : 0;
    const store = id ? await prisma.store.findUnique({ where: { id } }) : null;
    const given = req.get(SECRET_HEADER) ?? "";
    const secret = store ? decrypt(store.webhookSecretEnc) : null;
    const topics = store ? TOPICS[store.platform] : undefined;
    const valid =
      Boolean(topics?.includes(topic)) &&
      store?.status === "active" &&
      Boolean(secret && given) &&
      // Hashes are compared in constant time, so timing says nothing about the secret.
      safeEqual(sha256(given), sha256(secret ?? ""));
    if (!store || !valid) {
      logger.warn(
        { storeId: id || null, topic },
        "Rejected Freshworks webhook",
      );
      throw new HttpError(401, "Invalid webhook secret");
    }

    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new HttpError(400, "Invalid JSON");
    }
    const payload = readPayload(body);
    const resourceId = text(payload.id)?.slice(0, 64) ?? null;
    // Freshdesk sends no delivery id: the same body within a minute is stored once.
    const minute = Math.floor(Date.now() / 60_000);
    const row = await prisma.event
      .create({
        data: {
          userSrno: store.userSrno,
          storeId: store.id,
          webhookId: sha256(`${topic}:${raw.toString("utf8")}:${minute}`),
          topic,
          resourceId,
          customerId: resourceId,
          payloadEnc: encrypt(JSON.stringify(payload)) ?? "",
          reference: resourceId?.slice(0, 100) ?? null,
          nextAttemptAt: new Date(),
        },
        select: { id: true },
      })
      .catch((error: unknown) => {
        if (rec(error).code === "P2002") return null;
        throw error;
      });
    if (row) {
      await prisma.store.update({
        where: { id: store.id },
        data: { lastWebhookAt: new Date() },
      });
      logger.info(
        {
          userSrno: store.userSrno,
          connector: store.platform,
          connectionId: store.id,
          event: topic,
        },
        `${store.platform}_${store.userSrno} webhook received: ${topic}`,
      );
      drainSoon();
    }
    res.json({ received: true });
  },
);
