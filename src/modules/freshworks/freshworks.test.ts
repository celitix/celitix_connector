import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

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
    event: { create: fn() },
    activityLog: { create: fn() },
    messageRule: { updateMany: fn() },
    $transaction: fn(),
  };
});
vi.mock("../../lib/prisma", () => ({ prisma: db }));
vi.mock("../events/worker", () => ({ drainSoon: vi.fn() }));

const { app } = await import("../../app");
const { clearAuthCache } = await import("../../middleware/panelAuth");
const { decrypt, encrypt } = await import("../../lib/crypto");
const { freshworksHttp, parseHost } = await import("./service");
const { normalizeFreshdesk, readPayload } = await import("./events");

const KEY = "fd_test_api_key_000";
const SECRET = "account-webhook-secret";

vi.stubGlobal(
  "fetch",
  vi.fn((_input: unknown, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization");
    const user = { "Bearer owner-a": 1, "Bearer owner-b": 2 }[auth ?? ""];
    return Promise.resolve(
      user
        ? new Response(
            JSON.stringify({ statusCode: 200, data: [{ userSrno: user }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          )
        : new Response("{}", { status: 401 }),
    );
  }),
);

/** A fake Freshdesk API. */
const fakeFreshdesk = () => {
  const fd = {
    calls: [] as string[],
    status: 200,
    rules: new Map<string, Record<string, unknown>>(),
    next: 1,
    /** Update rules are refused until this event shape is sent. */
    acceptedEvents: '[{"field_name":"status","from":"--","to":"--"}]',
  };
  const handler = (
    url: string,
    options: {
      method?: string;
      body?: string;
      headers?: Record<string, string>;
    } = {},
  ) => {
    const method = options.method ?? "GET";
    const { host, pathname } = new URL(url);
    fd.calls.push(`${method} ${host}${pathname}`);
    const reply = (data: unknown, status = 200) =>
      Promise.resolve({ status, text: JSON.stringify(data) });
    if (fd.status !== 200) return reply({}, fd.status);
    expect(options.headers?.Authorization).toBe(
      `Basic ${Buffer.from(`${KEY}:X`).toString("base64")}`,
    );
    if (pathname === "/api/v2/tickets") return reply([]);
    const rule = /^\/api\/v2\/automations\/(\d)\/rules(?:\/(\d+))?$/.exec(
      pathname,
    );
    if (rule && method === "GET") return reply([]);
    if (rule && method === "POST") {
      const body = JSON.parse(options.body ?? "{}") as Record<string, unknown>;
      if (rule[1] === "4" && JSON.stringify(body.events) !== fd.acceptedEvents)
        return reply(
          {
            description: "Validation failed",
            errors: [{ field: "events", message: "is invalid" }],
          },
          400,
        );
      const id = String(fd.next++);
      fd.rules.set(`${rule[1]}:${id}`, body);
      return reply({ id: Number(id) });
    }
    if (rule && method === "DELETE") {
      fd.rules.delete(`${rule[1]}:${rule[2]}`);
      return Promise.resolve({ status: 204, text: "" });
    }
    return reply({}, 404);
  };
  return { fd, handler };
};

const fdStore = (extra: Record<string, unknown> = {}) => ({
  id: 7,
  userSrno: "1",
  platform: "freshdesk",
  shopDomain: "acme.freshdesk.com",
  name: "acme",
  status: "active",
  authType: "api_keys",
  accessTokenEnc: encrypt(KEY),
  webhookSecretEnc: encrypt(SECRET),
  webhookStatus: null,
  enabledEvents: [],
  createdAt: new Date(),
  connectedAt: new Date(),
  lastWebhookAt: null,
  ...extra,
});

/** Like the database: each update keeps what the earlier ones saved. */
const remember = (initial: Record<string, unknown>) => {
  let current = { ...initial };
  db.store.findFirst.mockImplementation(() => Promise.resolve(current));
  db.store.findUnique.mockImplementation(() => Promise.resolve(current));
  db.store.update.mockImplementation(
    ({ data }: { data: Record<string, unknown> }) => {
      current = { ...current, ...data };
      return Promise.resolve(current);
    },
  );
  return () => current;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  clearAuthCache();
  db.activityLog.create.mockResolvedValue({});
  db.messageRule.updateMany.mockResolvedValue({ count: 0 });
  db.$transaction.mockImplementation((arg: unknown) =>
    typeof arg === "function"
      ? (arg as (tx: typeof db) => unknown)(db)
      : Promise.all(arg as unknown[]),
  );
});

describe("Freshdesk payloads", () => {
  it("accepts only freshdesk.com addresses", () => {
    expect(parseHost("freshdesk", "acme")).toBe("acme.freshdesk.com");
    expect(parseHost("freshdesk", "https://Acme.freshdesk.com/helpdesk")).toBe(
      "acme.freshdesk.com",
    );
    for (const bad of [
      "evil.com",
      "acme.freshdesk.com.evil.com",
      "127.0.0.1",
      "a@b.freshdesk.com",
    ])
      expect(() => parseHost("freshdesk", bad), bad).toThrow();
  });

  it("keeps only the fields it uses and ignores unresolved placeholders", () => {
    const payload = readPayload({
      ticket: {
        id: 245,
        status: "Resolved",
        name: "Asha Rao",
        mobile: "{{ticket.requester.mobile}}",
        phone: "9000001234",
        pan: "ABCDE1234F",
      },
    });
    expect(JSON.stringify(payload)).not.toContain("ABCDE1234F");
    expect(
      normalizeFreshdesk("ticket_resolved", payload, {
        name: null,
        shopDomain: "acme.freshdesk.com",
      }),
    ).toMatchObject({
      customer: { name: "Asha Rao", first_name: "Asha", phone: "9000001234" },
      ticket: { id: "245", status: "Resolved" },
    });
  });
});

describe("Freshdesk connect", () => {
  const connect = (extra: Record<string, unknown> = {}) =>
    request(app)
      .post("/api/stores/freshdesk/connect")
      .set("Authorization", "Bearer owner-a")
      .send({ domain: "acme", apiKey: KEY, ...extra });

  it("refuses bad input without calling out, and a rejected key is a 400", async () => {
    const { fd, handler } = fakeFreshdesk();
    vi.spyOn(freshworksHttp, "request").mockImplementation(handler);
    db.store.findUnique.mockResolvedValue(null);
    for (const body of [{ domain: "evil.com" }, { apiKey: "x" }])
      expect((await connect(body)).status, JSON.stringify(body)).toBe(400);
    expect(fd.calls).toEqual([]);
    fd.status = 401;
    expect((await connect()).status).toBe(400);
    expect(db.store.create).not.toHaveBeenCalled();
  });

  it("refuses an account connected to another panel account", async () => {
    db.store.findUnique.mockResolvedValue(fdStore({ userSrno: "2" }));
    expect((await connect()).status).toBe(409);
    expect(db.store.create).not.toHaveBeenCalled();
  });

  it("saves the key encrypted under the account, never showing it", async () => {
    const { handler } = fakeFreshdesk();
    vi.spyOn(freshworksHttp, "request").mockImplementation(handler);
    db.store.findUnique.mockResolvedValue(null);
    db.store.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve(remember(fdStore(data))()),
    );
    const res = await connect({ name: "Support" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { data } = db.store.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: "1",
      platform: "freshdesk",
      shopDomain: "acme.freshdesk.com",
      name: "Support",
    });
    expect(decrypt(data.accessTokenEnc as string)).toBe(KEY);
    expect(JSON.stringify([res.body, data])).not.toContain(KEY);
  });
});

describe("Freshdesk webhook setup", () => {
  it("shows the setup only to the owner", async () => {
    db.store.findFirst.mockResolvedValue(null);
    const res = await request(app)
      .get("/api/stores/7/webhook-setup")
      .set("Authorization", "Bearer owner-b");
    expect(res.status).toBe(404);
    expect(db.store.findFirst).toHaveBeenCalledWith({
      where: { id: 7, userSrno: "2" },
    });

    db.store.findFirst.mockResolvedValue(fdStore());
    const own = await request(app)
      .get("/api/stores/7/webhook-setup")
      .set("Authorization", "Bearer owner-a");
    expect(own.status).toBe(200);
    expect((own.body as { data: unknown }).data).toMatchObject({
      urls: {
        "ticket.create":
          "https://hooks.example.com/webhooks/freshworks/7?topic=ticket.create",
      },
      header: "X-Celitix-Secret",
      secret: SECRET,
    });
  });

  it("creates both automation rules, trying event shapes until one is accepted", async () => {
    const { fd, handler } = fakeFreshdesk();
    fd.acceptedEvents =
      '[{"field_name":"status","from":"--","to":4},{"field_name":"status","from":"--","to":5}]';
    vi.spyOn(freshworksHttp, "request").mockImplementation(handler);
    const current = remember(fdStore());
    const res = await request(app)
      .post("/api/stores/7/webhook-setup/auto")
      .set("Authorization", "Bearer owner-a");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect([...fd.rules.keys()].map((k) => k.split(":")[0]).sort()).toEqual([
      "1",
      "4",
    ]);
    const created = [...fd.rules.values()][0] as {
      actions: { custom_headers: Record<string, string>; url: string }[];
    };
    expect(created.actions[0]?.custom_headers).toEqual({
      "X-Celitix-Secret": SECRET,
    });
    expect(
      Object.keys(
        (current().webhookStatus as { rules: Record<string, string> }).rules,
      ),
    ).toEqual(["ticket.create", "ticket.update"]);
  });

  it("leaves nothing half made, and never shows the secret in errors", async () => {
    const { fd, handler } = fakeFreshdesk();
    fd.acceptedEvents = "never";
    vi.spyOn(freshworksHttp, "request").mockImplementation(handler);
    remember(fdStore());
    const res = await request(app)
      .post("/api/stores/7/webhook-setup/auto")
      .set("Authorization", "Bearer owner-a");
    expect(res.status).toBe(502);
    expect(fd.rules.size).toBe(0);
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(JSON.stringify(res.body)).not.toContain(KEY);
  });
});

describe("Freshdesk webhooks", () => {
  const send = (body: unknown, secret = SECRET, topic = "ticket.create") =>
    request(app)
      .post(`/webhooks/freshworks/7?topic=${topic}`)
      .set("Content-Type", "application/json")
      .set("X-Celitix-Secret", secret)
      .send(JSON.stringify(body));

  it("rejects a wrong secret, unknown topic, or another platform's store", async () => {
    db.store.findUnique.mockResolvedValue(fdStore());
    expect((await send({}, "wrong")).status).toBe(401);
    expect((await send({}, SECRET, "ticket.delete")).status).toBe(401);
    db.store.findUnique.mockResolvedValue(fdStore({ platform: "zohodesk" }));
    expect((await send({})).status).toBe(401);
    db.store.findUnique.mockResolvedValue(fdStore({ status: "disconnected" }));
    expect((await send({})).status).toBe(401);
    expect(db.event.create).not.toHaveBeenCalled();
  });

  it("stores the ticket under the account's user_srno, without other fields", async () => {
    remember(fdStore());
    db.event.create.mockResolvedValue({ id: 1 });
    const res = await send(
      { id: "245", status: "Open", phone: "9000001234", pan: "ABCDE1234F" },
      SECRET,
      "ticket.update",
    );
    expect(res.status).toBe(200);
    const { data } = db.event.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: "1",
      storeId: 7,
      topic: "ticket.update",
      resourceId: "245",
    });
    expect(decrypt(data.payloadEnc as string)).not.toContain("ABCDE1234F");
  });
});

