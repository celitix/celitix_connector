import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

type Row = Record<string, unknown>;

const db = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    store: {
      findUnique: fn(),
      findUniqueOrThrow: fn(),
      findFirst: fn(),
      findMany: fn(),
      update: fn(),
      create: fn(),
      delete: fn(),
    },
    googleRow: {
      findMany: fn(),
      createMany: fn(),
      updateMany: fn(),
      deleteMany: fn(),
    },
    event: { createMany: fn() },
    oauthState: {
      create: fn(),
      deleteMany: fn(),
      updateMany: fn(),
      findFirst: fn(),
    },
    activityLog: { create: fn() },
    messageRule: { findMany: fn(), updateMany: fn() },
    $transaction: fn(),
  };
});
vi.mock("../../lib/prisma", () => ({ prisma: db }));
vi.mock("../events/worker", () => ({ drainSoon: vi.fn() }));

const { app } = await import("../../app");
const { clearAuthCache } = await import("../../middleware/panelAuth");
const { decrypt, encrypt } = await import("../../lib/crypto");
const { googleFields, normalizeGoogle } = await import("./events");
const { columnIndex, columnLetter, googleHttp, settled } =
  await import("./service");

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

const FILE = "sheetFile123456";
const SHEETS_MIME = "application/vnd.google-apps.spreadsheet";
const auth = (r: request.Test) => r.set("Authorization", "Bearer owner-a");

/** A Google ID token as Google's token endpoint returns it (claims only are read). */
const idToken = (claims: Row) =>
  [
    Buffer.from('{"alg":"RS256"}').toString("base64url"),
    Buffer.from(JSON.stringify(claims)).toString("base64url"),
    "sig",
  ].join(".");

// ---- a fake database: one connection, its rows and its events ----
let current: Row;
const rows = new Map<string, Row>();
const events: Row[] = [];

const baseStore = (): Row => ({
  id: 7,
  userSrno: "1",
  platform: "googlesheets",
  shopDomain: "google/googlesheets/abc",
  name: "Google Sheets",
  email: "owner@example.com",
  currency: null,
  timezone: null,
  authType: "oauth",
  clientId: "google-sub-1",
  clientSecretEnc: null,
  accessTokenEnc: encrypt("at-1"),
  refreshTokenEnc: encrypt("rt-1"),
  webhookSecretEnc: null,
  tokenExpiresAt: new Date(Date.now() + 3600_000),
  refreshExpiresAt: null,
  scopes: "openid,email,https://www.googleapis.com/auth/drive.file",
  status: "active",
  webhookStatus: { registered: [], failed: [], source: null },
  lastWebhookAt: null,
  enabledEvents: [],
  connectedAt: new Date(),
  createdAt: new Date(),
  updatedAt: new Date(),
});

