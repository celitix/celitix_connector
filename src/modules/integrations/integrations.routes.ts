// Integration screens API (under /api/v1/integrations). Every query is scoped to the
// signed-in account's userSrno.
import { Router } from "express";
import type { Prisma, Store } from "../../../generated/prisma/client";
import { decrypt } from "../../lib/crypto";
import { features } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { bodyOf, paging, pathId, queryId, queryText } from "../../lib/http";
import { ms, rec } from "../../lib/json";
import { prisma } from "../../lib/prisma";
import { userOf } from "../../middleware/panelAuth";
import { drainSoon } from "../events/worker";
import * as stores from "../shopify/store.service";
import { parseWebhookStatus } from "../shopify/webhookTopics";
import {
  enabledEvents,
  EVENTS,
  eventByKey,
  eventsForTopic,
  PLATFORMS,
} from "./catalog";
import { maskPayload, normalize } from "./payload";

/** Log status shown to users -> stored event status. */
const LOG_STATUSES: Record<string, string> = {
  received: "pending",
  processing: "processing",
  processed: "processed",
  failed: "failed",
  duplicate: "duplicate",
  skipped: "skipped",
};
const LOG_STATUS_NAMES = Object.fromEntries(
  Object.entries(LOG_STATUSES).map(([a, b]) => [b, a]),
);

const paged = <T>(items: T[], total: number, page: number, limit: number) => ({
  items,
  total,
  page,
  limit,
  next_cursor: page * limit < total ? page + 1 : null,
});

const webhookState = (store: Store) => {
  const status = parseWebhookStatus(store.webhookStatus);
  if (store.status !== "active" || !features.webhooksEnabled)
    return { status, health: "not_available" };
  if (!status) return { status, health: "failed" };
  if (!status.failed.length) return { status, health: "healthy" };
  const business = status.registered.some(
    (topic) => topic !== "app/uninstalled",
  );
  return { status, health: business ? "degraded" : "failed" };
};

const connectionStatus = (store: Store) => {
  if (store.status === "reauth_required") return "reauth_required";
  if (store.status !== "active") return "disconnected";
  const { health } = webhookState(store);
  if (health === "failed") return "failed";
  return health === "degraded" ? "degraded" : "connected";
};

const toConnection = (store: Store) => {
  const webhooks = webhookState(store);
  return {
    id: store.id,
    platform: store.platform,
    name: store.name ?? store.shopDomain,
    domain: store.shopDomain,
    status: connectionStatus(store),
    webhook_health: webhooks.health,
    last_event_at: ms(store.lastWebhookAt),
    last_sync_at: webhooks.status?.syncedAt ?? null,
    connected_at: ms(store.connectedAt ?? store.createdAt),
    enabled_events: enabledEvents(store),
    permissions: store.scopes ? store.scopes.split(",") : [],
    auth_type: store.authType,
    email: store.email,
    currency: store.currency,
    timezone: store.timezone,
  };
};

const eventsOf = (store: Store) => {
  const { status } = webhookState(store);
  const selected = new Set(enabledEvents(store));
  return {
    connection_id: store.id,
    webhooks_available: features.webhooksEnabled,
    events: EVENTS.map(({ event, label, group, topic, fields }) => {
      const failure = status?.failed.find((f) => f.topic === topic);
      let state = "not_selected";
      if (failure) state = "failed";
      else if (selected.has(event))
        state = status?.registered.includes(topic) ? "subscribed" : "pending";
      return {
        event,
        label,
        group,
        topic,
        fields,
        enabled: selected.has(event),
        status: state,
        reason: failure?.error ?? null,
      };
    }),
  };
};

export const integrationsRouter = Router();

// ---- catalog and connections ----
integrationsRouter.get("/", async (req, res) => {
  const connected = (await stores.listStores(userOf(req)))
    .map(toConnection)
    .filter((c) => c.status !== "disconnected");
  res.json({
    success: true,
    data: {
      integrations: PLATFORMS.map((p) => ({
        ...p,
        connected_count: connected.filter((c) => c.platform === p.platform)
          .length,
      })),
      oauth_available: features.shopifyOauthEnabled,
      webhooks_available: features.webhooksEnabled,
    },
  });
});

