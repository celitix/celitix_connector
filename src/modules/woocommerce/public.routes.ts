// Endpoints called by WooCommerce stores (no panel session). Webhooks are authenticated
// by the store's own webhook secret; the key callback by a single-use random state.
import express, { Router } from "express";
import { decrypt, encrypt, sha256 } from "../../lib/crypto";
import { env } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { drainSoon } from "../events/worker";
import { verifyWebhookHmac } from "../shopify/oauth";
import { WOO_TOPICS, wooReference } from "./events";
import * as woo from "./service";

const received = { success: true, data: { received: true } };

const statusPage = (params: Record<string, string>) =>
  `${env.PANEL_URL}/integrations/connection-status?${new URLSearchParams(params).toString()}`;

/** Webhooks: mounted before the per-address rate limit, as stores deliver in bursts. */
export const wooWebhookRouter = Router();

wooWebhookRouter.post(
  "/webhooks/woocommerce/:storeId",
  express.raw({ type: () => true, limit: "2mb" }),
  async (req, res) => {
    const raw: unknown = req.body;
    if (!Buffer.isBuffer(raw)) throw new HttpError(400, "Invalid webhook");
    const topic = req.get("x-wc-webhook-topic") ?? "";
    // On creation WooCommerce pings with "webhook_id=…" and no topic; nothing to store.
    if (!topic && /^webhook_id=\d+$/.test(raw.toString("utf8").trim())) {
      res.json(received);
      return;
    }
    const id = /^\d{1,10}$/.test(req.params.storeId)
      ? Number(req.params.storeId)
      : 0;
    const store = id ? await prisma.store.findUnique({ where: { id } }) : null;
    // Same scheme as Shopify: base64 HMAC-SHA256 of the raw body, here with the
    // store's own secret.
    const valid =
      WOO_TOPICS.includes(topic) &&
      store?.platform === "woocommerce" &&
      store.status === "active" &&
      verifyWebhookHmac(
        raw,
        req.get("x-wc-webhook-signature") ?? "",
        decrypt(store.webhookSecretEnc),
      );
    if (!store || !valid) {
      logger.warn(
        { storeId: id || null, topic },
        "Rejected WooCommerce webhook",
      );
      throw new HttpError(401, "Invalid webhook signature");
    }

    let payload: Record<string, unknown>;
    try {
      payload = rec(JSON.parse(raw.toString("utf8")));
    } catch {
      throw new HttpError(400, "Invalid JSON");
    }
    // Guest orders carry customer_id 0.
    const customer = text(
      topic.startsWith("customer.") ? payload.id : payload.customer_id,
    );
    const webhookId = (
      req.get("x-wc-webhook-delivery-id") ??
      sha256(`${topic}:${raw.toString("utf8")}`)
    ).slice(0, 255);

    // A redelivered webhook hits the unique (store_id, webhook_id) and is stored once.
    const created = await prisma.event
      .create({
        data: {
          userSrno: store.userSrno,
          storeId: store.id,
          webhookId,
          topic,
          resourceId: text(payload.id)?.slice(0, 64) ?? null,
          customerId:
            customer && customer !== "0" ? customer.slice(0, 64) : null,
          payloadEnc: encrypt(JSON.stringify(payload)) ?? "",
          reference: wooReference(topic, payload),
          nextAttemptAt: new Date(),
        },
        select: { id: true },
      })
      .catch((error: unknown) => {
        if (rec(error).code === "P2002") return null;
        throw error;
      });

    if (created) {
      await prisma.store.update({
        where: { id: store.id },
        data: { lastWebhookAt: new Date() },
      });
      logger.info(
        {
          userSrno: store.userSrno,
          connector: "woocommerce",
          connectionId: store.id,
          event: topic,
        },
        `woocommerce_${store.userSrno} webhook received: ${topic}`,
      );
      drainSoon();
    }
    res.json(received);
  },
);

/** The key handover after "Connect with WooCommerce". Rate limited like the panel API. */
export const wooOauthRouter = Router();

// WooCommerce posts the keys it made after the store admin approved Celitix.
wooOauthRouter.post(
  "/oauth/woocommerce/callback",
  express.raw({ type: () => true, limit: "16kb" }),
  async (req, res) => {
    const raw: unknown = req.body;
    let body: Record<string, unknown>;
    try {
      body = rec(
        JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : "null"),
      );
    } catch {
      throw new HttpError(400, "Invalid request");
    }
    await woo.receiveKeys(body);
    res.json(received);
  },
);

// Then WooCommerce sends the browser here with ?success=1|0&user_id=...
wooOauthRouter.get("/oauth/woocommerce/return", async (req, res) => {
  const { pendingId, error } = await woo.returned({
    success: req.query.success,
    userId: req.query.user_id,
  });
  res.set("Cache-Control", "no-store");
  res.redirect(
    302,
    statusPage(
      pendingId
        ? { woocommerce_pending: pendingId }
        : { woocommerce_error: error ?? "expired" },
    ),
  );
});
