import { createHash } from "node:crypto";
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
    messageRule: { updateMany: fn(), findMany: fn() },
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
const { salesforceHttp, pollDue, setEvents } = await import("./service");
const { normalizeSalesforce } = await import("./events");

const INSTANCE = "acme.my.salesforce.com";
const ORG = "00D5g000000ORGAAA";
const USER = "0055g000000USRAAA";
const LOGIN = "login.salesforce.com";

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

const sfStore = (extra: Record<string, unknown> = {}) => ({
  id: 9,
  userSrno: "1",
  platform: "salesforce",
  shopDomain: `${INSTANCE}/${ORG}`,
  name: "Salesforce (a@acme.test)",
  status: "active",
  authType: "oauth",
  clientId: LOGIN,
  scopes: "api,refresh_token",
  accessTokenEnc: encrypt("sf-access"),
  refreshTokenEnc: encrypt("sf-refresh"),
  tokenExpiresAt: new Date(Date.now() + 10 * 60_000),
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
  db.store.findMany.mockImplementation(() => Promise.resolve([current]));
  db.store.update.mockImplementation(
    ({ data }: { data: Record<string, unknown> }) => {
      current = { ...current, ...data };
      return Promise.resolve(current);
    },
  );
  return () => current;
};

const DESCRIBE = {
  queryable: true,
  fields: [
    "Id",
    "CreatedDate",
    "SystemModstamp",
    "FirstName",
    "LastName",
    "MobilePhone",
    "Email",
    "Status",
  ].map((name) => ({ name })),
};

/** A fake Salesforce: answers by path, records every call. */
const fakeSalesforce = (answers: Record<string, unknown> = {}) => {
  const calls: { url: URL; body: URLSearchParams; auth: string }[] = [];
  const handler = (
    url: string,
    options: { body?: string; headers?: Record<string, string> } = {},
  ) => {
    const parsed = new URL(url);
    expect(parsed.hostname).toMatch(/\.salesforce\.com$/);
    calls.push({
      url: parsed,
      body: new URLSearchParams(options.body),
      auth: options.headers?.Authorization ?? "",
    });
    const key = Object.keys(answers).find((k) => parsed.pathname.endsWith(k));
    const answer = key === undefined ? {} : answers[key];
    return Promise.resolve({ status: 200, text: JSON.stringify(answer) });
  };
  return { calls, handler };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  clearAuthCache();
  db.activityLog.create.mockResolvedValue({});
  db.messageRule.updateMany.mockResolvedValue({ count: 0 });
  db.oauthState.deleteMany.mockResolvedValue({ count: 1 });
  db.oauthState.create.mockResolvedValue({});
  db.$transaction.mockImplementation((arg: unknown) =>
    typeof arg === "function"
      ? (arg as (tx: typeof db) => unknown)(db)
      : Promise.all(arg as unknown[]),
  );
});

describe("Salesforce records", () => {
  it("reads a lead as customer and record fields", () => {
    expect(
      normalizeSalesforce(
        "lead_created",
        {
          Id: "00Q5g00000AAAAAAAA",
          FirstName: "Asha",
          LastName: "Rao",
          MobilePhone: "+91 90000 01234",
          Status: "Open",
        },
        { name: null, shopDomain: `${INSTANCE}/${ORG}` },
      ),
    ).toMatchObject({
      customer: { name: "Asha Rao", first_name: "Asha" },
      record: { id: "00Q5g00000AAAAAAAA", status: "Open" },
    });
  });
});

