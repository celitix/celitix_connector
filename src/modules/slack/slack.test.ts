import { createHmac } from "node:crypto";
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
const { slackHttp, send, prepare } = await import("./service");
const { normalizeSlack, phoneInText } = await import("./events");
const { renderMessage } = await import("../messaging/templates");

const SIGNING = "slack-signing-secret";
const TEAM = "T0TEAM1234";
const BOT = "xoxb-test-token";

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

const slackStore = (extra: Record<string, unknown> = {}) => ({
  id: 7,
  userSrno: "1",
  platform: "slack",
  shopDomain: "acme.slack.com",
  name: "Acme",
  status: "active",
  authType: "oauth",
  clientId: TEAM,
  scopes: "chat:write,channels:read,channels:history,users:read,im:write",
  accessTokenEnc: encrypt(BOT),
  webhookSecretEnc: null,
  webhookStatus: { botUserId: "U0BOT12345", watch: [] },
  enabledEvents: ["message_posted"],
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

/** A fake Slack Web API. */
const fakeSlack = (answers: Record<string, Record<string, unknown>> = {}) => {
  const calls: { method: string; params: URLSearchParams; auth: string }[] = [];
  const handler = (
    url: string,
    options: { body?: string; headers?: Record<string, string> } = {},
  ) => {
    const { host, pathname } = new URL(url);
    expect(host).toBe("slack.com");
    const method = pathname.replace("/api/", "");
    calls.push({
      method,
      params: new URLSearchParams(options.body),
      auth: options.headers?.Authorization ?? "",
    });
    return Promise.resolve({
      status: 200,
      text: JSON.stringify(answers[method] ?? { ok: true }),
    });
  };
  return { calls, handler };
};

const signed = (body: unknown, { secret = SIGNING, age = 0 } = {}) => {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000) - age);
  const sig = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${raw}`).digest("hex")}`;
  return request(app)
    .post("/webhooks/slack/events")
    .set("Content-Type", "application/json")
    .set("X-Slack-Request-Timestamp", ts)
    .set("X-Slack-Signature", sig)
    .send(raw);
};