const fakeDb = () => {
  current = baseStore();
  rows.clear();
  events.length = 0;
  const copy = () => Promise.resolve({ ...current });
  const owns = (where: Row) =>
    (where.id === undefined || where.id === current.id) &&
    (where.userSrno === undefined || where.userSrno === current.userSrno);
  db.store.findUniqueOrThrow.mockImplementation(copy);
  db.store.findFirst.mockImplementation(({ where }: { where: Row }) =>
    owns(where) && where.platform === undefined
      ? copy()
      : Promise.resolve(null),
  );
  db.store.findUnique.mockImplementation(({ where }: { where: Row }) =>
    where.id === current.id || where.shopDomain === current.shopDomain
      ? copy()
      : Promise.resolve(null),
  );
  db.store.findMany.mockResolvedValue([]);
  db.store.update.mockImplementation(({ data }: { data: Row }) => {
    current = { ...current, ...data };
    return copy();
  });
  db.googleRow.findMany.mockImplementation(() =>
    Promise.resolve([...rows.values()]),
  );
  db.googleRow.createMany.mockImplementation(({ data }: { data: Row[] }) => {
    let count = 0;
    for (const r of data) {
      expect(r.userSrno).toBe(current.userSrno);
      if (rows.has(r.rowId as string)) continue;
      rows.set(r.rowId as string, { version: 0, ...r });
      count += 1;
    }
    return Promise.resolve({ count });
  });
  db.googleRow.updateMany.mockImplementation(
    ({ where, data }: { where: Row; data: Row }) => {
      const row = rows.get(where.rowId as string);
      if (row) rows.set(where.rowId as string, { ...row, ...data });
      return Promise.resolve({ count: row ? 1 : 0 });
    },
  );
  db.googleRow.deleteMany.mockImplementation(() => {
    rows.clear();
    return Promise.resolve({ count: 0 });
  });
  db.event.createMany.mockImplementation(({ data }: { data: Row[] }) => {
    let count = 0;
    for (const e of data) {
      if (events.some((x) => x.webhookId === e.webhookId)) continue;
      events.push(e);
      count += 1;
    }
    return Promise.resolve({ count });
  });
  db.messageRule.findMany.mockResolvedValue([]);
  db.messageRule.updateMany.mockResolvedValue({ count: 0 });
};

// ---- a fake Google ----
const sheet = {
  values: [
    ["Lead ID", "Name", "Phone"],
    ["L1", "Asha", "+919000000001"],
    ["L2", "Ravi", "+919000000002"],
  ] as string[][],
};
const hosts: string[] = [];

const fakeGoogle = () => {
  hosts.length = 0;
  sheet.values = [
    ["Lead ID", "Name", "Phone"],
    ["L1", "Asha", "+919000000001"],
    ["L2", "Ravi", "+919000000002"],
  ];
  return vi
    .spyOn(googleHttp, "request")
    .mockImplementation(
      (url: string, options: { method?: string; headers?: Row } = {}) => {
        const { host, pathname } = new URL(url);
        hosts.push(host);
        const reply = (data: unknown) =>
          Promise.resolve({ status: 200, text: JSON.stringify(data) });
        if (host === "oauth2.googleapis.com") return reply({});
        expect(options.headers?.Authorization).toBe("Bearer at-1");
        if (pathname === `/drive/v3/files/${FILE}`)
          return reply({ id: FILE, name: "Leads", mimeType: SHEETS_MIME });
        if (pathname === `/drive/v3/files/${FILE}/watch`)
          return reply({
            resourceId: "res-1",
            expiration: String(Date.now() + 86_400_000),
          });
        if (pathname === `/v4/spreadsheets/${FILE}`)
          return reply({
            properties: { title: "Leads" },
            sheets: [{ properties: { sheetId: 0, title: "Sheet1", index: 0 } }],
          });
        if (pathname.startsWith(`/v4/spreadsheets/${FILE}/values/`)) {
          const range = decodeURIComponent(pathname.split("/values/")[1] ?? "");
          const values = range.endsWith("!1:1")
            ? sheet.values.slice(0, 1)
            : range.includes("!A2:")
              ? sheet.values.slice(1)
              : sheet.values;
          return reply({ values });
        }
        return Promise.resolve({ status: 404, text: "{}" });
      },
    );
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
  fakeDb();
});

describe("Google events", () => {
  it("names sheet columns by letter and back", () => {
    expect([0, 25, 26, 701].map(columnLetter)).toEqual(["A", "Z", "AA", "ZZ"]);
    expect(["A", "Z", "AA", "ZZ"].map(columnIndex)).toEqual([0, 25, 26, 701]);
  });

  it("offers the connected columns as fields", () => {
    const store = {
      platform: "googleforms",
      webhookStatus: {
        source: {
          fileId: FILE,
          columns: [{ key: "1a2b", name: "Your name" }],
        },
      },
    };
    const paths = googleFields(store, {
      event: "response_submitted",
    } as never).map((f) => f.path);
    expect(paths).toContain("response.q_1a2b");
    expect(paths).toContain("response.submitted_at");
  });

  it("finds the name, email and phone of a row", () => {
    const out = normalizeGoogle("googlesheets")(
      "row_ready",
      {
        id: "L1",
        phone: "+91 90000 00001",
        columns: [
          { key: "B", name: "Full Name", value: "Asha Rao" },
          { key: "C", name: "Email", value: "asha@example.com" },
        ],
      },
      { name: "Leads", shopDomain: "docs.google.com/x" },
    );
    expect(out).toMatchObject({
      customer: {
        name: "Asha Rao",
        first_name: "Asha",
        phone: "+919000000001",
        email: "asha@example.com",
      },
      row: { id: "L1", B: "Asha Rao" },
    });
  });
});

