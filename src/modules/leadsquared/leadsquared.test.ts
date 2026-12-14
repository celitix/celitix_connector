import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

const db = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    store: {
      findUnique: fn(),
      findFirst: fn(),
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
const { normalizeLead, readLead } = await import("./events");
const { lsqHttp } = await import("./service");

const KEYS = {
  host: "api-in21.leadsquared.com",
  accessKey: "u$r_test_access_key",
  secretKey: "test_secret_key_000",
};
const SECRET = "account-webhook-secret";

vi.stubGlobal(
  "fetch",
  vi.fn((_input: unknown, init?: RequestInit) =>
    Promise.resolve(
      new Headers(init?.headers).get("authorization") === "Bearer owner-a"
        ? new Response(
            JSON.stringify({ statusCode: 200, data: [{ userSrno: 1 }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          )
        : new Response("{}", { status: 401 }),
    ),
  ),
);

/** A fake LeadSquared webhook API. */
const fakeLsq = () => {
  const lsq = {
    webhooks: new Map<string, Record<string, unknown>>(),
    status: 200,
    next: 1,
    hosts: [] as string[],
    refuse: null as null | ((body: string) => { status: number; text: string }),
  };
  const handler = (
    url: string,
    options: { body?: string; headers?: Record<string, string> } = {},
  ) => {
    const { pathname, searchParams, host } = new URL(url);
    lsq.hosts.push(host);
    if (lsq.status !== 200)
      return Promise.resolve({ status: lsq.status, text: "{}" });
    expect(options.headers?.["x-LSQ-AccessKey"]).toBe(KEYS.accessKey);
    const reply = (data: unknown) =>
      Promise.resolve({ status: 200, text: JSON.stringify(data) });
    if (pathname.endsWith("/Retrieve"))
      return reply({ RecordCount: 0, Response: [] });
    if (pathname.endsWith("/Create")) {
      if (lsq.refuse) return Promise.resolve(lsq.refuse(options.body ?? ""));
      const id = `hook-${lsq.next++}`;
      lsq.webhooks.set(
        id,
        JSON.parse(options.body ?? "{}") as Record<string, unknown>,
      );
      return reply({ Status: "Success", Message: { Id: id } });
    }
    lsq.webhooks.delete(searchParams.get("webhookId") ?? "");
    return reply({ Status: "Success" });
  };
  return { lsq, handler };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  clearAuthCache();
  db.activityLog.create.mockResolvedValue({});
  db.$transaction.mockImplementation((arg: unknown) =>
    typeof arg === "function"
      ? (arg as (tx: typeof db) => unknown)(db)
      : Promise.all(arg as unknown[]),
  );
});

describe("LeadSquared leads", () => {
  it("keeps only the fields it uses", () => {
    const lead = readLead({
      After: {
        ProspectID: "abc-1",
        ProspectAutoId: 42,
        FirstName: "Asha",
        Mobile: "+91-9000001234",
        mx_Pan: "ABCDE1234F",
      },
    });
    expect(JSON.stringify(lead)).not.toContain("ABCDE1234F");
    expect(lead.received_fields).toContain("mx_Pan");
    expect(
      normalizeLead("lead_created", lead, { name: "CRM", shopDomain: "x" }),
    ).toMatchObject({
      customer: { first_name: "Asha", phone: "+919000001234" },
      lead: { id: "abc-1", number: "42" },
    });
  });
});

describe("LeadSquared connect", () => {
  const connect = (extra: Record<string, unknown> = {}) =>
    request(app)
      .post("/api/stores/leadsquared/connect")
      .set("Authorization", "Bearer owner-a")
      .send({ name: "Sales CRM", ...KEYS, ...extra });

  const mockCreate = () => {
    db.store.findUnique.mockResolvedValue(null);
    db.store.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...data,
          id: 7,
          createdAt: new Date(),
          lastWebhookAt: null,
          webhookStatus: null,
        }),
    );
    db.store.update.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({
        ...((await db.store.create.mock.results[0]?.value) as object),
        ...data,
      }),
    );
  };

  it("only talks to LeadSquared's own hosts and refuses bad keys", async () => {
    const { lsq, handler } = fakeLsq();
    vi.spyOn(lsqHttp, "request").mockImplementation(handler);
    for (const body of [
      { host: "evil.example.com" },
      { host: "169.254.169.254" },
      { accessKey: "x" },
      { secretKey: "" },
    ]) {
      expect((await connect(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(lsq.hosts).toEqual([]);
    db.store.findUnique.mockResolvedValue(null);
    lsq.status = 401;
    expect((await connect()).status).toBe(400);
  });

  it("refuses keys connected to another account", async () => {
    db.store.findUnique.mockResolvedValue({
      id: 3,
      userSrno: "2",
      status: "active",
      platform: "leadsquared",
    });
    expect((await connect()).status).toBe(409);
    expect(db.store.create).not.toHaveBeenCalled();
  });

  it("saves the keys encrypted under the account, never showing them", async () => {
    const { handler } = fakeLsq();
    vi.spyOn(lsqHttp, "request").mockImplementation(handler);
    mockCreate();
    const res = await connect();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { data } = db.store.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: "1",
      platform: "leadsquared",
      name: "Sales CRM",
    });
    expect(String(data.shopDomain)).toMatch(
      /^api-in21\.leadsquared\.com\/[0-9a-f]{8}$/,
    );
    expect(decrypt(data.accessTokenEnc as string)).toBe(KEYS.accessKey);
    expect(decrypt(data.clientSecretEnc as string)).toBe(KEYS.secretKey);
    const shown = JSON.stringify([res.body, data]);
    expect(shown).not.toContain(KEYS.accessKey);
    expect(shown).not.toContain(KEYS.secretKey);
  });

  it("says why LeadSquared refused a webhook, without showing any secret", async () => {
    const { lsq, handler } = fakeLsq();
    vi.spyOn(lsqHttp, "request").mockImplementation(handler);
    const store = {
      id: 7,
      userSrno: "1",
      platform: "leadsquared",
      shopDomain: `${KEYS.host}/abcd1234`,
      status: "active",
      accessTokenEnc: encrypt(KEYS.accessKey),
      clientSecretEnc: encrypt(KEYS.secretKey),
      webhookSecretEnc: encrypt(SECRET),
      webhookStatus: null,
      enabledEvents: [],
      createdAt: new Date(),
    };
    db.store.findFirst.mockResolvedValue(store);
    // Like the database: each update keeps what the earlier ones saved.
    let current: Record<string, unknown> = { ...store };
    db.store.update.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) => {
        current = { ...current, ...data };
        return Promise.resolve(current);
      },
    );
    db.messageRule.updateMany.mockResolvedValue({ count: 0 });
    let sent: Record<string, unknown> = {};
    lsq.refuse = (body) => {
      sent = JSON.parse(body) as Record<string, unknown>;
      return {
        status: 400,
        text: JSON.stringify({
          Message: `The request is invalid. ${KEYS.secretKey} ${SECRET}`,
        }),
      };
    };
    const res = await request(app)
      .put("/api/v1/integrations/connections/7/events")
      .set("Authorization", "Bearer owner-a")
      .send({ enabled_events: ["lead_stage_changed"] });
    expect(res.status).toBe(200);
    const shown = JSON.stringify(res.body);
    expect(shown).toMatch(/status 400: The request is invalid\. \*\*\* \*\*\*/);
    expect(shown).not.toContain(KEYS.secretKey);
    expect(shown).not.toContain(SECRET);
    expect(sent).toMatchObject({
      WebhookEvent: "5",
      IsSpecificLandingPage: false,
    });
    expect(JSON.parse(String(sent.WebhookProperties))).toEqual({
      FromLeadStage: "",
      ToLeadStage: "",
    });
  });
});

