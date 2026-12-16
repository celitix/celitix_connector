// Panel endpoints for Shopify stores, events and activity logs (under /api).
import { Router } from "express";
import { decrypt } from "../../lib/crypto";
import { env, features, shopifyScopes } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { bodyOf, paging, pathId, queryId, queryText } from "../../lib/http";
import { ms } from "../../lib/json";
import { prisma } from "../../lib/prisma";
import { userOf } from "../../middleware/panelAuth";
import { EVENTS } from "../integrations/catalog";
import { maskPayload } from "../integrations/payload";
import { OPERATORS } from "../messaging/conditions";
import * as freshworks from "../freshworks/service";
import * as salesforce from "../salesforce/service";
import * as slack from "../slack/service";
import * as google from "../google/service";
import * as lsq from "../leadsquared/service";
import * as woo from "../woocommerce/service";
import * as zohoCrm from "../zoho/crm.service";
import * as zohoDesk from "../zoho/desk.service";
import * as stores from "./store.service";

const EVENT_STATUSES = [
  "pending",
  "processing",
  "processed",
  "failed",
  "skipped",
  "duplicate",
];

export const storeRouter = Router();

storeRouter.get("/me", (req, res) => {
  res.json({ success: true, data: { userSrno: userOf(req) } });
});

storeRouter.get("/config", (_req, res) => {
  res.json({
    success: true,
    data: {
      oauthEnabled: features.shopifyOauthEnabled,
      zohoOauthEnabled: features.zohoOauthEnabled,
      salesforceOauthEnabled: features.salesforceOauthEnabled,
      googleOauthEnabled: features.googleOauthEnabled,
      slackOauthEnabled: features.slackOauthEnabled,
      slackEventsEnabled: features.slackEventsEnabled,
      wooAuthorizeEnabled: features.webhooksEnabled,
      webhooksEnabled: features.webhooksEnabled,
      scopes: shopifyScopes,
      apiVersion: env.SHOPIFY_API_VERSION,
      topics: EVENTS.map(({ topic, label }) => ({ topic, label })),
      actions: [],
      operators: OPERATORS,
    },
  });
});

// The Shopify screens only know Shopify stores; every platform is under /v1/integrations.
storeRouter.get("/stores", async (req, res) => {
  const rows = await stores.listStores(userOf(req));
  res.json({
    success: true,
    data: rows
      .filter((s) => s.platform === "shopify")
      .map(stores.toPublicStore),
  });
});

// ---- Google Sheets and Google Forms ----
storeRouter.post("/stores/google/oauth/start", async (req, res) => {
  res.json({
    success: true,
    data: await google.startOauth(userOf(req), bodyOf(req)),
  });
});

storeRouter.post("/stores/google/oauth/complete", async (req, res) => {
  res.json({
    success: true,
    data: stores.toPublicStore(
      await google.completeOauth(userOf(req), bodyOf(req).pendingId),
    ),
  });
});

storeRouter.get("/stores/:id/google", async (req, res) => {
  res.json({
    success: true,
    data: await google.details(userOf(req), req.params.id),
  });
});

storeRouter.get("/stores/:id/google/picker", async (req, res) => {
  res.json({
    success: true,
    data: await google.picker(userOf(req), req.params.id),
  });
});

storeRouter.post("/stores/:id/google/inspect", async (req, res) => {
  res.json({
    success: true,
    data: await google.inspect(userOf(req), req.params.id, bodyOf(req)),
  });
});

storeRouter.put("/stores/:id/google/source", async (req, res) => {
  res.json({
    success: true,
    data: stores.toPublicStore(
      await google.setSource(userOf(req), req.params.id, bodyOf(req)),
    ),
  });
});

storeRouter.post("/stores/:id/google/tabs", async (req, res) => {
  res.json({
    success: true,
    data: stores.toPublicStore(
      await google.addTab(userOf(req), req.params.id, bodyOf(req)),
    ),
  });
});

storeRouter.post("/stores/:id/google/sync", async (req, res) => {
  res.json({
    success: true,
    data: stores.toPublicStore(
      await google.syncNow(userOf(req), req.params.id),
    ),
  });
});

