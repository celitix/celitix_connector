// Endpoints called by Shopify. Authenticated by HMAC signatures, not panel tokens.
import express, { Router } from "express";
import { encrypt, sha256 } from "../../lib/crypto";
import { decrypt } from "../../lib/crypto";
import { env, features } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { drainSoon } from "../events/worker";
import { referenceOf } from "../integrations/payload";
import { verifyCallbackHmac, verifyWebhookHmac } from "./oauth";
import { isShopDomain } from "./shopDomain";
import { parkOauthCode } from "./store.service";
import { COMPLIANCE_TOPICS } from "./webhookTopics";

const WEBHOOK_LIMIT = "2mb";

export const shopifyPublicRouter = Router();

const statusPage = (params: Record<string, string>) =>
  `${env.PANEL_URL}/integrations/connection-status?${new URLSearchParams(params).toString()}`;

shopifyPublicRouter.get("/oauth/callback", async (req, res) => {
  // The signature covers the raw query string exactly as Shopify sent it.
  const query = new URL(req.originalUrl, "http://localhost").searchParams;
  const shop = query.get("shop");
  if (
    !features.shopifyOauthEnabled ||
    !isShopDomain(shop) ||
    !verifyCallbackHmac(query, env.SHOPIFY_API_SECRET)
  ) {
    logger.warn(
      { shop: isShopDomain(shop) ? shop : "invalid" },
      "Rejected OAuth callback",
    );
    res.redirect(302, statusPage({ shopify_error: "invalid_request" }));
    return;
  }
  const pendingId = await parkOauthCode({
    state: query.get("state") ?? "",
    shop,
    code: query.get("code") ?? "",
  });
  res.set("Cache-Control", "no-store");
  res.redirect(
    302,
    statusPage(
      pendingId ? { shopify_pending: pendingId } : { shopify_error: "expired" },
    ),
  );
});

shopifyPublicRouter.post(
  "/webhooks/shopify",
  express.raw({ type: () => true, limit: WEBHOOK_LIMIT }),
  async (req, res) => {
    const raw: unknown = req.body;
    if (!Buffer.isBuffer(raw)) throw new HttpError(400, "Invalid webhook");
    const shop = req.get("x-shopify-shop-domain") ?? "";
    const topic = req.get("x-shopify-topic") ?? "";
    const signature = req.get("x-shopify-hmac-sha256") ?? "";
    if (!isShopDomain(shop) || !topic || topic.length > 100)
      throw new HttpError(401, "Invalid webhook");

    const store = await prisma.store.findUnique({
      where: { shopDomain: shop },
    });
    // Stores connected with their own app credentials sign with their own secret.
    const ownSecret =
      store && store.authType !== "oauth"
        ? decrypt(store.clientSecretEnc)
        : null;
    const valid =
      verifyWebhookHmac(raw, signature, ownSecret) ||
      verifyWebhookHmac(raw, signature, env.SHOPIFY_API_SECRET);
    if (!valid) {
      logger.warn({ shop, topic }, "Webhook signature mismatch");
      throw new HttpError(401, "Invalid webhook signature");
    }
    // Signed but unknown (e.g. already removed): acknowledge, store nothing.
    // No business events for a disconnected store; privacy requests still count.
    if (
      !store ||
      (store.status === "disconnected" && !COMPLIANCE_TOPICS.includes(topic))
    ) {
      res.json({ success: true, data: { received: true } });
      return;
    }

    let payload: Record<string, unknown>;
    try {
      payload = rec(JSON.parse(raw.toString("utf8")));
    } catch {
      throw new HttpError(400, "Invalid JSON");
    }
    const isCustomerTopic =
      topic.startsWith("customers/") &&
      !topic.endsWith("data_request") &&
      !topic.endsWith("redact");
    const customerId = isCustomerTopic ? payload.id : rec(payload.customer).id;
    const webhookId = (
      req.get("x-shopify-webhook-id") ??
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
          customerId: text(customerId)?.slice(0, 64) ?? null,
          payloadEnc: encrypt(JSON.stringify(payload)) ?? "",
          reference: referenceOf(topic, payload),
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
          connector: "shopify",
          connectionId: store.id,
          event: topic,
        },
        `shopify_${store.userSrno} webhook received: ${topic}`,
      );
      // Processed after responding: Shopify allows 5 seconds per delivery.
      drainSoon();
    }
    res.json({ success: true, data: { received: true } });
  },
);