describe("LeadSquared webhooks", () => {
  const store = {
    id: 7,
    userSrno: "1",
    platform: "leadsquared",
    status: "active",
    webhookSecretEnc: encrypt(SECRET),
  };
  const send = (body: unknown, secret = SECRET, topic = "lead.create") =>
    request(app)
      .post(`/webhooks/leadsquared/7?topic=${topic}`)
      .set("Content-Type", "application/json")
      .set("X-Celitix-Secret", secret)
      .send(JSON.stringify(body));

  it("answers LeadSquared's HEAD check", async () => {
    expect((await request(app).head("/webhooks/leadsquared/7")).status).toBe(
      200,
    );
  });

  it("rejects a wrong secret, unknown topic or another platform's store", async () => {
    db.store.findUnique.mockResolvedValue(store);
    expect((await send({}, "wrong")).status).toBe(401);
    expect((await send({}, SECRET, "lead.delete")).status).toBe(401);
    db.store.findUnique.mockResolvedValue({ ...store, platform: "shopify" });
    expect((await send({})).status).toBe(401);
    expect(db.event.create).not.toHaveBeenCalled();
  });

  it("stores each lead under the account's user_srno, without custom fields", async () => {
    db.store.findUnique.mockResolvedValue(store);
    db.event.create.mockResolvedValue({ id: 1 });
    db.store.update.mockResolvedValue({});
    const res = await send([
      {
        ProspectID: "abc-1",
        ProspectAutoId: "42",
        Mobile: "+91-9000001234",
        mx_Pan: "ABCDE1234F",
      },
      { ProspectID: "abc-2", ProspectAutoId: "43" },
    ]);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ Status: "Success", StatusReason: "" });
    expect(db.event.create).toHaveBeenCalledTimes(2);
    const { data } = db.event.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: "1",
      storeId: 7,
      topic: "lead.create",
      resourceId: "abc-1",
      reference: "42",
    });
    const payload = decrypt(data.payloadEnc as string) ?? "";
    expect(payload).not.toContain("ABCDE1234F");
    expect(String(data.payloadEnc)).not.toContain("9000001234");
  });
});