// ---- Zoho CRM and Zoho Desk ----
const ZOHO = { zoho: zohoCrm, zohodesk: zohoDesk } as const;
for (const [platform, service] of Object.entries(ZOHO)) {
  storeRouter.post(`/stores/${platform}/connect`, async (req, res) => {
    res.json({
      success: true,
      data: stores.toPublicStore(
        await service.connect(userOf(req), bodyOf(req)),
      ),
    });
  });

  storeRouter.post(`/stores/${platform}/oauth/start`, async (req, res) => {
    res.json({
      success: true,
      data: await service.startOauth(userOf(req), bodyOf(req)),
    });
  });

  storeRouter.post(`/stores/${platform}/oauth/complete`, async (req, res) => {
    res.json({
      success: true,
      data: stores.toPublicStore(
        await service.completeOauth(userOf(req), bodyOf(req).pendingId),
      ),
    });
  });
}

// ---- Salesforce ----
storeRouter.post("/stores/salesforce/oauth/start", async (req, res) => {
  res.json({
    success: true,
    data: await salesforce.startOauth(userOf(req), bodyOf(req)),
  });
});

storeRouter.post("/stores/salesforce/oauth/complete", async (req, res) => {
  res.json({
    success: true,
    data: stores.toPublicStore(
      await salesforce.completeOauth(userOf(req), bodyOf(req).pendingId),
    ),
  });
});

// ---- Slack ----
storeRouter.post("/stores/slack/oauth/start", async (req, res) => {
  res.json({ success: true, data: await slack.startOauth(userOf(req)) });
});

storeRouter.post("/stores/slack/oauth/complete", async (req, res) => {
  res.json({
    success: true,
    data: stores.toPublicStore(
      await slack.completeOauth(userOf(req), bodyOf(req).pendingId),
    ),
  });
});

storeRouter.get("/stores/:id/slack", async (req, res) => {
  res.json({
    success: true,
    data: await slack.details(userOf(req), req.params.id),
  });
});

storeRouter.get("/stores/:id/slack/channels", async (req, res) => {
  res.json({
    success: true,
    data: await slack.channels(userOf(req), req.params.id),
  });
});

storeRouter.get("/stores/:id/slack/users", async (req, res) => {
  res.json({
    success: true,
    data: await slack.users(userOf(req), req.params.id),
  });
});

storeRouter.put("/stores/:id/slack/watch", async (req, res) => {
  res.json({
    success: true,
    data: await slack.setWatch(
      userOf(req),
      req.params.id,
      bodyOf(req).channels,
    ),
  });
});

// ---- Freshdesk and Freshsales ----
for (const platform of ["freshdesk", "freshsales"] as const) {
  storeRouter.post(`/stores/${platform}/connect`, async (req, res) => {
    res.json({
      success: true,
      data: stores.toPublicStore(
        await freshworks.connect(platform, userOf(req), bodyOf(req)),
      ),
    });
  });
}

// The webhook secret is shown here, so only to the account that owns the connection.
storeRouter.get("/stores/:id/webhook-setup", async (req, res) => {
  res.json({
    success: true,
    data: await stores.webhookSetup(userOf(req), req.params.id),
  });
});

storeRouter.post("/stores/:id/webhook-setup/auto", async (req, res) => {
  res.json({
    success: true,
    data: await stores.webhookAutoSetup(userOf(req), req.params.id),
  });
});

// ---- LeadSquared ----
storeRouter.post("/stores/leadsquared/connect", async (req, res) => {
  res.json({
    success: true,
    data: stores.toPublicStore(await lsq.connect(userOf(req), bodyOf(req))),
  });
});

// ---- WooCommerce ----
storeRouter.post("/stores/woocommerce/connect", async (req, res) => {
  res.json({
    success: true,
    data: stores.toPublicStore(await woo.connect(userOf(req), bodyOf(req))),
  });
});

storeRouter.post("/stores/woocommerce/authorize/start", async (req, res) => {
  res.json({
    success: true,
    data: await woo.startAuthorize(userOf(req), bodyOf(req)),
  });
});

storeRouter.post("/stores/woocommerce/authorize/complete", async (req, res) => {
  res.json({
    success: true,
    data: stores.toPublicStore(
      await woo.completeAuthorize(userOf(req), bodyOf(req).pendingId),
    ),
  });
});

storeRouter.post("/stores/connect", async (req, res) => {
  res.json({
    success: true,
    data: await stores.connectWithCredentials(userOf(req), bodyOf(req)),
  });
});

