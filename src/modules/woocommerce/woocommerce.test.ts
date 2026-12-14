import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

// No database: every Prisma call used by the routes is a mock.
const db = vi.hoisted(() => {
  const fn = () => vi.fn();
  const mock = {
    store: {
      findUnique: fn(),
      findFirst: fn(),
      findMany: fn(),
      update: fn(),
      create: fn(),
      delete: fn(),
    },
    event: { create: fn() },
    oauthState: {
      findFirst: fn(),
      updateMany: fn(),
      deleteMany: fn(),
      create: fn(),
    },
    activityLog: { create: fn() },
    messageRule: { updateMany: fn() },
    $transaction: fn(),
  };
  return mock;
});
vi.mock("../../lib/prisma", () => ({ prisma: db }));
vi.mock("../events/worker", () => ({ drainSoon: vi.fn() }));

const { app } = await import("../../app");
const { clearAuthCache } = await import("../../middleware/panelAuth");
const { decrypt, encrypt, hmac } = await import("../../lib/crypto");
const { isPublicAddress, safeRequest, UnsafeUrlError } =
  await import("../../lib/safeHttp");
const { eventsForDelivery } = await import("../integrations/platforms");
const { normalizeWoo } = await import("./events");
const { parseSiteUrl, wooHttp } = await import("./service");

const SITE = "shop.example.com";
const KEYS = {
  consumerKey: "ck_0123456789abcdef",
  consumerSecret: "cs_0123456789abcdef",
};
const SECRET = "store-webhook-secret";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

// A fake panel backend: who each login token belongs to.
const panel = vi.fn((input: string | URL | Request, init?: RequestInit) => {
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.host !== "panel.test")
    throw new Error(`Unexpected request to ${url.host}`);
  if (auth === "Bearer owner-a")
    return Promise.resolve(
      json(200, { statusCode: 200, data: [{ userSrno: 1 }] }),
    );
  return Promise.resolve(json(401, { statusCode: 401 }));
});

/** A fake WooCommerce REST API. */
const fakeWoo = () => {
  const woo = {
    webhooks: [] as Record<string, unknown>[],
    status: 200,
    next: 1,
    calls: [] as string[],
  };
  const handler = (
    url: string,
    options: {
      method?: string;
      body?: string;
      headers?: Record<string, string>;
    } = {},
  ) => {
    woo.calls.push(url);
    const { pathname } = new URL(url);
    const reply = (data: unknown) =>
      Promise.resolve({ status: 200, text: JSON.stringify(data) });
    if (woo.status !== 200)
      return Promise.resolve({ status: woo.status, text: "{}" });
    expect(options.headers?.Authorization).toMatch(/^Basic /);
    if (pathname === "/wp-json/") return reply({ name: "Woo Demo" });
    if (pathname.endsWith("/currencies/current")) return reply({ code: "INR" });
    if (pathname.endsWith("/wc/v3/orders")) return reply([]);
    if (pathname.endsWith("/wc/v3/webhooks")) {
      if (options.method === "GET") return reply(woo.webhooks);
      const hook = {
        id: woo.next++,
        ...(JSON.parse(options.body ?? "{}") as Record<string, unknown>),
      };
      woo.webhooks.push(hook);
      return reply(hook);
    }
    const id = Number(pathname.split("/").pop());
    woo.webhooks = woo.webhooks.filter((h) => h.id !== id);
    return reply({});
  };
  return { woo, handler };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  clearAuthCache();
  vi.stubGlobal("fetch", panel);
  db.activityLog.create.mockResolvedValue({});
  db.$transaction.mockImplementation((arg: unknown) =>
    typeof arg === "function"
      ? (arg as (tx: typeof db) => unknown)(db)
      : Promise.all(arg as unknown[]),
  );
});

describe("WooCommerce site address", () => {
  it("normalizes the address and refuses unsafe ones", () => {
    expect(parseSiteUrl("https://Shop.Example.com/")).toBe(SITE);
    expect(parseSiteUrl("shop.example.com/store/")).toBe(
      "shop.example.com/store",
    );
    for (const bad of [
      "http://shop.example.com",
      "https://10.0.0.1",
      "https://127.0.0.1",
      "https://[::1]",
      "https://localhost",
      "https://user:pass@shop.example.com",
      "https://shop.example.com/?a=1",
      "a.myshopify.com",
      "",
    ]) {
      expect(() => parseSiteUrl(bad), bad).toThrow();
    }
  });

  it("only allows public addresses", () => {
    expect(isPublicAddress("8.8.8.8")).toBe(true);
    for (const ip of ["10.1.2.3", "169.254.169.254", "192.168.1.1", "::1"])
      expect(isPublicAddress(ip), ip).toBe(false);
  });

  it("never connects to a private address", async () => {
    await expect(safeRequest("https://169.254.169.254/")).rejects.toThrow(
      UnsafeUrlError,
    );
    await expect(safeRequest("http://example.com/")).rejects.toThrow(
      UnsafeUrlError,
    );
  });
});

