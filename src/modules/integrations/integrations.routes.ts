// Integration screens API (under /api/v1/integrations). Every query is scoped to the
// signed-in account's userSrno.
import { Router } from "express";
import { Prisma, type Store } from "../../../generated/prisma/client";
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
import { enabledEvents, familyOf, inPlatform, PLATFORMS } from "./catalog";
import { maskPayload } from "./payload";
import {
  eventOf,
  eventsForDelivery,
  platformOf,
  storeEvents,
  topicLabel,
} from "./platforms";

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
    events: storeEvents(store).map((definition) => {
      const { event, label, group, topic, topics, fields } = definition;
      const failure = status?.failed.find((f) => topics.includes(f.topic));
      let state = "not_selected";
      if (failure) state = "failed";
      else if (selected.has(event))
        state = topics.every((t) => status?.registered.includes(t))
          ? "subscribed"
          : "pending";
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
        connected_count: connected.filter((c) =>
          inPlatform(p.platform, c.platform),
        ).length,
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
        (!platform || inPlatform(platform, c.platform)) &&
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
// One row per message an event sent (or tried to), so every WhatsApp and SMS message
// has its own status. An event that sent nothing is one row of its own. A row's id is
// "<event id>-<execution id>" for a message, or "<event id>" for the event alone.
type LogEvent = Prisma.EventGetPayload<{
  include: {
    store: {
      select: { name: true; shopDomain: true; status: true; platform: true };
    };
    executions: {
      select: {
        id: true;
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
type LogExecution = LogEvent["executions"][number];

const LOG_INCLUDE = {
  store: {
    select: { name: true, shopDomain: true, status: true, platform: true },
  },
  executions: {
    select: {
      id: true,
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

/**
 * Stored status of a row. A failed message whose event is queued for an automatic retry
 * shows the event's state. Kept in step with ROW_STATUS_SQL below.
 */
const rowStatus = (event: { status: string }, x: { status: string } | null) => {
  if (!x) return event.status;
  if (x.status === "success") return "processed";
  if (x.status === "skipped" || x.status === "duplicate") return x.status;
  if (x.status === "failed" && ["pending", "processing"].includes(event.status))
    return event.status;
  // failed, or unknown delivery (never sent again)
  return "failed";
};

const ROW_STATUS_SQL = Prisma.sql`CASE
  WHEN x.id IS NULL THEN e.status
  WHEN x.status = 'success' THEN 'processed'
  WHEN x.status IN ('skipped', 'duplicate') THEN x.status
  WHEN x.status = 'failed' AND e.status IN ('pending', 'processing') THEN e.status
  ELSE 'failed'
END`;

const rowId = (eventId: number, executionId?: number | null) =>
  executionId ? `${eventId}-${executionId}` : String(eventId);

const toLog = (event: LogEvent, x: LogExecution | null) => {
  // A WooCommerce topic stands for several events, so it is named by the topic.
  const definition = topicLabel(event.store.platform, event.topic);
  const status = rowStatus(event, x);
  const reason = x
    ? x.status === "success"
      ? null
      : x.detail
    : (event.error ??
      (event.status === "processed"
        ? "No active message is set up for this event."
        : null));
  return {
    id: rowId(event.id, x?.id),
    event_id: `EV-${event.id}`,
    event: definition.event,
    event_label: definition.label,
    topic: event.topic,
    source: event.store.platform,
    connection_id: event.storeId,
    store_name: event.sourceName ?? event.store.name ?? event.store.shopDomain,
    domain: event.store.shopDomain,
    reference: event.reference ?? event.resourceId,
    status: LOG_STATUS_NAMES[status] ?? status,
    reason,
    error: x ? (x.status === "success" ? null : x.detail) : event.error,
    attempts: event.attempts,
    // Retrying re-runs the event's failed messages only; sent ones are not sent again.
    retryable:
      event.status === "failed" &&
      event.store.status === "active" &&
      (!x || x.status === "failed"),
    // The message of this row ("SMS: Healthone"), or null for an event without one.
    triggers: x?.ruleName ?? null,
    channel: x ? (x.ruleName.split(":")[0] ?? null) : null,
    message_status: x?.status ?? null,
    received_at: ms(event.receivedAt),
    processed_at: ms(x?.createdAt ?? event.processedAt),
  };
};

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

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

  // Every value is a bound parameter; user_srno scopes the event, its store and its
  // messages alike.
  const where: Prisma.Sql[] = [Prisma.sql`e.user_srno = ${userSrno}`];
  if (storeId) where.push(Prisma.sql`e.store_id = ${storeId}`);
  if (platform)
    where.push(Prisma.sql`s.platform IN (${Prisma.join(familyOf(platform))})`);
  if (eventKey)
    where.push(
      Prisma.sql`e.topic = ${eventOf(platform, eventKey)?.topic ?? "__none__"}`,
    );
  if (from) where.push(Prisma.sql`e.received_at >= ${new Date(from)}`);
  if (to) where.push(Prisma.sql`e.received_at < ${new Date(to)}`);
  if (search) {
    const like = `%${escapeLike(search)}%`;
    where.push(
      evId
        ? Prisma.sql`(e.reference LIKE ${like} OR e.resource_id LIKE ${like} OR e.id = ${Number(evId)})`
        : Prisma.sql`(e.reference LIKE ${like} OR e.resource_id LIKE ${like})`,
    );
  }
  const rows = Prisma.sql`
    SELECT e.id AS event_id, x.id AS execution_id, ${ROW_STATUS_SQL} AS row_status
    FROM events e
    JOIN stores s ON s.id = e.store_id AND s.user_srno = e.user_srno
    LEFT JOIN executions x ON x.event_id = e.id AND x.user_srno = e.user_srno
    WHERE ${Prisma.join(where, " AND ")}`;
  const byStatus = Object.hasOwn(LOG_STATUSES, status)
    ? Prisma.sql`WHERE t.row_status = ${LOG_STATUSES[status]}`
    : Prisma.empty;

  const [counted, keys] = await Promise.all([
    prisma.$queryRaw<{ total: bigint | number }[]>`
      SELECT COUNT(*) AS total FROM (${rows}) t ${byStatus}`,
    prisma.$queryRaw<
      { event_id: bigint | number; execution_id: bigint | number | null }[]
    >`
      SELECT t.event_id, t.execution_id FROM (${rows}) t ${byStatus}
      ORDER BY t.event_id DESC, t.execution_id ASC
      LIMIT ${limit} OFFSET ${offset}`,
  ]);
  const eventIds = [...new Set(keys.map((k) => Number(k.event_id)))];
  const events = eventIds.length
    ? await prisma.event.findMany({
        where: { id: { in: eventIds }, userSrno },
        include: LOG_INCLUDE,
      })
    : [];
  const byId = new Map(events.map((e) => [e.id, e]));
  const items = keys.flatMap((k) => {
    const event = byId.get(Number(k.event_id));
    if (!event) return [];
    const x =
      k.execution_id == null
        ? null
        : (event.executions.find((e) => e.id === Number(k.execution_id)) ??
          null);
    return [toLog(event, x)];
  });
  res.json({
    success: true,
    data: paged(items, Number(counted[0]?.total ?? 0), page, limit),
  });
});

/** "12" (the event) or "12-40" (one of its messages). */
const parseLogId = (id: unknown) => {
  const match = /^(\d{1,10})(?:-(\d{1,10}))?$/.exec(
    typeof id === "string" ? id : "",
  );
  if (!match) throw new HttpError(404, "Event not found");
  return {
    eventId: pathId(match[1], "Event"),
    executionId: match[2] ? Number(match[2]) : null,
  };
};

const requireLog = async (userSrno: string, id: unknown) => {
  const { eventId, executionId } = parseLogId(id);
  const event = await prisma.event.findFirst({
    where: { id: eventId, userSrno },
    include: LOG_INCLUDE,
  });
  if (!event) throw new HttpError(404, "Event not found");
  const execution = executionId
    ? (event.executions.find((x) => x.id === executionId) ?? null)
    : null;
  if (executionId && !execution) throw new HttpError(404, "Event not found");
  return { event, execution };
};

integrationsRouter.get("/logs/:id", async (req, res) => {
  const { event, execution } = await requireLog(userOf(req), req.params.id);
  const payload = rec(JSON.parse(decrypt(event.payloadEnc) ?? "{}"));
  const platform = event.store.platform;
  const definition = eventsForDelivery(platform, event.topic, payload)[0];
  res.json({
    success: true,
    data: {
      ...toLog(event, execution),
      payload: maskPayload(payload),
      normalized: definition
        ? maskPayload(
            platformOf(platform).normalize(definition.event, payload, {
              name: event.store.name,
              shopDomain: event.store.shopDomain,
            }),
          )
        : null,
      // A message row shows its own message; the event row shows them all.
      executions: (execution ? [execution] : event.executions).map((x) => {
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
  const { event, execution } = await requireLog(userSrno, req.params.id);
  if (event.status !== "failed" || (execution && execution.status !== "failed"))
    throw new HttpError(409, "Only failed messages can be retried");
  if (event.store.status !== "active")
    throw new HttpError(409, "Reconnect the store before retrying");
  // The whole event is queued again: messages already sent are skipped by the worker.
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
    throw new HttpError(409, "Only failed messages can be retried");
  drainSoon();
  res.json({ success: true, data: { queued: true, job_id: `EV-${event.id}` } });
});