describe("Freshdesk disconnect", () => {
  it("removes our rules and forgets the key and secret", async () => {
    const { fd, handler } = fakeFreshdesk();
    vi.spyOn(freshworksHttp, "request").mockImplementation(handler);
    fd.rules.set("1:11", {});
    fd.rules.set("4:12", {});
    const current = remember(
      fdStore({
        webhookStatus: {
          registered: [],
          failed: [],
          rules: { "ticket.create": "1:11", "ticket.update": "4:12" },
        },
      }),
    );
    const res = await request(app)
      .delete("/api/stores/7")
      .set("Authorization", "Bearer owner-a");
    expect(res.status).toBe(200);
    expect((res.body as { data: unknown }).data).toMatchObject({
      removed: false,
      webhooksRemoved: true,
    });
    expect(fd.rules.size).toBe(0);
    expect(current()).toMatchObject({
      status: "disconnected",
      accessTokenEnc: null,
      webhookSecretEnc: null,
    });
  });
});

describe("Freshsales", () => {
  const SALES_KEY = "fs_test_api_key_000";
  const connect = (extra: Record<string, unknown> = {}) =>
    request(app)
      .post("/api/stores/freshsales/connect")
      .set("Authorization", "Bearer owner-a")
      .send({ domain: "acme-org", apiKey: SALES_KEY, ...extra });

  it("accepts only Freshsales hosts", () => {
    expect(parseHost("freshsales", "acme-org")).toBe(
      "acme-org.myfreshworks.com",
    );
    expect(parseHost("freshsales", "https://acme.freshsales.io/")).toBe(
      "acme.freshsales.io",
    );
    for (const bad of [
      "acme.freshdesk.com",
      "evil.com",
      "a.myfreshworks.com.evil.com",
    ])
      expect(() => parseHost("freshsales", bad), bad).toThrow();
  });

  it("checks the key on the suite's CRM path and saves it encrypted", async () => {
    const calls: string[] = [];
    vi.spyOn(freshworksHttp, "request").mockImplementation(
      (url: string, options: { headers?: Record<string, string> } = {}) => {
        const { host, pathname } = new URL(url);
        calls.push(`${host}${pathname}`);
        expect(options.headers?.Authorization).toBe(`Token token=${SALES_KEY}`);
        return Promise.resolve({ status: 200, text: "{}" });
      },
    );
    db.store.findUnique.mockResolvedValue(null);
    db.store.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve(remember(fdStore(data))()),
    );
    const res = await connect();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(calls).toEqual([
      "acme-org.myfreshworks.com/crm/sales/api/contacts/filters",
    ]);
    const { data } = db.store.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: "1",
      platform: "freshsales",
      shopDomain: "acme-org.myfreshworks.com",
    });
    expect(decrypt(data.accessTokenEnc as string)).toBe(SALES_KEY);
    expect(JSON.stringify(res.body)).not.toContain(SALES_KEY);
  });

  it("gives the workflow setup, but cannot create it itself", async () => {
    const store = fdStore({
      platform: "freshsales",
      shopDomain: "acme-org.myfreshworks.com",
    });
    remember(store);
    const own = await request(app)
      .get("/api/stores/7/webhook-setup")
      .set("Authorization", "Bearer owner-a");
    expect((own.body as { data: unknown }).data).toMatchObject({
      urls: {
        "contact.create":
          "https://hooks.example.com/webhooks/freshworks/7?topic=contact.create",
      },
      automatic: false,
    });
    const auto = await request(app)
      .post("/api/stores/7/webhook-setup/auto")
      .set("Authorization", "Bearer owner-a");
    expect(auto.status).toBe(400);
  });

  it("stores contact deliveries, and refuses ticket topics", async () => {
    remember(fdStore({ platform: "freshsales" }));
    db.event.create.mockResolvedValue({ id: 1 });
    const send = (topic: string) =>
      request(app)
        .post(`/webhooks/freshworks/7?topic=${topic}`)
        .set("Content-Type", "application/json")
        .set("X-Celitix-Secret", SECRET)
        .send(JSON.stringify({ id: "10245", first_name: "Asha" }));
    expect((await send("ticket.create")).status).toBe(401);
    expect((await send("contact.create")).status).toBe(200);
    expect(db.event.create).toHaveBeenCalledTimes(1);
    expect(db.event.create.mock.calls[0]?.[0]).toMatchObject({
      data: { userSrno: "1", topic: "contact.create", resourceId: "10245" },
    });
  });
});