describe("WooCommerce events", () => {
  it("matches order status events by the order's status", () => {
    const keys = (topic: string, status: string) =>
      eventsForDelivery("woocommerce", topic, { status }).map((e) => e.event);
    expect(keys("order.updated", "completed")).toEqual([
      "order_completed",
      "order_updated",
    ]);
    expect(keys("order.created", "processing")).toEqual([
      "order_created",
      "order_processing",
    ]);
    // Shopify stores keep their own events.
    expect(
      eventsForDelivery("shopify", "orders/create", {}).map((e) => e.event),
    ).toEqual(["order_created"]);
  });

  it("reads the customer from the billing address", () => {
    const normalized = normalizeWoo(
      "order_completed",
      {
        id: 9,
        number: "9",
        status: "completed",
        billing: { first_name: "Asha", last_name: "K", phone: "90000 01234" },
      },
      { name: "Woo Demo", shopDomain: SITE },
    );
    expect(normalized).toMatchObject({
      customer: { name: "Asha K", first_name: "Asha", phone: "9000001234" },
      order: { id: "9", number: "9", status: "completed" },
      store: { name: "Woo Demo", domain: SITE },
    });
  });
});

describe("WooCommerce webhooks", () => {
  const store = {
    id: 12,
    userSrno: "1",
    platform: "woocommerce",
    shopDomain: SITE,
    status: "active",
    webhookSecretEnc: encrypt(SECRET),
  };
  const send = (
    body: unknown,
    secret = SECRET,
    headers: Record<string, string> = {},
  ) => {
    const raw = JSON.stringify(body);
    return request(app)
      .post("/webhooks/woocommerce/12")
      .set("Content-Type", "application/json")
      .set("X-WC-Webhook-Topic", "order.updated")
      .set("X-WC-Webhook-Delivery-ID", "d-1")
      .set("X-WC-Webhook-Signature", hmac(secret, raw, "base64"))
      .set(headers)
      .send(raw);
  };

  it("answers the creation ping without storing anything", async () => {
    const res = await request(app)
      .post("/webhooks/woocommerce/12")
      .set("Content-Type", "application/x-www-form-urlencoded")
      .send("webhook_id=5");
    expect(res.status).toBe(200);
    expect(db.store.findUnique).not.toHaveBeenCalled();
  });

  it("rejects a bad signature, another platform's store and unknown topics", async () => {
    db.store.findUnique.mockResolvedValue(store);
    expect((await send({ id: 9 }, "wrong")).status).toBe(401);
    expect(
      (await send({ id: 9 }, SECRET, { "X-WC-Webhook-Topic": "action.x" }))
        .status,
    ).toBe(401);
    db.store.findUnique.mockResolvedValue({ ...store, platform: "shopify" });
    expect((await send({ id: 9 })).status).toBe(401);
    db.store.findUnique.mockResolvedValue({ ...store, status: "disconnected" });
    expect((await send({ id: 9 })).status).toBe(401);
    expect((await request(app).post("/webhooks/woocommerce/1x")).status).toBe(
      401,
    );
    expect(db.event.create).not.toHaveBeenCalled();
  });

  it("stores the event under the store's own user_srno, encrypted", async () => {
    db.store.findUnique.mockResolvedValue(store);
    db.event.create.mockResolvedValue({ id: 1 });
    db.store.update.mockResolvedValue({});
    const res = await send({
      id: 9,
      number: "1078",
      status: "completed",
      customer_id: 0,
      billing: { phone: "+919000001234" },
    });
    expect(res.status).toBe(200);
    const { data } = db.event.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: "1",
      storeId: 12,
      webhookId: "d-1",
      topic: "order.updated",
      resourceId: "9",
      customerId: null,
      reference: "#1078",
    });
    expect(String(data.payloadEnc)).not.toContain("919000001234");
  });
});