describe("Sign in with Google", () => {
  it("starts with PKCE and a state tied to the account", async () => {
    const res = await auth(
      request(app).post("/api/stores/google/oauth/start"),
    ).send({ platform: "googlesheets" });
    expect(res.status).toBe(200);
    const url = new URL(
      (res.body as { data: { authorizeUrl: string } }).data.authorizeUrl,
    );
    expect(url.host).toBe("accounts.google.com");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toContain("drive.file");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://hooks.example.com/oauth/google/callback",
    );
    expect(db.oauthState.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userSrno: "1",
        platform: "google",
        shopDomain: "googlesheets:new",
      }) as unknown,
    });
  });

  it("refuses an unknown product and a missing login", async () => {
    expect(
      (
        await auth(request(app).post("/api/stores/google/oauth/start")).send({
          platform: "gmail",
        })
      ).status,
    ).toBe(400);
    expect(
      (await request(app).post("/api/stores/google/oauth/start")).status,
    ).toBe(401);
  });

  it("parks the code from Google's redirect and sends the browser to the panel", async () => {
    db.oauthState.updateMany.mockResolvedValue({ count: 1 });
    const res = await request(app).get(
      "/oauth/google/callback?state=s1&code=c1",
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(
      /^http:\/\/localhost:5173\/integrations\/connection-status\?google_pending=/,
    );
    const { data } = db.oauthState.updateMany.mock.calls[0]?.[0] as {
      data: { codeEnc: string };
    };
    // The code is stored encrypted only.
    expect(data.codeEnc).not.toContain("c1");
    expect(decrypt(data.codeEnc)).toContain('"code":"c1"');

    const denied = await request(app).get(
      "/oauth/google/callback?error=access_denied&state=s1",
    );
    expect(denied.headers.location).toContain("google_error=denied");
  });

  it("completes only for the account that started it, storing tokens encrypted", async () => {
    db.oauthState.findFirst.mockResolvedValue({
      stateHash: "h",
      userSrno: "1",
      platform: "google",
      shopDomain: "googlesheets:new",
      pendingId: "p1",
      codeEnc: encrypt(JSON.stringify({ code: "c1", verifier: "v1" })),
    });
    db.oauthState.deleteMany.mockResolvedValue({ count: 1 });
    db.store.create.mockImplementation(({ data }: { data: Row }) =>
      Promise.resolve({ ...baseStore(), ...data, id: 9 }),
    );
    const sent: string[] = [];
    vi.spyOn(googleHttp, "request").mockImplementation(
      (url: string, options: { body?: string } = {}) => {
        sent.push(`${url} ${options.body ?? ""}`);
        return Promise.resolve({
          status: 200,
          text: JSON.stringify({
            access_token: "new-access",
            refresh_token: "new-refresh",
            expires_in: 3600,
            scope: "openid email https://www.googleapis.com/auth/drive.file",
            id_token: idToken({
              iss: "https://accounts.google.com",
              aud: "google-client-id.apps.googleusercontent.com",
              exp: Math.floor(Date.now() / 1000) + 600,
              sub: "google-sub-9",
              email: "lead@example.com",
            }),
          }),
        });
      },
    );
    const res = await auth(
      request(app).post("/api/stores/google/oauth/complete"),
    ).send({ pendingId: "p1" });
    expect(res.status).toBe(200);
    expect(db.oauthState.findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        pendingId: "p1",
        userSrno: "1",
      }) as unknown,
    });
    expect(sent[0]).toContain("https://oauth2.googleapis.com/token");
    expect(sent[0]).toContain("code_verifier=v1");
    const { data } = db.store.create.mock.calls[0]?.[0] as { data: Row };
    expect(data).toMatchObject({
      userSrno: "1",
      platform: "googlesheets",
      clientId: "google-sub-9",
    });
    expect(decrypt(data.accessTokenEnc as string)).toBe("new-access");
    expect(decrypt(data.refreshTokenEnc as string)).toBe("new-refresh");
    expect(JSON.stringify(res.body)).not.toContain("new-access");
    expect(JSON.stringify(res.body)).not.toContain("new-refresh");
  });

  it("refuses an ID token issued to another app", async () => {
    db.oauthState.findFirst.mockResolvedValue({
      stateHash: "h",
      userSrno: "1",
      platform: "google",
      shopDomain: "googleforms:new",
      pendingId: "p1",
      codeEnc: encrypt(JSON.stringify({ code: "c1", verifier: "v1" })),
    });
    db.oauthState.deleteMany.mockResolvedValue({ count: 1 });
    vi.spyOn(googleHttp, "request").mockResolvedValue({
      status: 200,
      text: JSON.stringify({
        access_token: "a",
        refresh_token: "r",
        scope: "https://www.googleapis.com/auth/drive.file",
        id_token: idToken({
          iss: "https://accounts.google.com",
          aud: "someone-else",
          exp: Math.floor(Date.now() / 1000) + 600,
          sub: "x",
        }),
      }),
    });
    const res = await auth(
      request(app).post("/api/stores/google/oauth/complete"),
    ).send({ pendingId: "p1" });
    expect(res.status).toBe(502);
    expect(db.store.create).not.toHaveBeenCalled();
  });
});