describe("Sign in with Salesforce", () => {
  it("starts with PKCE at the chosen login host only", async () => {
    const res = await request(app)
      .post("/api/stores/salesforce/oauth/start")
      .set("Authorization", "Bearer owner-a")
      .send({
        environment: "custom",
        myDomain: "https://acme.my.salesforce.com/",
      });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const url = new URL(
      (res.body as { data: { authorizeUrl: string } }).data.authorizeUrl,
    );
    expect(url.hostname).toBe("acme.my.salesforce.com");
    const { data } = db.oauthState.create.mock.calls[0]?.[0] as {
      data: { codeEnc: string; userSrno: string; shopDomain: string };
    };
    expect(data).toMatchObject({
      userSrno: "1",
      shopDomain: "acme.my.salesforce.com",
    });
    const { verifier } = JSON.parse(decrypt(data.codeEnc) ?? "{}") as {
      verifier: string;
    };
    expect(url.searchParams.get("code_challenge")).toBe(
      createHash("sha256").update(verifier).digest("base64url"),
    );
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");

    for (const myDomain of [
      "evil.example.com",
      "acme.salesforce.com.evil.test",
    ]) {
      const bad = await request(app)
        .post("/api/stores/salesforce/oauth/start")
        .set("Authorization", "Bearer owner-a")
        .send({ environment: "custom", myDomain });
      expect(bad.status, myDomain).toBe(400);
    }
  });

  it("parks the code with the verifier and passes on refusals safely", async () => {
    db.oauthState.findFirst.mockResolvedValue({
      stateHash: "h",
      pendingId: null,
      codeEnc: encrypt(JSON.stringify({ verifier: "v1" })),
    });
    db.oauthState.updateMany.mockResolvedValue({ count: 1 });
    const back = await request(app).get(
      "/oauth/salesforce/callback?state=s1&code=c1",
    );
    expect(back.headers.location).toMatch(/salesforce_pending=/);
    const { data } = db.oauthState.updateMany.mock.calls[0]?.[0] as {
      data: { codeEnc: string };
    };
    expect(JSON.parse(decrypt(data.codeEnc) ?? "{}")).toEqual({
      code: "c1",
      verifier: "v1",
    });

    const denied = await request(app).get(
      "/oauth/salesforce/callback?error=access_denied&error_description=<script>x</script>",
    );
    const location = new URL(denied.headers.location as string);
    expect(location.searchParams.get("salesforce_error")).toBe("denied");
    expect(
      location.searchParams.get("salesforce_error_description"),
    ).not.toMatch(/[<>]/);
  });

  it("completes only for the account that started it, and saves tokens encrypted", async () => {
    db.oauthState.findFirst.mockResolvedValue(null);
    const other = await request(app)
      .post("/api/stores/salesforce/oauth/complete")
      .set("Authorization", "Bearer owner-b")
      .send({ pendingId: "p1" });
    expect(other.status).toBe(400);
    expect(db.oauthState.findFirst).toHaveBeenLastCalledWith({
      where: expect.objectContaining({
        pendingId: "p1",
        userSrno: "2",
        platform: "salesforce",
      }) as object,
    });

    db.oauthState.findFirst.mockResolvedValue({
      stateHash: "h",
      pendingId: "p1",
      shopDomain: LOGIN,
      codeEnc: encrypt(JSON.stringify({ code: "c1", verifier: "v1" })),
    });
    const { calls, handler } = fakeSalesforce({
      "/services/oauth2/token": {
        access_token: "sf-access",
        refresh_token: "sf-refresh",
        instance_url: `https://${INSTANCE}`,
        id: `https://${LOGIN}/id/${ORG}/${USER}`,
        scope: "api refresh_token",
      },
      [`/id/${ORG}/${USER}`]: { username: "a@acme.test", email: "a@acme.test" },
      "/services/data/": [{ version: "60.0" }],
      "/limits": {},
    });
    vi.spyOn(salesforceHttp, "request").mockImplementation(handler);
    db.store.findUnique.mockResolvedValue(null);
    db.store.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve(remember(sfStore(data))()),
    );
    const res = await request(app)
      .post("/api/stores/salesforce/oauth/complete")
      .set("Authorization", "Bearer owner-a")
      .send({ pendingId: "p1" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { data } = db.store.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: "1",
      platform: "salesforce",
      shopDomain: `${INSTANCE}/${ORG}`,
      clientId: LOGIN,
    });
    expect(decrypt(data.refreshTokenEnc as string)).toBe("sf-refresh");
    expect(JSON.stringify(res.body)).not.toMatch(/sf-access|sf-refresh/);
    expect(Object.fromEntries(calls[0]?.body ?? [])).toMatchObject({
      grant_type: "authorization_code",
      code_verifier: "v1",
    });
  });

  it("refuses an org held by another account and untrusted instance hosts", async () => {
    const token = (instance: string) => ({
      "/services/oauth2/token": {
        access_token: "sf-access",
        refresh_token: "sf-refresh",
        instance_url: instance,
        id: `https://${LOGIN}/id/${ORG}/${USER}`,
      },
      [`/id/${ORG}/${USER}`]: { username: "a@acme.test" },
    });
    const park = () =>
      db.oauthState.findFirst.mockResolvedValue({
        stateHash: "h",
        pendingId: "p1",
        shopDomain: LOGIN,
        codeEnc: encrypt(JSON.stringify({ code: "c1", verifier: "v1" })),
      });
    const complete = () =>
      request(app)
        .post("/api/stores/salesforce/oauth/complete")
        .set("Authorization", "Bearer owner-a")
        .send({ pendingId: "p1" });

    park();
    vi.spyOn(salesforceHttp, "request").mockImplementation(
      fakeSalesforce(token("https://evil.example.com")).handler,
    );
    expect((await complete()).status).toBe(502);

    park();
    vi.spyOn(salesforceHttp, "request").mockImplementation(
      fakeSalesforce(token(`https://${INSTANCE}`)).handler,
    );
    db.store.findUnique.mockResolvedValue(sfStore({ userSrno: "2" }));
    expect((await complete()).status).toBe(409);
    expect(db.store.create).not.toHaveBeenCalled();
  });
});