integrationsRouter.post("/connections", async (req, res) => {
  const body = bodyOf(req);
  if (body.platform !== "shopify")
    throw new HttpError(400, "Only Shopify is available right now");
  const { authorizeUrl } = await stores.startOauth(userOf(req), body.store_url);
  res.json({
    success: true,
    data: {
      status: "pending_authorization",
      platform: "shopify",
      domain: new URL(authorizeUrl).host,
      authorization_url: authorizeUrl,
    },
  });
});

integrationsRouter.get("/connections", async (req, res) => {
  const { page, limit, offset } = paging(req, 10);
  const search = (queryText(req, "search") ?? "")
    .trim()
    .toLowerCase()
    .slice(0, 100);
  const status = queryText(req, "status");
  const platform = queryText(req, "platform");
  const rows = (await stores.listStores(userOf(req)))
    .map(toConnection)
    .filter(
      (c) =>
        (!search || `${c.name} ${c.domain}`.toLowerCase().includes(search)) &&
        (!platform || c.platform === platform) &&
        (!status ||
          c.status === status ||
          (status === "connected" && c.status === "degraded")),
    );
  res.json({
    success: true,
    data: paged(rows.slice(offset, offset + limit), rows.length, page, limit),
  });
});

integrationsRouter.get("/connections/:id", async (req, res) => {
  res.json({
    success: true,
    data: toConnection(await stores.requireStore(req.params.id, userOf(req))),
  });
});

integrationsRouter.post("/connections/:id/sync", async (req, res) => {
  const userSrno = userOf(req);
  const store = await stores.requireStore(req.params.id, userSrno);
  if (store.status !== "active")
    throw new HttpError(409, "Reconnect the store first");
  await stores.verify(userSrno, String(store.id));
  if (features.webhooksEnabled)
    await stores.syncStoreWebhooks(userSrno, String(store.id));
  res.json({
    success: true,
    data: toConnection(await stores.requireStore(String(store.id), userSrno)),
  });
});

integrationsRouter.delete("/connections/:id", async (req, res) => {
  const userSrno = userOf(req);
  const store = await stores.requireStore(req.params.id, userSrno);
  const result = await stores.disconnect(userSrno, String(store.id));
  res.json({
    success: true,
    data: {
      id: store.id,
      status: "disconnected",
      removed: result.removed,
      webhooks_removed: result.webhooksRemoved,
    },
  });
});

// ---- event selection ----
integrationsRouter.get("/connections/:id/events", async (req, res) => {
  res.json({
    success: true,
    data: eventsOf(await stores.requireStore(req.params.id, userOf(req))),
  });
});

integrationsRouter.put("/connections/:id/events", async (req, res) => {
  const store = await stores.setEvents(
    userOf(req),
    req.params.id,
    bodyOf(req).enabled_events,
  );
  res.json({ success: true, data: eventsOf(store) });
});

// ---- event logs ----
type LogRow = Prisma.EventGetPayload<{
  include: {
    store: {
      select: { name: true; shopDomain: true; status: true; platform: true };
    };
    executions: {
      select: {
        ruleId: true;
        ruleName: true;
        status: true;
        detail: true;
        parameters: true;
        createdAt: true;
      };
    };
  };
}>;

const toLog = (row: LogRow) => {
  const definition = eventsForTopic(row.topic)[0];
  const x = row.executions;
  const triggers = [...new Set(x.map((e) => e.ruleName))].join(",") || null;
  const notes =
    x
      .filter((e) => e.status !== "success")
      .map((e) => `${e.ruleName} — ${e.detail ?? ""}`)
      .join("\n") || null;
  const sent = x.filter((e) => e.status === "success").length;
  const skipped = x.filter((e) => e.status === "skipped").length;
  // Events saved before "skipped" was used are still "processed".
  const quiet = row.status === "processed" && skipped > 0 && !sent;
  const reason =
    row.status === "failed"
      ? row.error
      : (notes ??
        row.error ??
        (row.status === "processed" && !triggers
          ? "No active message is set up for this event."
          : null));
  return {
    id: row.id,
    event_id: `EV-${row.id}`,
    event: definition?.event ?? null,
    event_label: definition?.label ?? row.topic,
    topic: row.topic,
    source: row.store.platform,
    connection_id: row.storeId,
    store_name: row.sourceName ?? row.store.name ?? row.store.shopDomain,
    domain: row.store.shopDomain,
    reference: row.reference ?? row.resourceId,
    status: quiet ? "skipped" : (LOG_STATUS_NAMES[row.status] ?? row.status),
    reason,
    error: row.error,
    attempts: row.attempts,
    retryable: row.status === "failed" && row.store.status === "active",
    triggers,
    received_at: ms(row.receivedAt),
    processed_at: ms(row.processedAt),
  };
};