describe("WooCommerce connect", () => {
  const connect = (body: Record<string, unknown> = {}) =>
    request(app)
      .post("/api/stores/woocommerce/connect")
      .set("Authorization", "Bearer owner-a")
      .send({ siteUrl: SITE, ...KEYS, ...body });

  it("needs a panel login", async () => {
    const res = await request(app)
      .post("/api/stores/woocommerce/connect")
      .send({ siteUrl: SITE, ...KEYS });
    expect(res.status).toBe(401);
  });

  it("refuses bad input and rejected keys without a panel logout", async () => {
    const { woo, handler } = fakeWoo();
    vi.spyOn(wooHttp, "request").mockImplementation(handler);
    db.store.findUnique.mockResolvedValue(null);
    for (const body of [
      { siteUrl: "http://shop.example.com" },
      { siteUrl: "https://10.0.0.1" },
      { siteUrl: "a.myshopify.com" },
      { consumerKey: "x" },
    ]) {
      expect((await connect(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(woo.calls).toEqual([]);
    woo.status = 401;
    expect((await connect()).status).toBe(400);
  });

  it("refuses a site connected to another account", async () => {
    db.store.findUnique.mockResolvedValue({
      id: 3,
      userSrno: "2",
      status: "active",
      platform: "woocommerce",
    });
    const res = await connect();
    expect(res.status).toBe(409);
    expect(db.store.create).not.toHaveBeenCalled();
  });

  it("saves the keys encrypted, with the account's user_srno, and sets up webhooks", async () => {
    const { handler } = fakeWoo();
    vi.spyOn(wooHttp, "request").mockImplementation(handler);
    db.store.findUnique.mockResolvedValue(null);
    db.store.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...data,
          id: 12,
          createdAt: new Date(),
          lastWebhookAt: null,
          webhookStatus: null,
        }),
    );
    // Updates apply to the created store.
    const created = async () =>
      (await db.store.create.mock.results[0]?.value) as Record<string, unknown>;
    db.store.update.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({
        ...(await created()),
        ...data,
      }),
    );

    const res = await connect({ siteUrl: "https://Shop.Example.com/" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as { data: unknown }).data).toMatchObject({
      id: 12,
      shopDomain: SITE,
      name: "Woo Demo",
      authType: "api_keys",
      status: "active",
    });
    const { data } = db.store.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: "1",
      platform: "woocommerce",
      shopDomain: SITE,
    });
    expect(decrypt(data.clientSecretEnc as string)).toBe(KEYS.consumerSecret);
    expect(decrypt(data.accessTokenEnc as string)).toBe(KEYS.consumerKey);
    expect(decrypt(data.webhookSecretEnc as string)).toBeTruthy();
    const everything = JSON.stringify([res.body, data]);
    expect(everything).not.toContain(KEYS.consumerSecret);
    expect(everything).not.toContain(KEYS.consumerKey);
  });
});

describe("WooCommerce approval flow", () => {
  it("refuses keys for an unknown or expired request", async () => {
    db.oauthState.findFirst.mockResolvedValue(null);
    const res = await request(app)
      .post("/oauth/woocommerce/callback")
      .set("Content-Type", "application/json")
      .send({ user_id: "nope", key_permissions: "read_write", ...KEYS });
    expect(res.status).toBe(400);
    expect(db.oauthState.updateMany).not.toHaveBeenCalled();
  });

  it("parks the keys once, encrypted", async () => {
    db.oauthState.findFirst.mockResolvedValue({ stateHash: "h" });
    db.oauthState.updateMany.mockResolvedValueOnce({ count: 1 });
    const body = {
      user_id: "state-1",
      key_permissions: "read_write",
      consumer_key: KEYS.consumerKey,
      consumer_secret: KEYS.consumerSecret,
    };
    const first = await request(app)
      .post("/oauth/woocommerce/callback")
      .set("Content-Type", "application/json")
      .send(body);
    expect(first.status).toBe(200);
    const { data } = db.oauthState.updateMany.mock.calls[0]?.[0] as {
      data: { codeEnc: string };
    };
    expect(data.codeEnc).not.toContain(KEYS.consumerSecret);
    expect(JSON.parse(decrypt(data.codeEnc) ?? "{}")).toEqual({
      key: KEYS.consumerKey,
      secret: KEYS.consumerSecret,
    });

    db.oauthState.updateMany.mockResolvedValueOnce({ count: 0 });
    const again = await request(app)
      .post("/oauth/woocommerce/callback")
      .set("Content-Type", "application/json")
      .send(body);
    expect(again.status).toBe(409);
  });

  it("refuses read-only keys", async () => {
    db.oauthState.findFirst.mockResolvedValue({ stateHash: "h" });
    const res = await request(app)
      .post("/oauth/woocommerce/callback")
      .set("Content-Type", "application/json")
      .send({
        user_id: "state-1",
        key_permissions: "read",
        consumer_key: KEYS.consumerKey,
        consumer_secret: KEYS.consumerSecret,
      });
    expect(res.status).toBe(400);
  });

  it("sends the browser back to the panel with the pending id", async () => {
    db.oauthState.findFirst.mockResolvedValue({
      stateHash: "h",
      pendingId: "pending-1",
    });
    const res = await request(app).get(
      "/oauth/woocommerce/return?success=1&user_id=state-1",
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain("woocommerce_pending=pending-1");
    const denied = await request(app).get(
      "/oauth/woocommerce/return?success=0&user_id=state-1",
    );
    expect(denied.headers.location).toContain("woocommerce_error=denied");
  });
});
