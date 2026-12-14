// Deliveries from LeadSquared, authenticated by the secret header set on each webhook.
import express, { Router } from "express";
import { decrypt, encrypt, safeEqual, sha256 } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import { text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { drainSoon } from "../events/worker";
import { LSQ_TOPICS, readLead } from "./events";
import { SECRET_HEADER } from "./service";

const OK = { Status: "Success", StatusReason: "" };
/** Leads stored from one delivery at most. */
const MAX_LEADS = 100;

export const lsqWebhookRouter = Router();

// LeadSquared checks the address with HEAD before using it.
lsqWebhookRouter.head("/webhooks/leadsquared/:storeId", (_req, res) => {
  res.status(200).end();
});

lsqWebhookRouter.post(
  "/webhooks/leadsquared/:storeId",
  express.raw({ type: () => true, limit: "2mb" }),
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
    const valid =
      LSQ_TOPICS.includes(topic) &&
      store?.platform === "leadsquared" &&
      store.status === "active" &&
      Boolean(secret && given) &&
      // Hashes are compared in constant time, so timing says nothing about the secret.
      safeEqual(sha256(given), sha256(secret ?? ""));
    if (!store || !valid) {
      logger.warn(
        { storeId: id || null, topic },
        "Rejected LeadSquared webhook",
      );
      throw new HttpError(401, "Invalid webhook secret");
    }

    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new HttpError(400, "Invalid JSON");
    }
    // A delivery may carry one lead or a list of them.
    const leads = (Array.isArray(body) ? body : [body])
      .slice(0, MAX_LEADS)
      .map(readLead);
    let created = 0;
    for (const lead of leads) {
      const leadId = text(lead.ProspectID)?.slice(0, 64) ?? null;
      // The same delivery again is stored once (unique store_id + webhook_id).
      const row = await prisma.event
        .create({
          data: {
            userSrno: store.userSrno,
            storeId: store.id,
            webhookId: sha256(`${topic}:${raw.toString("utf8")}:${leadId}`),
            topic,
            resourceId: leadId,
            customerId: leadId,
            payloadEnc: encrypt(JSON.stringify(lead)) ?? "",
            reference:
              (text(lead.ProspectAutoId) ?? leadId)?.slice(0, 100) ?? null,
            nextAttemptAt: new Date(),
          },
          select: { id: true },
        })
        .catch((error: unknown) => {
          if ((error as { code?: unknown }).code === "P2002") return null;
          throw error;
        });
      if (row) created += 1;
    }
    if (created) {
      await prisma.store.update({
        where: { id: store.id },
        data: { lastWebhookAt: new Date() },
      });
      logger.info(
        {
          userSrno: store.userSrno,
          connector: "leadsquared",
          connectionId: store.id,
          event: topic,
          leads: created,
        },
        `leadsquared_${store.userSrno} webhook received: ${topic}`,
      );
      drainSoon();
    }
    res.json(OK);
  },
);
