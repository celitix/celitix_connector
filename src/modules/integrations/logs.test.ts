import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { Prisma } from "../../../generated/prisma/client";

const db = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  event: { findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  activityLog: { create: vi.fn() },
}));
vi.mock("../../lib/prisma", () => ({ prisma: db }));
vi.mock("../events/worker", () => ({ drainSoon: vi.fn() }));

const { app } = await import("../../app");
const { clearAuthCache } = await import("../../middleware/panelAuth");
const { encrypt } = await import("../../lib/crypto");

vi.stubGlobal(
  "fetch",
  vi.fn(() =>
    Promise.resolve(
      new Response(
        JSON.stringify({ statusCode: 200, data: [{ userSrno: 1 }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    ),
  ),
);

const at = new Date("2026-12-14T08:09:00Z");
const execution = (
  id: number,
  ruleName: string,
  status: string,
  detail = "",
) => ({
  id,
  ruleId: id,
  ruleName,
  status,
  detail,
  parameters: { to: "919******1234", done: ["x"] },
  createdAt: at,
});
const event = (id: number, status: string, executions: unknown[]) => ({
  id,
  userSrno: "1",
  storeId: 1,
  topic: "orders/create",
  status,
  error: status === "failed" ? "Celitix rejected the message" : null,
  attempts: 1,
  reference: `#10${id}`,
  resourceId: String(id),
  sourceName: null,
  payloadEnc: encrypt(JSON.stringify({ id, name: `#10${id}` })),
  receivedAt: at,
  processedAt: at,
  store: {
    name: "prosms",
    shopDomain: "prosms.myshopify.com",
    status: "active",
    platform: "shopify",
  },
  executions,
});

const sent = execution(10, "SMS: Healthone", "success", "Accepted by Celitix");
const failed = execution(
  11,
  "WhatsApp: shopify_order_test",
  "failed",
  "Invalid template",
);
const ev3 = event(3, "failed", [sent, failed]);
const ev4 = event(4, "processed", []);

const api = (method: "get" | "post", path: string) => {
  const agent = request(app);
  const url = `/api/v1/integrations${path}`;
  return (method === "get" ? agent.get(url) : agent.post(url)).set(
    "Authorization",
    "Bearer owner",
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  clearAuthCache();
  db.activityLog.create.mockResolvedValue({});
});

describe("event logs", () => {
  it("lists one row per message, and one for an event that sent none", async () => {
    db.$queryRaw.mockResolvedValueOnce([{ total: 3n }]).mockResolvedValueOnce([
      { event_id: 4n, execution_id: null },
      { event_id: 3n, execution_id: 10n },
      { event_id: 3n, execution_id: 11n },
    ]);
    db.event.findMany.mockResolvedValue([ev3, ev4]);

    const res = await api("get", "/logs?status=failed&page=1&limit=5");
    expect(res.status).toBe(200);
    const { items, total } = (
      res.body as { data: { items: Record<string, unknown>[]; total: number } }
    ).data;
    expect(total).toBe(3);
    expect(items.map((i) => [i.id, i.event_id, i.triggers, i.status])).toEqual([
      ["4", "EV-4", null, "processed"],
      ["3-10", "EV-3", "SMS: Healthone", "processed"],
      ["3-11", "EV-3", "WhatsApp: shopify_order_test", "failed"],
    ]);
    expect(items[0]?.reason).toBe(
      "No active message is set up for this event.",
    );
    expect(items[1]).toMatchObject({
      reason: null,
      retryable: false,
      channel: "SMS",
    });
    expect(items[2]).toMatchObject({
      reason: "Invalid template",
      retryable: true,
    });

    // Scoped to the account, and the status filter is a bound value.
    const [strings, ...values] = db.$queryRaw.mock.calls[1] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    const query = Prisma.sql(strings, ...values);
    expect(query.sql).toContain("e.user_srno = ?");
    expect(query.values).toContain("1");
    expect(query.values).toContain("failed");
    expect(db.event.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [4, 3] }, userSrno: "1" } }),
    );
  });

  it("opens one message, or the whole event", async () => {
    db.event.findFirst.mockResolvedValue(ev3);
    const one = await api("get", "/logs/3-11");
    expect(one.status).toBe(200);
    const data = (one.body as { data: Record<string, unknown> }).data;
    expect(data.id).toBe("3-11");
    expect(data.executions).toEqual([
      expect.objectContaining({
        trigger_name: "WhatsApp: shopify_order_test",
        parameters: { to: "919******1234" },
      }),
    ]);
    expect(db.event.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 3, userSrno: "1" } }),
    );
    const all = await api("get", "/logs/3");
    expect(
      (all.body as { data: { executions: unknown[] } }).data.executions,
    ).toHaveLength(2);

    expect((await api("get", "/logs/3-99")).status).toBe(404);
    db.event.findFirst.mockClear();
    expect((await api("get", "/logs/3-x")).status).toBe(404);
    expect(db.event.findFirst).not.toHaveBeenCalled();
  });

  it("retries only a failed message", async () => {
    db.event.findFirst.mockResolvedValue(ev3);
    db.event.updateMany.mockResolvedValue({ count: 1 });
    expect((await api("post", "/logs/3-10/retry")).status).toBe(409);
    expect(db.event.updateMany).not.toHaveBeenCalled();
    const res = await api("post", "/logs/3-11/retry");
    expect(res.status).toBe(200);
    expect(db.event.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 3, userSrno: "1", status: "failed" },
      }),
    );
  });
});
