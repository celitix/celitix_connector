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
    oauthState: {
      deleteMany: fn(),
      create: fn(),
      findFirst: fn(),
      updateMany: fn(),
    },
    $transaction: fn(),
  };
});
vi.mock("../../lib/prisma", () => ({ prisma: db }));
vi.mock("../events/worker", () => ({ drainSoon: vi.fn() }));

const { app } = await import("../../app");
const { clearAuthCache } = await import("../../middleware/panelAuth");
const { decrypt, encrypt } = await import("../../lib/crypto");
const { zohoHttp } = await import("./client");
const { channelId } = await import("./crm.service");
const { CRM_EVENTS, normalizeDesk, readDeskPayload } = await import("./events");

const KEYS = {
  region: "in",
  clientId: "1000.TESTCLIENTID",
  clientSecret: "test_client_secret_000",
  code: "1000.test_grant_code",
};
const TOKEN = "channel-token-000";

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

/** A fake Zoho accounts server, CRM API and Desk API. */
const fakeZoho = () => {
  const zoho = {
    calls: [] as string[],
    hosts: new Set<string>(),
    channels: new Map<string, Record<string, unknown>>(),
    deskHooks: new Map<string, Record<string, unknown>>(),
    tokenError: null as string | null,
    orgs: [{ id: "60001234", companyName: "Acme Support" }],
  };
  const handler = (
    url: string,
    options: { method?: string; body?: string } = {},
  ) => {
    const method = options.method ?? "GET";
    const { host, pathname, searchParams } = new URL(url);
    zoho.calls.push(`${method} ${host}${pathname}`);
    zoho.hosts.add(host);
    const reply = (data: unknown, status = 200) =>
      Promise.resolve({ status, text: JSON.stringify(data) });
    if (pathname === "/oauth/v2/token") {
      if (zoho.tokenError) return reply({ error: zoho.tokenError });
      const first =
        new URLSearchParams(options.body).get("grant_type") ===
        "authorization_code";
      return reply({
        access_token: "access-1",
        expires_in: 3600,
        ...(first ? { refresh_token: "refresh-1" } : {}),
      });
    }
    if (pathname === "/oauth/v2/token/revoke") return reply({});
    if (pathname.endsWith("/actions/watch")) {
      if (method === "DELETE")
        zoho.channels.delete(searchParams.get("channel_ids") ?? "");
      else {
        const body = JSON.parse(options.body ?? "{}") as {
          watch: Record<string, unknown>[];
        };
        const [item] = body.watch;
        if (item) zoho.channels.set(String(item.channel_id), item);
      }
      return reply({ watch: [{ status: "success", code: "SUCCESS" }] });
    }
    if (pathname.endsWith("/Leads"))
      return Promise.resolve({ status: 204, text: "" });
    if (pathname.includes("/Deals/"))
      return reply({
        data: [
          {
            Deal_Name: "Big order",
            Stage: "Won",
            Contact_Name: { id: "77", name: "Ravi" },
          },
        ],
      });
    if (pathname.includes("/crm/v8/"))
      return reply({
        data: [
          {
            First_Name: "Asha",
            Mobile: "9000001234",
            Lead_Status: "New",
            PAN: "ABCDE1234F",
          },
        ],
      });
    if (pathname === "/api/v1/organizations") return reply({ data: zoho.orgs });
    if (pathname === "/api/v1/webhooks" && method === "POST") {
      zoho.deskHooks.set(
        "555",
        JSON.parse(options.body ?? "{}") as Record<string, unknown>,
      );
      return reply({ id: "555" });
    }
    if (pathname.startsWith("/api/v1/webhooks")) return reply({ data: [] });
    return reply({}, 404);
  };
  return { zoho, handler };
};

const crmStore = (extra: Record<string, unknown> = {}) => ({
  id: 7,
  userSrno: "1",
  platform: "zoho",
  shopDomain: "www.zohoapis.in/abcd1234",
  name: "Zoho Sales",
  status: "active",
  authType: "self_client",
  clientId: KEYS.clientId,
  clientSecretEnc: encrypt(KEYS.clientSecret),
  refreshTokenEnc: encrypt("refresh-1"),
  accessTokenEnc: encrypt("access-1"),
  tokenExpiresAt: new Date(Date.now() + 3_600_000),
  webhookSecretEnc: encrypt(TOKEN),
  webhookStatus: null,
  enabledEvents: [],
  createdAt: new Date(),
  connectedAt: new Date(),
  lastWebhookAt: null,
  ...extra,
});

const deskStore = (extra: Record<string, unknown> = {}) =>
  crmStore({
    platform: "zohodesk",
    shopDomain: "desk.zoho.in/60001234",
    name: "Acme Support",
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
  db.oauthState.deleteMany.mockResolvedValue({ count: 1 });
  db.$transaction.mockImplementation((arg: unknown) =>
    typeof arg === "function"
      ? (arg as (tx: typeof db) => unknown)(db)
      : Promise.all(arg as unknown[]),
  );
});