const message = (extra: Record<string, unknown> = {}) => ({
  type: "event_callback",
  api_app_id: "A0TESTAPP1",
  team_id: TEAM,
  event_id: "Ev0001",
  event: {
    type: "message",
    channel_type: "channel",
    channel: "C0LEADS123",
    user: "U0ASHA1234",
    text: "Call me on +91 90000 01234",
    ts: "1765180800.000100",
    ...extra,
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  clearAuthCache();
  db.activityLog.create.mockResolvedValue({});
  db.messageRule.updateMany.mockResolvedValue({ count: 0 });
  db.messageRule.findMany.mockResolvedValue([]);
  db.oauthState.deleteMany.mockResolvedValue({ count: 1 });
  db.$transaction.mockImplementation((arg: unknown) =>
    typeof arg === "function"
      ? (arg as (tx: typeof db) => unknown)(db)
      : Promise.all(arg as unknown[]),
  );
});

describe("Slack text", () => {
  it("finds only mobile numbers in a message", () => {
    expect(phoneInText("Call me on +91 90000 01234")).toBe("+919000001234");
    expect(phoneInText("my number 9000001234 thanks")).toBe("9000001234");
    for (const none of ["Order 123456 for 2500", "Landline 022 2345 6789", ""])
      expect(phoneInText(none), none).toBeNull();
  });

  it("escapes event values so they cannot ping the channel", () => {
    const text = renderMessage(
      "slack",
      { name: "#leads", message: "New lead: {{1}}", variables: [] },
      { body_1: "<!channel> & co" },
    );
    expect(text).toBe("New lead: &lt;!channel&gt; &amp; co");
  });

  it("reads Slack markup as plain text", () => {
    const normalized = normalizeSlack(
      "message_posted",
      {
        user: { name: "Asha Rao" },
        channel: { id: "C0LEADS123", name: "leads" },
        text: "Hi <@U0X12345|ravi> see <https://x.test|link> &amp; <!here>",
        ts: "1765180800.000100",
      },
      { name: null, shopDomain: "acme.slack.com" },
    );
    expect(normalized).toMatchObject({
      customer: { first_name: "Asha" },
      slack: {
        channel: "#leads",
        text: "Hi @ravi see https://x.test & @here",
        thread_ts: "1765180800.000100",
      },
    });
  });
});

describe("Slack events endpoint", () => {
  it("rejects unsigned, wrongly signed and stale deliveries", async () => {
    expect(
      (await request(app).post("/webhooks/slack/events").send("{}")).status,
    ).toBe(401);
    expect((await signed(message(), { secret: "wrong" })).status).toBe(401);
    expect((await signed(message(), { age: 600 })).status).toBe(401);
    expect(db.event.create).not.toHaveBeenCalled();
  });

  it("answers Slack's address check with the challenge", async () => {
    const res = await signed({ type: "url_verification", challenge: "abc123" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ challenge: "abc123" });
  });

  it("stores a chosen event under the workspace's account, ids only", async () => {
    remember(slackStore());
    db.event.create.mockResolvedValue({ id: 1 });
    expect((await signed(message())).status).toBe(200);
    expect(db.store.findFirst).toHaveBeenCalledWith({
      where: { platform: "slack", clientId: TEAM },
    });
    const { data } = db.event.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: "1",
      storeId: 7,
      topic: "message",
      webhookId: "slack:Ev0001",
      resourceId: "C0LEADS123:1765180800.000100",
      customerId: "U0ASHA1234",
    });
    expect(JSON.parse(decrypt(data.payloadEnc as string) ?? "{}")).toEqual({
      type: "message",
      user: { id: "U0ASHA1234" },
      channel: { id: "C0LEADS123" },
      text: "Call me on +91 90000 01234",
      ts: "1765180800.000100",
      thread_ts: null,
    });
  });

  it("ignores bots, edits, other apps, unknown workspaces and events not chosen", async () => {
    remember(slackStore());
    for (const body of [
      message({ bot_id: "B1" }),
      message({ user: "U0BOT12345" }),
      message({ subtype: "message_changed" }),
      message({ channel_type: "im" }),
      { ...message(), api_app_id: "A0OTHER" },
      { ...message(), event: { type: "team_join", user: { id: "U0NEW1234" } } },
    ])
      expect((await signed(body)).status).toBe(200);
    db.store.findFirst.mockResolvedValue(null);
    expect((await signed(message())).status).toBe(200);
    expect(db.event.create).not.toHaveBeenCalled();
  });

  it("listens only to watched channels when some are chosen", async () => {
    remember(
      slackStore({ webhookStatus: { watch: ["C0OTHER123"], botUserId: null } }),
    );
    expect((await signed(message())).status).toBe(200);
    expect(db.event.create).not.toHaveBeenCalled();
  });

  it("an uninstall removes access and pauses the workspace's messages", async () => {
    const current = remember(slackStore());
    expect(
      (
        await signed({
          ...message(),
          event: { type: "app_uninstalled" },
        })
      ).status,
    ).toBe(200);
    expect(current()).toMatchObject({
      status: "reauth_required",
      accessTokenEnc: null,
    });
    expect(db.messageRule.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { enabled: false } }),
    );
  });
});