storeRouter.post("/stores/oauth/start", async (req, res) => {
  res.json({
    success: true,
    data: await stores.startOauth(userOf(req), bodyOf(req).shop),
  });
});

storeRouter.post("/stores/oauth/complete", async (req, res) => {
  res.json({
    success: true,
    data: await stores.completeOauth(userOf(req), bodyOf(req).pendingId),
  });
});

storeRouter.post("/stores/:id/verify", async (req, res) => {
  res.json({
    success: true,
    data: await stores.verify(userOf(req), req.params.id),
  });
});

storeRouter.post("/stores/:id/webhooks/sync", async (req, res) => {
  res.json({
    success: true,
    data: await stores.syncStoreWebhooks(userOf(req), req.params.id),
  });
});

storeRouter.delete("/stores/:id", async (req, res) => {
  res.json({
    success: true,
    data: await stores.disconnect(userOf(req), req.params.id),
  });
});

// ---- events and logs ----
storeRouter.get("/events", async (req, res) => {
  const userSrno = userOf(req);
  const { page, limit, offset } = paging(req, 20);
  const status = queryText(req, "status");
  const storeId = queryId(req, "storeId");
  const where = {
    userSrno,
    ...(storeId ? { storeId } : {}),
    ...(status && EVENT_STATUSES.includes(status) ? { status } : {}),
  };
  const [total, rows] = await prisma.$transaction([
    prisma.event.count({ where }),
    prisma.event.findMany({
      where,
      orderBy: { id: "desc" },
      skip: offset,
      take: limit,
      include: { store: { select: { shopDomain: true } } },
    }),
  ]);
  res.json({
    success: true,
    data: {
      total,
      page,
      limit,
      items: rows.map((e) => ({
        id: e.id,
        store_id: e.storeId,
        shop_domain: e.store.shopDomain,
        topic: e.topic,
        resource_id: e.resourceId,
        status: e.status,
        attempts: e.attempts,
        error: e.error,
        received_at: ms(e.receivedAt),
        processed_at: ms(e.processedAt),
      })),
    },
  });
});

const requireEvent = async (id: unknown, userSrno: number) => {
  const event = await prisma.event.findFirst({
    where: { id: pathId(id, "Event"), userSrno },
    include: { store: { select: { shopDomain: true } } },
  });
  if (!event) throw new HttpError(404, "Event not found");
  return event;
};

storeRouter.get("/events/:id", async (req, res) => {
  const event = await requireEvent(req.params.id, userOf(req));
  res.json({
    success: true,
    data: {
      id: event.id,
      shopDomain: event.store.shopDomain,
      topic: event.topic,
      status: event.status,
      attempts: event.attempts,
      error: event.error,
      receivedAt: ms(event.receivedAt),
      payload: maskPayload(JSON.parse(decrypt(event.payloadEnc) ?? "{}")),
      runs: [],
    },
  });
});

storeRouter.post("/events/:id/retry", async (req, res) => {
  const userSrno = userOf(req);
  const event = await requireEvent(req.params.id, userSrno);
  const { count } = await prisma.event.updateMany({
    where: { id: event.id, userSrno, status: "failed" },
    data: {
      status: "pending",
      attempts: 0,
      error: null,
      nextAttemptAt: new Date(),
    },
  });
  if (count !== 1)
    throw new HttpError(409, "Only failed events can be retried");
  res.json({ success: true, data: { queued: true } });
});

storeRouter.get("/logs", async (req, res) => {
  const userSrno = userOf(req);
  const { page, limit, offset } = paging(req, 20);
  const storeId = queryId(req, "storeId");
  const where = { userSrno, ...(storeId ? { storeId } : {}) };
  const [total, rows] = await prisma.$transaction([
    prisma.activityLog.count({ where }),
    prisma.activityLog.findMany({
      where,
      orderBy: { id: "desc" },
      skip: offset,
      take: limit,
    }),
  ]);
  res.json({
    success: true,
    data: {
      total,
      page,
      limit,
      items: rows.map((l) => ({
        id: l.id,
        store_id: l.storeId,
        shop_domain: l.shopDomain,
        level: l.level,
        type: l.type,
        message: l.message,
        created_at: ms(l.createdAt),
      })),
    },
  });
});
