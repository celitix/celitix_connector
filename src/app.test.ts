import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

// No database in unit tests: every Prisma call used by the routes is a mock.
const db = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    store: {
      findUnique: fn(),
      findFirst: fn(),
      findMany: fn(),
      update: fn(),
      create: fn(),
      delete: fn(),
    },
    event: {
      create: fn(),
      findFirst: fn(),
      findMany: fn(),
      count: fn(),
      updateMany: fn(),
    },
    activityLog: { create: fn() },
    messageRule: { findFirst: fn(), findMany: fn() },
    $transaction: fn(),
  };
});
vi.mock("./lib/prisma", () => ({ prisma: db }));
vi.mock("./modules/events/worker", () => ({ drainSoon: vi.fn() }));

const { app } = await import("./app");
const { clearAuthCache } = await import("./middleware/panelAuth");
const { hmac } = await import("./lib/crypto");

const APP_SECRET = "platform-app-secret-123";
const SHOP = "demo-store.myshopify.com";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

// A fake panel backend: who each login token belongs to.
const panel = vi.fn((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  if (url.host !== "panel.test")
    throw new Error(`Unexpected request to ${url.host}`);
  if (auth === "Bearer owner-a")
    return Promise.resolve(
      json(200, { statusCode: 200, data: [{ userSrno: 1 }] }),
    );
  if (auth === "Bearer owner-b")
    return Promise.resolve(
      json(200, { statusCode: 200, data: [{ userSrno: 2 }] }),
    );
  if (auth === "Bearer too-big")
    return Promise.resolve(
      json(200, { statusCode: 200, data: [{ userSrno: "2147483648" }] }),
    );
  if (auth === "Bearer agent")
    return Promise.resolve(
      json(200, { statusCode: 200, data: { name: "Agent" } }),
    );
  return Promise.resolve(json(401, { statusCode: 401 }));
});

beforeEach(() => {
  vi.clearAllMocks();
  clearAuthCache();
  vi.stubGlobal("fetch", panel);
  db.activityLog.create.mockResolvedValue({});
});