describe("Google Sheets sync", () => {
  const choose = () =>
    auth(request(app).put("/api/stores/7/google/source")).send({
      fileId: FILE,
      sheetId: 0,
      idKey: "A",
      phoneKey: "C",
    });
  const syncNow = async () => {
    const res = await auth(request(app).post("/api/stores/7/google/sync"));
    await settled();
    return res;
  };

  it("skips the rows already there, then sends each new row once", async () => {
    fakeGoogle();
    const saved = await choose();
    expect(saved.status).toBe(200);
    expect(current.shopDomain).toBe(
      `docs.google.com/spreadsheets/d/${FILE}#gid=0`,
    );
    expect(current.enabledEvents).toEqual(["row_ready"]);
    expect([...rows.values()].map((r) => r.state)).toEqual([
      "baseline",
      "baseline",
    ]);
    expect(events).toHaveLength(0);

    sheet.values.push(["L3", "Meera", "+919000000003"]);
    expect((await syncNow()).status).toBe(200);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({
      userSrno: "1",
      storeId: 7,
      topic: "row.ready",
      reference: "L3",
    });
    // The row's values are stored encrypted, in the event and in the seen rows.
    expect(event?.payloadEnc).not.toContain("Meera");
    expect(decrypt(event?.payloadEnc as string)).toContain("+919000000003");
    expect(rows.get("L3")?.snapshotEnc).not.toContain("Meera");

    await syncNow();
    expect(events).toHaveLength(1);
    // Every call went to Google's own hosts.
    expect(
      hosts.every((h) =>
        [
          "www.googleapis.com",
          "sheets.googleapis.com",
          "oauth2.googleapis.com",
        ].includes(h),
      ),
    ).toBe(true);
  });

  it("waits for a row without a mobile number", async () => {
    fakeGoogle();
    await choose();
    sheet.values.push(["L4", "No Phone", ""]);
    await syncNow();
    expect(events).toHaveLength(0);
    sheet.values[3] = ["L4", "No Phone", "+919000000004"];
    await syncNow();
    expect(events.map((e) => e.reference)).toEqual(["L4"]);
  });

  it("sends an update when a row changes, if that event is on", async () => {
    fakeGoogle();
    await choose();
    current.enabledEvents = ["row_ready", "row_updated"];
    sheet.values[1] = ["L1", "Asha R", "+919000000001"];
    await syncNow();
    expect(events.map((e) => e.topic)).toEqual(["row.updated"]);
    expect(decrypt(events[0]?.payloadEnc as string)).toContain(
      '"columns":"Name"',
    );
  });

  it("pauses when the header row changes", async () => {
    fakeGoogle();
    await choose();
    sheet.values[0] = ["Lead ID", "Full name", "Phone"];
    await syncNow();
    const status = current.webhookStatus as {
      source: { paused: boolean };
      registered: string[];
    };
    expect(status.source.paused).toBe(true);
    expect(status.registered).toEqual([]);
  });

  it("refuses a file of another product", async () => {
    current.platform = "googleforms";
    fakeGoogle();
    const res = await choose();
    expect(res.status).toBe(400);
    expect(rows.size).toBe(0);
  });

  it("does not show another account's connection", async () => {
    db.store.findFirst.mockResolvedValue(null);
    const res = await auth(request(app).get("/api/stores/7/google"));
    expect(res.status).toBe(404);
    expect(db.store.findFirst).toHaveBeenCalledWith({
      where: { id: 7, userSrno: "1" },
    });
  });
});