describe("Sign in with Slack", () => {
  const complete = () =>
    request(app)
      .post("/api/stores/slack/oauth/complete")
      .set("Authorization", "Bearer owner-a")
      .send({ pendingId: "p1" });

  const parked = () => {
    db.oauthState.findFirst.mockResolvedValue({
      stateHash: "h",
      pendingId: "p1",
      platform: "slack",
      codeEnc: encrypt("code-1"),
    });
  };

  it("parks the code until the account that started completes it", async () => {
    db.oauthState.updateMany.mockResolvedValue({ count: 1 });
    const back = await request(app).get(
      "/oauth/slack/callback?state=s1&code=code-1",
    );
    expect(back.headers.location).toMatch(/slack_pending=/);
    const { data } = db.oauthState.updateMany.mock.calls[0]?.[0] as {
      data: { codeEnc: string };
    };
    expect(decrypt(data.codeEnc)).toBe("code-1");

    db.oauthState.findFirst.mockResolvedValue(null);
    const res = await request(app)
      .post("/api/stores/slack/oauth/complete")
      .set("Authorization", "Bearer owner-b")
      .send({ pendingId: "p1" });
    expect(res.status).toBe(400);
    expect(db.oauthState.findFirst).toHaveBeenLastCalledWith({
      where: expect.objectContaining({
        pendingId: "p1",
        userSrno: "2",
        platform: "slack",
      }) as object,
    });
  });

  it("refuses a user token, another app or missing permissions", async () => {
    const good = {
      ok: true,
      access_token: BOT,
      token_type: "bot",
      app_id: "A0TESTAPP1",
      scope: "chat:write,channels:read,channels:history,users:read,im:write",
      team: { id: TEAM, name: "Acme" },
    };
    for (const access of [
      { ...good, token_type: "user" },
      { ...good, app_id: "A0OTHER" },
      { ...good, scope: "chat:write" },
      { ...good, is_enterprise_install: true },
    ]) {
      parked();
      const { handler } = fakeSlack({ "oauth.v2.access": access });
      vi.spyOn(slackHttp, "request").mockImplementation(handler);
      expect((await complete()).status, JSON.stringify(access)).toBe(400);
    }
    expect(db.store.create).not.toHaveBeenCalled();
  });

  it("saves the bot token encrypted and refuses a workspace held by another account", async () => {
    const { calls, handler } = fakeSlack({
      "oauth.v2.access": {
        ok: true,
        access_token: BOT,
        token_type: "bot",
        app_id: "A0TESTAPP1",
        bot_user_id: "U0BOT12345",
        scope: "chat:write,channels:read,channels:history,users:read,im:write",
        team: { id: TEAM, name: "Acme" },
      },
      "auth.test": {
        ok: true,
        team_id: TEAM,
        team: "Acme",
        user_id: "U0BOT12345",
        url: "https://acme.slack.com/",
      },
    });
    vi.spyOn(slackHttp, "request").mockImplementation(handler);
    parked();
    db.store.findFirst.mockResolvedValue(slackStore({ userSrno: "2" }));
    expect((await complete()).status).toBe(409);

    parked();
    db.store.findFirst.mockResolvedValue(null);
    db.store.findUnique.mockResolvedValue(null);
    db.store.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve(remember(slackStore(data))()),
    );
    const res = await complete();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { data } = db.store.create.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      userSrno: "1",
      platform: "slack",
      shopDomain: "acme.slack.com",
      clientId: TEAM,
    });
    expect(decrypt(data.accessTokenEnc as string)).toBe(BOT);
    expect(JSON.stringify(res.body)).not.toContain(BOT);
    // The client secret goes only to Slack's token exchange.
    expect(calls[0]?.auth).toBe(
      `Basic ${Buffer.from("1111.2222:slack-client-secret").toString("base64")}`,
    );
  });
});

describe("Posting to Slack", () => {
  it("posts only to a workspace of the message's own account", async () => {
    const { calls, handler } = fakeSlack({
      "chat.postMessage": { ok: true, ts: "1.2" },
    });
    vi.spyOn(slackHttp, "request").mockImplementation(handler);
    db.store.findFirst.mockResolvedValue(null);
    await expect(
      send(
        { workspace_id: 7, target: "channel", channel_id: "C0LEADS123" },
        "hi",
        {},
        "2",
      ),
    ).rejects.toThrow(/removed/);
    expect(db.store.findFirst).toHaveBeenCalledWith({
      where: { id: 7, userSrno: "2", platform: "slack" },
    });

    db.store.findFirst.mockResolvedValue(slackStore());
    await send(
      { workspace_id: 7, target: "thread" },
      "reply",
      {
        slack: { channel_id: "C0LEADS123", thread_ts: "1765180800.000100" },
      },
      "1",
    );
    const post = calls.find((c) => c.method === "chat.postMessage");
    expect(post?.auth).toBe(`Bearer ${BOT}`);
    expect(Object.fromEntries(post?.params ?? [])).toMatchObject({
      channel: "C0LEADS123",
      thread_ts: "1765180800.000100",
      text: "reply",
    });
  });

  it("a revoked token marks the workspace for reconnecting", async () => {
    const { handler } = fakeSlack({
      "chat.postMessage": { ok: false, error: "token_revoked" },
    });
    vi.spyOn(slackHttp, "request").mockImplementation(handler);
    const current = remember(slackStore());
    await expect(
      send(
        { workspace_id: 7, target: "channel", channel_id: "C0LEADS123" },
        "hi",
        {},
        "1",
      ),
    ).rejects.toThrow();
    expect(current()).toMatchObject({
      status: "reauth_required",
      accessTokenEnc: null,
    });
  });

  it("looks up names before messaging", async () => {
    const { handler } = fakeSlack({
      "users.info": {
        ok: true,
        user: { profile: { real_name: "Asha Rao", first_name: "Asha" } },
      },
      "conversations.info": { ok: true, channel: { name: "leads" } },
    });
    vi.spyOn(slackHttp, "request").mockImplementation(handler);
    const ready = await prepare(slackStore() as never, {
      user: { id: "U0ASHA1234" },
      channel: { id: "C0LEADS123" },
    });
    expect(ready).toMatchObject({
      user: { name: "Asha Rao", first_name: "Asha" },
      channel: { name: "leads" },
    });
  });
});