describe("Zoho CRM connect", () => {
  const connect = (extra: Record<string, unknown> = {}) =>
    request(app)
      .post("/api/stores/zoho/connect")
      .set("Authorization", "Bearer owner-a")
      .send({ name: "Zoho Sales", ...KEYS, ...extra });

  it("refuses bad input without calling Zoho, and a rejected code is a 400", async () => {
    const { zoho, handler } = fakeZoho();
    vi.spyOn(zohoHttp, "request").mockImplementation(handler);
    db.store.findUnique.mockResolvedValue(null);
    for (const body of [
      { region: "evil" },
      { region: "__proto__" },
      { code: "x" },
      { clientSecret: "" },
    ]) {
      expect((await connect(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(zoho.calls).toEqual([]);
    zoho.tokenError = "invalid_code";
    const res = await connect();
    expect(res.status).toBe(400);
    expect((res.body as { message: string }).message).toContain("invalid_code");
    expect(db.store.create).not.toHaveBeenCalled();
  });

  it("refuses a client connected to another account before spending the code", async () => {
    const { zoho, handler } = fakeZoho();
    vi.spyOn(zohoHttp, "request").mockImplementation(handler);
    db.store.findUnique.mockResolvedValue(
      crmStore({ userSrno: "2", status: "active" }),
    );
    expect((await connect()).status).toBe(409);
    expect(zoho.calls).toEqual([]);
  });

  it("saves the tokens encrypted under the account, never showing them", async () => {
    const { zoho, handler } = fakeZoho();
    vi.spyOn(zohoHttp, "request").mockImplementation(handler);
    db.store.findUnique.mockResolvedValue(null);
    db.store.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve(remember(crmStore(data))()),
    );
    const res = await connect();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { data } = db.store.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: "1",
      platform: "zoho",
      authType: "self_client",
      name: "Zoho Sales",
    });
    expect(String(data.shopDomain)).toMatch(/^www\.zohoapis\.in\/[0-9a-f]{8}$/);
    expect(decrypt(data.clientSecretEnc as string)).toBe(KEYS.clientSecret);
    expect(decrypt(data.refreshTokenEnc as string)).toBe("refresh-1");
    expect(
      (decrypt(data.webhookSecretEnc as string) ?? "").length,
    ).toBeLessThanOrEqual(50);
    const shown = JSON.stringify([res.body, data]);
    for (const secret of [KEYS.clientSecret, "access-1", "refresh-1"])
      expect(shown).not.toContain(secret);
    // Only Zoho's own hosts for the chosen data centre.
    expect([...zoho.hosts].sort()).toEqual([
      "accounts.zoho.in",
      "www.zohoapis.in",
    ]);
  });
});

describe("Zoho CRM channels and notifications", () => {
  it("subscribes one channel per event with the account's token, and removes it", async () => {
    const { zoho, handler } = fakeZoho();
    vi.spyOn(zohoHttp, "request").mockImplementation(handler);
    remember(crmStore());
    const put = (events: string[]) =>
      request(app)
        .put("/api/v1/integrations/connections/7/events")
        .set("Authorization", "Bearer owner-a")
        .send({ enabled_events: events });
    expect((await put(["lead_created"])).status).toBe(200);
    const lead = CRM_EVENTS.find((e) => e.event === "lead_created");
    const channel = zoho.channels.get(channelId({ id: 7 }, lead!));
    expect(channel).toMatchObject({
      events: ["Leads.create"],
      notify_url: "https://hooks.example.com/webhooks/zoho/7",
      token: TOKEN,
    });
    expect(db.store.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { enabledEvents: ["lead_created"] } }),
    );
    expect((await put([])).status).toBe(200);
    expect(zoho.channels.size).toBe(0);
  });

  const lead = CRM_EVENTS.find((e) => e.event === "lead_created")!;
  const deal = CRM_EVENTS.find((e) => e.event === "deal_created")!;
  const notify = (body: Record<string, unknown>) =>
    request(app)
      .post("/webhooks/zoho/7")
      .set("Content-Type", "application/json")
      .send(JSON.stringify(body));

  it("rejects a wrong token, another platform's store or an inactive one", async () => {
    const { zoho, handler } = fakeZoho();
    vi.spyOn(zohoHttp, "request").mockImplementation(handler);
    const body = {
      token: TOKEN,
      module: "Leads",
      operation: "insert",
      ids: ["1"],
      channel_id: channelId({ id: 7 }, lead),
    };
    db.store.findUnique.mockResolvedValue(crmStore());
    expect((await notify({ ...body, token: "wrong" })).status).toBe(401);
    db.store.findUnique.mockResolvedValue(crmStore({ platform: "zohodesk" }));
    expect((await notify(body)).status).toBe(401);
    db.store.findUnique.mockResolvedValue(crmStore({ status: "disconnected" }));
    expect((await notify(body)).status).toBe(401);
    expect(zoho.calls).toEqual([]);
    expect(db.event.create).not.toHaveBeenCalled();
  });

  it("reads each record, keeps only known fields, and ignores other channels", async () => {
    const { zoho, handler } = fakeZoho();
    vi.spyOn(zohoHttp, "request").mockImplementation(handler);
    remember(crmStore());
    db.event.create.mockResolvedValue({ id: 1 });
    // Another account's channel number is acknowledged and ignored.
    const other = await notify({
      token: TOKEN,
      module: "Leads",
      operation: "insert",
      ids: ["1"],
      channel_id: channelId({ id: 8 }, lead),
    });
    expect(other.status).toBe(200);
    expect(db.event.create).not.toHaveBeenCalled();

    const res = await notify({
      token: TOKEN,
      module: "Deals",
      operation: "insert",
      ids: ["42", "../../evil", "43"],
      channel_id: channelId({ id: 7 }, deal),
      server_time: 1765700000000,
    });
    expect(res.status).toBe(200);
    expect(db.event.create).toHaveBeenCalledTimes(2);
    expect(zoho.calls).not.toContainEqual(expect.stringContaining("evil"));
    const { data } = db.event.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: "1",
      storeId: 7,
      topic: "Deals.create",
      resourceId: "42",
    });
    const payload = JSON.parse(
      decrypt(data.payloadEnc as string) ?? "{}",
    ) as Record<string, unknown>;
    // The deal's contact supplies the phone number; unknown fields are dropped.
    expect(payload).toMatchObject({
      id: "42",
      Deal_Name: "Big order",
      First_Name: "Asha",
      Mobile: "9000001234",
    });
    expect(JSON.stringify(payload)).not.toContain("ABCDE1234F");
  });
});