describe("Polling", () => {
  const lead = (id: string, created: string, modified: string) => ({
    attributes: { type: "Lead" },
    Id: id,
    CreatedDate: created,
    SystemModstamp: modified,
    FirstName: "Asha",
    MobilePhone: "+919000001234",
  });

  it("switching events on starts from now and checks the object can be read", async () => {
    const current = remember(sfStore());
    vi.spyOn(salesforceHttp, "request").mockImplementation(
      fakeSalesforce({ "/sobjects/Lead/describe": DESCRIBE }).handler,
    );
    await setEvents(current() as never, ["lead_created", "lead_updated"]);
    const state = current().webhookStatus as {
      watermarks: Record<string, number>;
      registered: string[];
    };
    expect(current().enabledEvents).toEqual(["lead_created", "lead_updated"]);
    expect(state.registered).toEqual(["Lead.create", "Lead.update"]);
    expect(Date.now() - (state.watermarks.Lead ?? 0)).toBeLessThan(5000);
  });

  it("queues new and changed records since switching on, under the right account", async () => {
    const start = Date.parse("2026-12-09T10:00:00Z");
    const current = remember(
      sfStore({
        enabledEvents: ["lead_created", "lead_updated"],
        webhookStatus: {
          watermarks: { Lead: start },
          startedAt: { Lead: start },
          nextPollAt: 0,
        },
      }),
    );
    const { calls, handler } = fakeSalesforce({
      "/sobjects/Lead/describe": DESCRIBE,
      "/query": {
        records: [
          // Created before switching on: never sent.
          lead(
            "00Q5g00000OLDAAAAA",
            "2026-12-01T00:00:00.000+0000",
            "2026-12-01T00:00:01.000+0000",
          ),
          lead(
            "00Q5g00000NEWAAAAA",
            "2026-12-09T10:05:00.000+0000",
            "2026-12-09T10:05:00.000+0000",
          ),
          lead(
            "00Q5g00000CHGAAAAA",
            "2026-12-09T10:01:00.000+0000",
            "2026-12-09T10:09:00.000+0000",
          ),
        ],
      },
    });
    vi.spyOn(salesforceHttp, "request").mockImplementation(handler);
    db.event.create.mockResolvedValue({ id: 1 });
    await pollDue();

    const query = calls.find((c) => c.url.pathname.endsWith("/query"));
    expect(query?.url.hostname).toBe(INSTANCE);
    expect(query?.auth).toBe("Bearer sf-access");
    const stored = db.event.create.mock.calls.map(
      (c) => (c[0] as { data: Record<string, unknown> }).data,
    );
    expect(
      stored.map((d) => `${d.topic as string} ${d.resourceId as string}`),
    ).toEqual([
      "Lead.create 00Q5g00000NEWAAAAA",
      "Lead.create 00Q5g00000CHGAAAAA",
      "Lead.update 00Q5g00000CHGAAAAA",
    ]);
    expect(stored.every((d) => d.userSrno === "1" && d.storeId === 9)).toBe(
      true,
    );
    // Only the fields asked for are kept.
    expect(
      JSON.parse(decrypt(stored[0]?.payloadEnc as string) ?? "{}"),
    ).not.toHaveProperty("attributes");
    const state = current().webhookStatus as {
      watermarks: Record<string, number>;
    };
    expect(state.watermarks.Lead).toBe(Date.parse("2026-12-09T10:09:00Z"));
  });

  it("a revoked refresh token marks the connection for reconnecting", async () => {
    const current = remember(
      sfStore({
        tokenExpiresAt: new Date(0),
        enabledEvents: ["lead_created"],
        webhookStatus: { watermarks: { Lead: 1 }, startedAt: { Lead: 1 } },
      }),
    );
    vi.spyOn(salesforceHttp, "request").mockImplementation(
      fakeSalesforce({ "/services/oauth2/token": { error: "invalid_grant" } })
        .handler,
    );
    await pollDue();
    expect(current().status).toBe("reauth_required");
    expect(db.event.create).not.toHaveBeenCalled();
  });
});