const LOG_INCLUDE = {
  store: {
    select: { name: true, shopDomain: true, status: true, platform: true },
  },
  executions: {
    select: {
      ruleId: true,
      ruleName: true,
      status: true,
      detail: true,
      parameters: true,
      createdAt: true,
    },
    orderBy: { id: "asc" },
  },
} satisfies Prisma.EventInclude;

integrationsRouter.get("/logs", async (req, res) => {
  const userSrno = userOf(req);
  const { page, limit, offset } = paging(req, 10);
  const status = queryText(req, "status") ?? "";
  const platform = queryText(req, "platform");
  const eventKey = queryText(req, "event");
  const search = queryText(req, "search")?.trim().slice(0, 100) ?? "";
  const from = Number(queryText(req, "from")) || null;
  const to = Number(queryText(req, "to")) || null;
  const storeId = queryId(req, "connection_id");
  const evId = /^EV-(\d{1,10})$/i.exec(search)?.[1];

  const where: Prisma.EventWhereInput = {
    userSrno,
    ...(storeId ? { storeId } : {}),
    ...(platform ? { store: { platform } } : {}),
    ...(Object.hasOwn(LOG_STATUSES, status)
      ? { status: LOG_STATUSES[status] }
      : {}),
    ...(eventKey ? { topic: eventByKey(eventKey)?.topic ?? "__none__" } : {}),
    ...(from || to
      ? {
          receivedAt: {
            ...(from ? { gte: new Date(from) } : {}),
            ...(to ? { lt: new Date(to) } : {}),
          },
        }
      : {}),
    ...(search
      ? {
          OR: [
            { reference: { contains: search } },
            { resourceId: { contains: search } },
            ...(evId ? [{ id: Number(evId) }] : []),
          ],
        }
      : {}),
  };
  const [total, rows] = await prisma.$transaction([
    prisma.event.count({ where }),
    prisma.event.findMany({
      where,
      orderBy: { id: "desc" },
      skip: offset,
      take: limit,
      include: LOG_INCLUDE,
    }),
  ]);
  res.json({ success: true, data: paged(rows.map(toLog), total, page, limit) });
});

const requireEvent = async (userSrno: string, id: unknown) => {
  const event = await prisma.event.findFirst({
    where: { id: pathId(id, "Event"), userSrno },
    include: LOG_INCLUDE,
  });
  if (!event) throw new HttpError(404, "Event not found");
  return event;
};

integrationsRouter.get("/logs/:id", async (req, res) => {
  const event = await requireEvent(userOf(req), req.params.id);
  const payload = rec(JSON.parse(decrypt(event.payloadEnc) ?? "{}"));
  const definition = eventsForTopic(event.topic)[0];
  res.json({
    success: true,
    data: {
      ...toLog(event),
      payload: maskPayload(payload),
      normalized: definition
        ? maskPayload(
            normalize(definition.event, payload, {
              name: event.store.name,
              shopDomain: event.store.shopDomain,
            }),
          )
        : null,
      executions: event.executions.map((x) => {
        // "done" is the sender's own retry bookkeeping.
        const { done: _done, ...parameters } = rec(x.parameters);
        return {
          mapping_id: x.ruleId,
          trigger_id: 0,
          trigger_name: x.ruleName,
          status: x.status,
          detail: x.detail,
          parameters: x.parameters ? parameters : null,
          created_at: ms(x.createdAt),
        };
      }),
      automation_runs: [],
    },
  });
});

integrationsRouter.post("/logs/:id/retry", async (req, res) => {
  const userSrno = userOf(req);
  const event = await requireEvent(userSrno, req.params.id);
  if (event.status !== "failed")
    throw new HttpError(409, "Only failed events can be retried");
  if (event.store.status !== "active")
    throw new HttpError(409, "Reconnect the store before retrying");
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
  drainSoon();
  res.json({ success: true, data: { queued: true, job_id: `EV-${event.id}` } });
});