describe("Zoho Desk", () => {
  it("keeps only the ticket fields it uses", () => {
    const payload = readDeskPayload({
      id: "1",
      ticketNumber: "245",
      status: "Closed",
      customFields: { pan: "ABCDE1234F" },
      contact: { firstName: "Asha", mobile: "9000001234", secret: "x" },
    });
    expect(JSON.stringify(payload)).not.toContain("ABCDE1234F");
    expect(
      normalizeDesk("ticket_closed", payload, { name: null, shopDomain: "d" }),
    ).toMatchObject({
      customer: { first_name: "Asha", phone: "9000001234" },
      ticket: { number: "245", status: "Closed" },
    });
  });

  const deliver = (body: unknown, key = TOKEN) =>
    request(app)
      .post(`/webhooks/zohodesk/7?key=${encodeURIComponent(key)}`)
      .set("Content-Type", "application/json")
      .send(JSON.stringify(body));

  it("answers Desk's address check and rejects a wrong key", async () => {
    expect((await request(app).get("/webhooks/zohodesk/7")).status).toBe(200);
    db.store.findUnique.mockResolvedValue(deskStore());
    expect((await deliver([], "wrong")).status).toBe(401);
    db.store.findUnique.mockResolvedValue(crmStore());
    expect((await deliver([])).status).toBe(401);
    expect(db.event.create).not.toHaveBeenCalled();
  });

  it("stores the account's events and skips another organization's", async () => {
    remember(deskStore());
    db.event.create.mockResolvedValue({ id: 1 });
    const res = await deliver([
      {
        eventType: "Ticket_Add",
        orgId: "60001234",
        eventTime: "1",
        payload: { id: "9", ticketNumber: "245", phone: "9000001234" },
      },
      {
        eventType: "Ticket_Add",
        orgId: "99999999",
        eventTime: "2",
        payload: { id: "10" },
      },
      { eventType: "Account_Delete", payload: { id: "11" } },
    ]);
    expect(res.status).toBe(200);
    expect(db.event.create).toHaveBeenCalledTimes(1);
    const { data } = db.event.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: "1",
      storeId: 7,
      topic: "Ticket_Add",
      resourceId: "9",
      reference: "245",
    });
  });

  it("creates one webhook carrying the account key for the chosen events", async () => {
    const { zoho, handler } = fakeZoho();
    vi.spyOn(zohoHttp, "request").mockImplementation(handler);
    remember(deskStore());
    const res = await request(app)
      .put("/api/v1/integrations/connections/7/events")
      .set("Authorization", "Bearer owner-a")
      .send({ enabled_events: ["ticket_created", "ticket_closed"] });
    expect(res.status).toBe(200);
    const hook = zoho.deskHooks.get("555");
    expect(hook?.subscriptions).toEqual({
      Ticket_Add: null,
      Ticket_Update: null,
    });
    expect(String(hook?.url)).toBe(
      `https://hooks.example.com/webhooks/zohodesk/7?key=${TOKEN}`,
    );
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
  });
});