describe("app", () => {
  it("returns a welcome payload and health", async () => {
    expect((await request(app).get("/")).body).toEqual({ message: "Welcome" });
    expect((await request(app).get("/health")).body).toMatchObject({
      status: "ok",
    });
  });

  it("returns a JSON 404 for unknown routes", async () => {
    const res = await request(app).get("/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, message: "Route not found." });
  });

  it("sets security headers and allows only known origins", async () => {
    const res = await request(app)
      .get("/")
      .set("Origin", "http://localhost:5173");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["access-control-allow-origin"]).toBe(
      "http://localhost:5173",
    );
    const evil = await request(app)
      .get("/")
      .set("Origin", "https://evil.example");
    expect(evil.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("panel authentication", () => {
  it("requires a valid account-owner session", async () => {
    expect((await request(app).get("/api/me")).status).toBe(401);
    expect(
      (await request(app).get("/api/me").set("Authorization", "Bearer forged"))
        .status,
    ).toBe(401);
    expect(
      (await request(app).get("/api/me").set("Authorization", "Bearer agent"))
        .status,
    ).toBe(403);
    // user_srno is an INT column: an account number past its range is refused.
    expect(
      (await request(app).get("/api/me").set("Authorization", "Bearer too-big"))
        .status,
    ).toBe(403);
    const me = await request(app)
      .get("/api/me")
      .set("Authorization", "Bearer owner-a");
    expect(me.body).toEqual({ success: true, data: { userSrno: 1 } });
  });

  it("refuses a userSrno in the URL that is not the token's", async () => {
    const own = await request(app)
      .get("/api/me?userSrno=1")
      .set("Authorization", "Bearer owner-a");
    expect(own.status).toBe(200);
    const other = await request(app)
      .get("/api/me?userSrno=2")
      .set("Authorization", "Bearer owner-a");
    expect(other.status).toBe(403);
    const twice = await request(app)
      .get("/api/me?userSrno=1&userSrno=2")
      .set("Authorization", "Bearer owner-a");
    expect(twice.status).toBe(403);
  });

  it("scopes every store lookup to the signed-in account", async () => {
    db.store.findFirst.mockResolvedValue(null);
    const res = await request(app)
      .get("/api/v1/integrations/connections/5")
      .set("Authorization", "Bearer owner-b");
    expect(res.status).toBe(404);
    expect(db.store.findFirst).toHaveBeenCalledWith({
      where: { id: 5, userSrno: 2 },
    });
  });

  it("rejects malformed ids before touching the database", async () => {
    const res = await request(app)
      .get("/api/v1/integrations/connections/1%20OR%201=1")
      .set("Authorization", "Bearer owner-a");
    expect(res.status).toBe(404);
    expect(db.store.findFirst).not.toHaveBeenCalled();
  });
});

describe("Shopify webhooks", () => {
  const send = (
    body: unknown,
    secret = APP_SECRET,
    headers: Record<string, string> = {},
  ) => {
    const raw = JSON.stringify(body);
    return request(app)
      .post("/webhooks/shopify")
      .set("Content-Type", "application/json")
      .set("X-Shopify-Topic", "orders/create")
      .set("X-Shopify-Shop-Domain", SHOP)
      .set("X-Shopify-Webhook-Id", "delivery-1")
      .set("X-Shopify-Hmac-Sha256", hmac(secret, raw, "base64"))
      .set(headers)
      .send(raw);
  };

  it("rejects a bad signature and stores nothing", async () => {
    db.store.findUnique.mockResolvedValue(null);
    const res = await send({ id: 1 }, "wrong-secret");
    expect(res.status).toBe(401);
    expect(db.event.create).not.toHaveBeenCalled();
  });

  it("rejects a shop that is not a myshopify domain", async () => {
    const res = await send({ id: 1 }, APP_SECRET, {
      "X-Shopify-Shop-Domain": "evil.com",
    });
    expect(res.status).toBe(401);
    expect(db.store.findUnique).not.toHaveBeenCalled();
  });

  it("acknowledges a signed webhook of an unknown store without storing it", async () => {
    db.store.findUnique.mockResolvedValue(null);
    const res = await send({ id: 1 });
    expect(res.status).toBe(200);
    expect(db.event.create).not.toHaveBeenCalled();
  });

  it("stores the event under the store's own user_srno, encrypted", async () => {
    db.store.findUnique.mockResolvedValue({
      id: 9,
      userSrno: 1,
      shopDomain: SHOP,
      authType: "oauth",
      status: "active",
      clientSecretEnc: null,
    });
    db.event.create.mockResolvedValue({ id: 1 });
    db.store.update.mockResolvedValue({});
    const res = await send({
      id: 1001,
      name: "#1001",
      customer: { id: 7, phone: "+919000001234" },
    });
    expect(res.status).toBe(200);
    const { data } = db.event.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: 1,
      storeId: 9,
      webhookId: "delivery-1",
      resourceId: "1001",
      customerId: "7",
    });
    expect(String(data.payloadEnc)).not.toContain("919000001234");
  });

  it("treats a redelivered webhook as already received", async () => {
    db.store.findUnique.mockResolvedValue({
      id: 9,
      userSrno: 1,
      shopDomain: SHOP,
      authType: "oauth",
      status: "active",
      clientSecretEnc: null,
    });
    db.event.create.mockRejectedValue(
      Object.assign(new Error("unique"), { code: "P2002" }),
    );
    const res = await send({ id: 1001 });
    expect(res.status).toBe(200);
    expect(db.store.update).not.toHaveBeenCalled();
  });

  it("refuses oversized bodies", async () => {
    const res = await request(app)
      .post("/webhooks/shopify")
      .set("Content-Type", "application/json")
      .send("x".repeat(3 * 1024 * 1024));
    expect(res.status).toBe(413);
  });
});