describe("Google notifications", () => {
  it("accepts a Drive notification only with the channel's token", async () => {
    fakeGoogle();
    await auth(request(app).put("/api/stores/7/google/source")).send({
      fileId: FILE,
      sheetId: 0,
      idKey: "A",
      phoneKey: "C",
    });
    const push = (current.webhookStatus as { push: { id: string } }).push;
    expect(push.id).toMatch(/^celitix-7-/);
    const token = decrypt(current.webhookSecretEnc as string) ?? "";
    const notify = (channel: string, secret: string) =>
      request(app)
        .post("/webhooks/google/drive")
        .set("X-Goog-Channel-Id", channel)
        .set("X-Goog-Channel-Token", secret)
        .set("X-Goog-Resource-State", "update");

    expect((await notify(push.id, "wrong")).status).toBe(401);
    // An unknown channel is acknowledged and ignored.
    expect((await notify("celitix-7-other", token)).status).toBe(200);

    sheet.values.push(["L5", "Kiran", "+919000000005"]);
    expect((await notify(push.id, token)).status).toBe(200);
    await settled();
    expect(events.map((e) => e.reference)).toEqual(["L5"]);
  });

  it("refuses Pub/Sub pushes while Forms push is not configured", async () => {
    const res = await request(app)
      .post("/webhooks/google/pubsub")
      .set("Content-Type", "application/json")
      .send({
        message: { attributes: { formId: "x", eventType: "RESPONSES" } },
      });
    expect(res.status).toBe(404);
  });
});

describe("Google disconnect", () => {
  it("revokes the grant and removes the tokens", async () => {
    const revoke = vi
      .spyOn(googleHttp, "request")
      .mockResolvedValue({ status: 200, text: "{}" });
    const res = await auth(request(app).delete("/api/stores/7"));
    expect(res.status).toBe(200);
    expect(revoke.mock.calls[0]?.[0]).toBe(
      "https://oauth2.googleapis.com/revoke",
    );
    expect(current).toMatchObject({
      status: "disconnected",
      accessTokenEnc: null,
      refreshTokenEnc: null,
    });
    expect(db.messageRule.updateMany).toHaveBeenCalledWith({
      where: { storeId: 7, userSrno: "1" },
      data: { enabled: false },
    });
  });
});