describe("Sign in with Zoho", () => {
  it("parks the code for the account that started, and routes Desk to its screen", async () => {
    db.oauthState.create.mockResolvedValue({});
    const start = await request(app)
      .post("/api/stores/zohodesk/oauth/start")
      .set("Authorization", "Bearer owner-a")
      .send({ region: "in", orgId: "60001234" });
    expect(start.status).toBe(200);
    const url = new URL(
      (start.body as { data: { authorizeUrl: string } }).data.authorizeUrl,
    );
    expect(url.host).toBe("accounts.zoho.in");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://hooks.example.com/oauth/zoho/callback",
    );
    expect(url.searchParams.get("scope")).toContain("Desk.webhooks.CREATE");
    expect(db.oauthState.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userSrno: "1",
        platform: "zohodesk",
        shopDomain: "in:60001234",
      }) as object,
    });
    // The raw state is never stored, only its hash.
    const { data: saved } = db.oauthState.create.mock.calls[0]?.[0] as {
      data: { stateHash: string };
    };
    expect(saved.stateHash).not.toBe(url.searchParams.get("state"));
    expect(
      (
        await request(app)
          .post("/api/stores/zohodesk/oauth/start")
          .set("Authorization", "Bearer owner-a")
          .send({ region: "in", orgId: "abc" })
      ).status,
    ).toBe(400);

    db.oauthState.findFirst.mockResolvedValue({
      stateHash: "h",
      platform: "zohodesk",
      shopDomain: "in:60001234",
    });
    db.oauthState.updateMany.mockResolvedValue({ count: 1 });
    const back = await request(app).get(
      "/oauth/zoho/callback?state=s1&code=c1&location=eu",
    );
    expect(back.status).toBe(302);
    expect(back.headers.location).toMatch(
      /\/integrations\/connection-status\?zohodesk_pending=/,
    );
    const { data } = db.oauthState.updateMany.mock.calls[0]?.[0] as {
      data: { codeEnc: string };
    };
    // Zoho said the account lives in the EU data centre.
    expect(JSON.parse(decrypt(data.codeEnc) ?? "{}")).toEqual({
      code: "c1",
      region: "eu",
      detail: "60001234",
    });
  });

  it("refuses a denied or unknown sign-in, and another account's pending code", async () => {
    db.oauthState.findFirst.mockResolvedValue(null);
    const back = await request(app).get(
      "/oauth/zoho/callback?state=s1&code=c1",
    );
    expect(back.headers.location).toMatch(/zoho_error=expired/);
    expect(db.oauthState.updateMany).not.toHaveBeenCalled();

    const res = await request(app)
      .post("/api/stores/zoho/oauth/complete")
      .set("Authorization", "Bearer owner-b")
      .send({ pendingId: "p1" });
    expect(res.status).toBe(400);
    expect(db.oauthState.findFirst).toHaveBeenLastCalledWith({
      where: expect.objectContaining({
        pendingId: "p1",
        userSrno: "2",
        platform: "zoho",
      }) as object,
    });
  });
});

describe("Tenancy", () => {
  it("never acts on another account's Zoho connection", async () => {
    const { zoho, handler } = fakeZoho();
    vi.spyOn(zohoHttp, "request").mockImplementation(handler);
    db.store.findFirst.mockResolvedValue(null);
    const res = await request(app)
      .post("/api/stores/7/verify")
      .set("Authorization", "Bearer owner-b");
    expect(res.status).toBe(404);
    expect(db.store.findFirst).toHaveBeenCalledWith({
      where: { id: 7, userSrno: "2" },
    });
    expect(zoho.calls).toEqual([]);
  });

  it("disconnects: removes channels, revokes the grant and forgets the secrets", async () => {
    const { zoho, handler } = fakeZoho();
    vi.spyOn(zohoHttp, "request").mockImplementation(handler);
    const live = Date.now() + 86_400_000;
    const current = remember(
      crmStore({
        webhookStatus: {
          registered: ["Leads.create"],
          failed: [],
          expiry: { "Leads.create": live },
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
    expect(zoho.calls).toContainEqual(
      expect.stringMatching(
        /^DELETE www\.zohoapis\.in\/crm\/v8\/actions\/watch/,
      ),
    );
    expect(zoho.calls).toContain("POST accounts.zoho.in/oauth/v2/token/revoke");
    expect(current()).toMatchObject({
      status: "disconnected",
      clientSecretEnc: null,
      accessTokenEnc: null,
      refreshTokenEnc: null,
      webhookSecretEnc: null,
    });
  });
});
