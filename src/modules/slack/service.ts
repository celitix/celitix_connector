// Slack: "Sign in with Slack", signed Events API deliveries and posting messages.
// The webhook only verifies and stores; names are read later by the worker (prepare).
// Calls go only to slack.com, through the SSRF-safe client.
import type { Store } from "../../../generated/prisma/client";
import {
  decrypt,
  encrypt,
  hmac,
  randomId,
  safeEqual,
  sha256,
} from "../../lib/crypto";
import { env, features, slack as settings } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { type Rec, rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { safeRequest } from "../../lib/safeHttp";
import { addLog } from "../activity/activityLog";
import { enabledEvents } from "../integrations/catalog";
import { SLACK_EVENTS, SLACK_LIFECYCLE } from "./events";

const API = "https://slack.com/api";
const STATE_TTL_MS = 10 * 60_000;
/** Seconds a signed delivery stays valid (replay protection). */
const MAX_AGE = 5 * 60;
const MAX_WATCHED = 50;

/** Least privilege for what is built: public channels, people's names, posting and DMs. */
export const SLACK_SCOPES = [
  "chat:write",
  "channels:read",
  "channels:history",
  "users:read",
  "im:write",
];

/** Slack errors that mean the access itself is gone. */
const LOST_ACCESS = new Set([
  "invalid_auth",
  "token_revoked",
  "account_inactive",
  "not_authed",
]);

const FRIENDLY: Record<string, string> = {
  not_in_channel:
    "Invite the app to this channel in Slack first (/invite @app)",
  channel_not_found:
    "This Slack channel no longer exists or the app cannot see it",
  is_archived: "This Slack channel is archived",
  msg_too_long: "The message is too long for Slack",
  missing_scope:
    "The app is missing a Slack permission. Reconnect the workspace.",
  ratelimited: "Slack is rate limiting messages. It will be tried again.",
  user_not_found: "This Slack user no longer exists",
  cannot_dm_bot: "Slack apps cannot be sent a direct message",
};

/** Plain new messages only: no edits, deletions, joins or bot messages (ours included). */
const PLAIN_SUBTYPES = new Set([undefined, "thread_broadcast", "file_share"]);

/** Swapped in tests; production always uses the SSRF-safe client. */
export const slackHttp = { request: safeRequest };

/** A Slack id such as T0123ABCD (workspace), C… (channel) or U…/W… (user). */
export const slackId = (value: unknown, prefix: string): string | null => {
  const result = text(value) ?? "";
  return new RegExp(`^[${prefix}][A-Z0-9]{4,30}$`).test(result) ? result : null;
};

/** A failed Slack call. `retryable` may be tried again; `uncertain` may have been posted. */
export class SlackError extends HttpError {
  retryable: boolean;
  uncertain = false;
  constructor(
    message: string,
    readonly code: string,
    { retryable = false, status = 502 } = {},
  ) {
    super(status, message);
    this.retryable = retryable;
  }
}

// ---- calling Slack ----

/** Every Slack Web API method answers 200 with { ok, error }; 429 is rate limiting. */
const call = async (
  method: string,
  params: Record<string, string>,
  auth: { token?: string; basic?: string } = {},
): Promise<Rec> => {
  let response;
  try {
    response = await slackHttp.request(`${API}/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
        ...(auth.basic
          ? {
              Authorization: `Basic ${Buffer.from(auth.basic).toString("base64")}`,
            }
          : {}),
      },
      body: new URLSearchParams(params).toString(),
    });
  } catch {
    const failure = new SlackError(
      "Could not reach Slack: the request failed or timed out",
      "network",
      { retryable: true },
    );
    // A lost answer may still have been acted on.
    failure.uncertain = true;
    throw failure;
  }
  if (response.status === 429) return { ok: false, error: "ratelimited" };
  try {
    return rec(JSON.parse(response.text || "{}"));
  } catch {
    return { ok: false, error: `status_${response.status}` };
  }
};

const fail = (data: Rec) => {
  const code = (text(data.error) ?? "unknown").slice(0, 60);
  return new SlackError(FRIENDLY[code] ?? `Slack error: ${code}`, code, {
    retryable: code === "ratelimited" || code.startsWith("status_5"),
  });
};

/**
 * Its own messages pause, and so do alerts other connections post to it; otherwise
 * every order or lead would fail while the workspace cannot be reached.
 */
const pauseAlerts = async (store: Store) => {
  const alerts = await prisma.messageRule.findMany({
    where: { userSrno: store.userSrno, channel: "slack", enabled: true },
    select: { id: true, template: true },
  });
  const ids = alerts
    .filter((r) => Number(rec(r.template).workspace_id) === store.id)
    .map((r) => r.id);
  await prisma.messageRule.updateMany({
    where: {
      userSrno: store.userSrno,
      OR: [{ storeId: store.id }, { id: { in: ids } }],
    },
    data: { enabled: false },
  });
};

const lostAccess = async (store: Store, message: string) => {
  await prisma.store.update({
    where: { id: store.id },
    data: { status: "reauth_required", accessTokenEnc: null },
  });
  await pauseAlerts(store);
  await addLog(store, "error", "auth", message);
};

/** Calls Slack as a connected workspace; lost access marks it for reconnecting. */
const api = async (
  store: Store,
  method: string,
  params: Record<string, string> = {},
) => {
  const token =
    store.status === "active" ? decrypt(store.accessTokenEnc) : null;
  if (!token) throw new HttpError(409, "Reconnect this Slack workspace first");
  const data = await call(method, params, { token });
  if (data.ok === true) return data;
  if (LOST_ACCESS.has(text(data.error) ?? ""))
    await lostAccess(
      store,
      "Slack access was removed. Reconnect the workspace.",
    );
  throw fail(data);
};

// ---- stored state ----

interface SlackState {
  registered: string[];
  failed: { topic: string; error: string }[];
  syncedAt: number;
  botUserId: string | null;
  appId: string;
  /** Channels "New Channel Message" listens to; empty = every channel the app is in. */
  watch: string[];
}

const stateOf = (store: Store): SlackState => {
  const s = rec(store.webhookStatus);
  const list = (v: unknown) =>
    (Array.isArray(v) ? v : []).flatMap((x) =>
      text(x) ? [text(x) ?? ""] : [],
    );
  return {
    registered: list(s.registered),
    failed: (Array.isArray(s.failed) ? s.failed : []).map((f) => ({
      topic: text(rec(f).topic) ?? "",
      error: text(rec(f).error) ?? "",
    })),
    syncedAt: Number(s.syncedAt) || 0,
    botUserId: text(s.botUserId),
    appId: text(s.appId) ?? "",
    watch: list(s.watch),
  };
};

const saveState = (store: Store, changes: Partial<SlackState>) =>
  prisma.store.update({
    where: { id: store.id },
    data: {
      webhookStatus: {
        ...stateOf(store),
        ...changes,
      },
    },
  });

/** Slack's subscriptions belong to the app, so "registered" is what is listened to. */
const registered = (events: string[]) => ({
  // The Events screen compares Slack topics, not our event names.
  registered: features.slackEventsEnabled
    ? SLACK_EVENTS.filter((e) => events.includes(e.event)).map((e) => e.topic)
    : [],
  // Only a problem when events are wanted; posting to Slack works without them.
  failed:
    features.slackEventsEnabled || !events.length
      ? []
      : [{ topic: "*", error: "SLACK_SIGNING_SECRET is not set" }],
  syncedAt: Date.now(),
});

/** A Slack workspace of this account. */
export const requireSlack = async (userSrno: string, id: unknown) => {
  const value =
    typeof id === "number" || (typeof id === "string" && /^\d{1,10}$/.test(id))
      ? Number(id)
      : 0;
  const store = value
    ? await prisma.store.findFirst({
        where: { id: value, userSrno, platform: "slack" },
      })
    : null;
  if (!store) throw new HttpError(404, "Slack workspace not found");
  return store;
};

// ---- Sign in with Slack ----

export const startOauth = async (userSrno: string) => {
  if (!features.slackOauthEnabled)
    throw new HttpError(
      409,
      "Sign in with Slack is not configured on the server",
    );
  const state = randomId();
  await prisma.oauthState.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });
  await prisma.oauthState.create({
    data: {
      stateHash: sha256(state),
      userSrno,
      platform: "slack",
      shopDomain: "slack:new",
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    },
  });
  const query = new URLSearchParams({
    client_id: env.SLACK_CLIENT_ID,
    scope: SLACK_SCOPES.join(","),
    redirect_uri: settings.redirectUri,
    state,
  });
  return {
    authorizeUrl: `https://slack.com/oauth/v2/authorize?${query.toString()}`,
  };
};

/**
 * Called by Slack's redirect (no panel session): the code is only parked here, encrypted,
 * until the account that started the flow completes it in the panel.
 */
export const parkOauthCode = async (p: { state: unknown; code: unknown }) => {
  const { state, code } = p;
  if (typeof state !== "string" || !state || state.length > 128) return null;
  if (typeof code !== "string" || !code || code.length > 512) return null;
  const stateHash = sha256(state);
  const live = { stateHash, platform: "slack", expiresAt: { gte: new Date() } };
  const pendingId = randomId();
  const { count } = await prisma.oauthState.updateMany({
    where: { ...live, pendingId: null },
    data: { pendingId, codeEnc: encrypt(code) },
  });
  if (count === 1) return pendingId;
  // The same redirect can arrive twice: give the same answer for the same code.
  const row = await prisma.oauthState.findFirst({ where: live });
  const parked = decrypt(row?.codeEnc);
  return row?.pendingId && parked && safeEqual(parked, code)
    ? row.pendingId
    : null;
};

/** Exchanges the code, checks app, team, token type and scopes, then saves the workspace. */
const saveAccount = async (userSrno: string, code: string): Promise<Store> => {
  const data = await call(
    "oauth.v2.access",
    { code, redirect_uri: settings.redirectUri },
    { basic: `${env.SLACK_CLIENT_ID}:${env.SLACK_CLIENT_SECRET}` },
  );
  const token = text(data.access_token);
  if (data.ok !== true || !token || data.token_type !== "bot") {
    throw new HttpError(
      400,
      `Slack did not grant access (${(text(data.error) ?? "no bot token").slice(0, 60)}). Please connect again.`,
    );
  }
  if (data.is_enterprise_install === true || text(rec(data.enterprise).id)) {
    throw new HttpError(
      400,
      "Organization-wide Slack installs are not supported yet. Install the app to a single workspace.",
    );
  }
  if (env.SLACK_APP_ID && data.app_id !== env.SLACK_APP_ID)
    throw new HttpError(400, "Slack returned access for a different app");
  const granted = (text(data.scope) ?? "").split(",").filter(Boolean);
  const missing = SLACK_SCOPES.filter((s) => !granted.includes(s));
  if (missing.length)
    throw new HttpError(400, `Slack did not grant: ${missing.join(", ")}`);

  const who = await call("auth.test", {}, { token });
  if (who.ok !== true) throw fail(who);
  const team = rec(data.team);
  const teamId = slackId(who.team_id ?? team.id, "T");
  if (!teamId || (text(team.id) && team.id !== teamId))
    throw new HttpError(502, "Slack returned an unexpected workspace");
  let host = `${teamId.toLowerCase()}.slack.com`;
  try {
    const url = new URL(text(who.url) ?? "");
    if (url.hostname.endsWith(".slack.com")) host = url.hostname;
  } catch {
    // Keeps the team id based name.
  }
  const name = (text(who.team) ?? text(team.name) ?? "Slack").slice(0, 100);
  const conflict =
    "This Slack workspace is already connected to another account";
  const fields = {
    userSrno,
    platform: "slack",
    shopDomain: host,
    name,
    authType: "oauth",
    clientId: teamId,
    scopes: granted.join(",").slice(0, 2000),
    accessTokenEnc: encrypt(token),
    refreshTokenEnc: null,
    tokenExpiresAt: null,
    status: "active",
    connectedAt: new Date(),
  };

  // One workspace belongs to one account. A workspace whose app was removed or that was
  // disconnected has no working access, so whoever installs the app again may claim it.
  let reconnected = false;
  let store: Store;
  try {
    store = await prisma.$transaction(async (tx) => {
      const existing =
        (await tx.store.findFirst({
          where: { platform: "slack", clientId: teamId },
        })) ?? (await tx.store.findUnique({ where: { shopDomain: host } }));
      if (
        existing &&
        existing.userSrno === userSrno &&
        existing.platform === "slack"
      ) {
        reconnected = true;
        return tx.store.update({ where: { id: existing.id }, data: fields });
      }
      if (existing) {
        if (existing.status === "active") throw new HttpError(409, conflict);
        // Released by its previous owner: its history goes with it.
        await tx.store.delete({ where: { id: existing.id } });
      }
      return tx.store.create({ data: { ...fields, enabledEvents: [] } });
    });
  } catch (error) {
    if (rec(error).code === "P2002") throw new HttpError(409, conflict);
    throw error;
  }
  // Reconnecting keeps the chosen events, channels and message rules (they stay paused).
  const saved = await saveState(store, {
    botUserId: slackId(who.user_id ?? data.bot_user_id, "UW"),
    appId: (text(data.app_id) ?? "").slice(0, 40),
    ...registered(enabledEvents(store)),
  });
  await addLog(
    store,
    "info",
    "auth",
    reconnected ? "Workspace reconnected" : "Workspace connected",
  );
  return saved;
};

/** Single use, and only for the account that started the flow. */
export const completeOauth = async (userSrno: string, pendingId: unknown) => {
  const invalid = () =>
    new HttpError(
      400,
      "This connection request is invalid or has expired. Please connect again.",
    );
  if (typeof pendingId !== "string" || !pendingId || pendingId.length > 64)
    throw invalid();
  const record = await prisma.$transaction(async (tx) => {
    const row = await tx.oauthState.findFirst({
      where: {
        pendingId,
        userSrno,
        platform: "slack",
        expiresAt: { gte: new Date() },
      },
    });
    if (!row) return null;
    const { count } = await tx.oauthState.deleteMany({
      where: { stateHash: row.stateHash },
    });
    return count === 1 ? row : null;
  });
  const code = decrypt(record?.codeEnc);
  if (!record || !code) throw invalid();
  return saveAccount(userSrno, code);
};

// ---- Events API deliveries ----

/** A delivery is genuine when Slack's signature over the raw body matches and is fresh. */
export const verifySignature = (
  raw: Buffer,
  timestamp: string | undefined,
  signature: string | undefined,
) => {
  const secret = env.SLACK_SIGNING_SECRET;
  const ts = timestamp ?? "";
  const given = signature ?? "";
  if (!secret || !/^\d{9,11}$/.test(ts) || !/^v0=[a-f0-9]{64}$/.test(given))
    return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > MAX_AGE) return false;
  const expected = `v0=${hmac(secret, Buffer.concat([Buffer.from(`v0:${ts}:`), raw]), "hex")}`;
  return safeEqual(expected, given);
};

/** Which trigger a delivery is, or null for everything that is ignored. */
const topicOf = (event: Rec, state: SlackState) => {
  if (event.type === "message") {
    const plain =
      PLAIN_SUBTYPES.has(text(event.subtype) ?? undefined) &&
      !event.bot_id &&
      text(event.user) !== state.botUserId;
    if (!plain || event.channel_type !== "channel") return null;
    const channel = text(event.channel) ?? "";
    return !state.watch.length || state.watch.includes(channel)
      ? "message"
      : null;
  }
  const user = rec(event.user);
  if (
    event.type === "team_join" &&
    (user.is_bot === true || user.deleted === true)
  )
    return null;
  return event.type === "channel_created" || event.type === "team_join"
    ? event.type
    : null;
};

/** Only ids and the text are stored; names are looked up when the event is processed. */
const recordOf = (event: Rec): Rec => {
  if (event.type === "team_join") {
    const user = rec(event.user);
    return {
      type: event.type,
      user: {
        id: slackId(user.id, "UW"),
        name:
          (text(rec(user.profile).real_name) ?? text(user.real_name))?.slice(
            0,
            100,
          ) ?? null,
      },
      ts: text(event.event_ts),
    };
  }
  if (event.type === "channel_created") {
    const channel = rec(event.channel);
    return {
      type: event.type,
      user: { id: slackId(channel.creator, "UW") },
      channel: {
        id: slackId(channel.id, "C"),
        name: text(channel.name)?.slice(0, 100) ?? null,
      },
      ts: text(channel.created) ?? text(event.event_ts),
    };
  }
  return {
    type: event.type,
    user: { id: slackId(event.user, "UW") },
    channel: { id: slackId(event.channel, "C") },
    text: (text(event.text) ?? "").slice(0, 4000),
    ts: text(event.ts),
    thread_ts: text(event.thread_ts),
  };
};

const resourceOf = (record: Rec, topic: string) => {
  const user = text(rec(record.user).id);
  const channel = text(rec(record.channel).id);
  if (topic === "team_join") return user;
  if (topic === "channel_created") return channel;
  return `${channel ?? ""}:${text(record.ts) ?? ""}`.slice(0, 64);
};

/** Handles uninstalls and revoked tokens; these never reach message rules. */
const lifecycle = async (store: Store, event: Rec) => {
  const bots = rec(event.tokens).bot;
  if (event.type === "tokens_revoked" && !(Array.isArray(bots) && bots.length))
    return;
  await lostAccess(
    store,
    event.type === "app_uninstalled"
      ? "The app was uninstalled from Slack. Messages were paused; reconnect to continue."
      : "Slack access was revoked. Messages were paused; reconnect to continue.",
  );
};

/**
 * An Events API delivery whose signature was already checked. Returns the challenge for
 * Slack's address check, and whether an event was queued.
 */
export const receive = async (
  raw: Buffer,
): Promise<{ challenge?: string; queued: boolean }> => {
  let body: Rec;
  try {
    body = rec(JSON.parse(raw.toString("utf8")));
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
  if (body.type === "url_verification")
    return {
      challenge: (text(body.challenge) ?? "").slice(0, 200),
      queued: false,
    };
  const event = rec(body.event);
  if (body.type !== "event_callback" || !text(event.type))
    return { queued: false };
  if (env.SLACK_APP_ID && body.api_app_id !== env.SLACK_APP_ID)
    return { queued: false };

  const teamId = slackId(body.team_id, "T");
  const store = teamId
    ? await prisma.store.findFirst({
        where: { platform: "slack", clientId: teamId },
      })
    : null;
  // An unknown workspace is acknowledged and nothing is kept.
  if (!store) return { queued: false };
  if (SLACK_LIFECYCLE.includes(text(event.type) ?? "")) {
    if (store.status === "active") await lifecycle(store, event);
    return { queued: false };
  }
  if (store.status !== "active") return { queued: false };
  const topic = topicOf(event, stateOf(store));
  const chosen = enabledEvents(store);
  if (
    !topic ||
    !SLACK_EVENTS.some((e) => e.topic === topic && chosen.includes(e.event))
  )
    return { queued: false };

  const record = recordOf(event);
  const user = text(rec(record.user).id);
  const channelName = text(rec(record.channel).name);
  // A repeated delivery has the same event id and is stored once.
  const row = await prisma.event
    .create({
      data: {
        userSrno: store.userSrno,
        storeId: store.id,
        webhookId: `slack:${(text(body.event_id) ?? sha256(raw.toString("utf8"))).slice(0, 100)}`,
        topic,
        resourceId: resourceOf(record, topic),
        customerId: user,
        payloadEnc: encrypt(JSON.stringify(record)) ?? "",
        reference:
          (channelName ? `#${channelName}` : user)?.slice(0, 100) ?? null,
        nextAttemptAt: new Date(),
      },
      select: { id: true },
    })
    .catch((error: unknown) => {
      if (rec(error).code === "P2002") return null;
      throw error;
    });
  if (!row) return { queued: false };
  await prisma.store.update({
    where: { id: store.id },
    data: { lastWebhookAt: new Date() },
  });
  logger.info(
    {
      userSrno: store.userSrno,
      connector: "slack",
      connectionId: store.id,
      event: topic,
    },
    `slack_${store.userSrno} webhook received: ${topic}`,
  );
  return { queued: true };
};

/** Worker step before messaging: adds the person's and channel's names (ids are stored). */
export const prepare = async (store: Store, record: Rec): Promise<Rec> => {
  const user = { ...rec(record.user) };
  const channel = record.channel ? { ...rec(record.channel) } : null;
  const userId = slackId(user.id, "UW");
  if (userId && !text(user.name)) {
    const data = await api(store, "users.info", { user: userId }).catch(
      () => null,
    );
    const found = rec(data?.user);
    const profile = rec(found.profile);
    user.name =
      text(profile.real_name) ?? text(found.real_name) ?? text(found.name);
    user.first_name = text(profile.first_name);
  }
  const channelId = slackId(channel?.id, "C");
  if (channel && channelId && !text(channel.name)) {
    const data = await api(store, "conversations.info", {
      channel: channelId,
    }).catch(() => null);
    channel.name = text(rec(data?.channel).name);
  }
  return { ...record, user, ...(channel ? { channel } : {}) };
};

// ---- panel ----

export interface SlackUser {
  id: string;
  name: string;
}
export interface SlackChannel {
  id: string;
  name: string;
  member: boolean;
}

const pages = async (
  store: Store,
  method: string,
  params: Record<string, string>,
  read: (data: Rec) => unknown[],
) => {
  const found: unknown[] = [];
  let cursor = "";
  for (let page = 0; page < 10; page += 1) {
    const data = await api(store, method, {
      limit: "200",
      ...params,
      ...(cursor ? { cursor } : {}),
    });
    found.push(...read(data));
    cursor = text(rec(data.response_metadata).next_cursor) ?? "";
    if (!cursor) break;
  }
  return found;
};

const usersOf = async (store: Store): Promise<SlackUser[]> =>
  (
    await pages(store, "users.list", {}, (d) =>
      Array.isArray(d.members) ? d.members : [],
    )
  )
    .map(rec)
    .filter(
      (u) => u.deleted !== true && u.is_bot !== true && u.id !== "USLACKBOT",
    )
    .flatMap((u) => {
      const id = slackId(u.id, "UW");
      const name =
        text(rec(u.profile).real_name) ?? text(u.real_name) ?? text(u.name);
      return id ? [{ id, name: (name ?? id).slice(0, 100) }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));

const channelsOf = async (store: Store): Promise<SlackChannel[]> =>
  (
    await pages(
      store,
      "conversations.list",
      { types: "public_channel", exclude_archived: "true" },
      (d) => (Array.isArray(d.channels) ? d.channels : []),
    )
  )
    .map(rec)
    .flatMap((c) => {
      const id = slackId(c.id, "C");
      return id
        ? [
            {
              id,
              name: (text(c.name) ?? id).slice(0, 100),
              member: c.is_member === true,
            },
          ]
        : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));

export const users = async (userSrno: string, id: unknown) =>
  usersOf(await requireSlack(userSrno, id));
export const channels = async (userSrno: string, id: unknown) =>
  channelsOf(await requireSlack(userSrno, id));

/** Status for the panel: access, permissions, events and watched channels. */
export const details = async (userSrno: string, id: unknown) => {
  const store = await requireSlack(userSrno, id);
  const granted = store.scopes.split(",").filter(Boolean);
  return {
    status: store.status,
    workspace: store.name,
    domain: store.shopDomain,
    eventsAvailable: features.slackEventsEnabled,
    eventsUrl: `${env.PUBLIC_URL}/webhooks/slack/events`,
    scopes: SLACK_SCOPES.map((scope) => ({
      scope,
      granted: granted.includes(scope),
    })),
    watch: stateOf(store).watch,
  };
};

/** Which channels "New Channel Message" listens to (none chosen = every channel). */
export const setWatch = async (
  userSrno: string,
  id: unknown,
  list: unknown,
) => {
  const store = await requireSlack(userSrno, id);
  if (
    !Array.isArray(list) ||
    list.length > MAX_WATCHED ||
    list.some((c) => !slackId(c, "C"))
  ) {
    throw new HttpError(400, `Choose up to ${MAX_WATCHED} channels`);
  }
  const known = new Set((await channelsOf(store)).map((c) => c.id));
  const watch = [...new Set(list as string[])].filter((c) => known.has(c));
  await saveState(store, { watch });
  await addLog(
    store,
    "info",
    "webhooks",
    watch.length
      ? `Watching ${watch.length} channels`
      : "Watching every channel",
  );
  return { watch };
};

// ---- posting alerts ----

export interface SlackTarget {
  workspace_id: number;
  target: "channel" | "user" | "thread";
  channel_id?: string;
  user_id?: string;
}

const post = (store: Store, params: Record<string, string>) =>
  api(store, "chat.postMessage", { unfurl_links: "false", ...params });

/**
 * Posts a team alert: to a channel, a person (direct message) or the message's thread.
 * Only to a workspace of the account the message belongs to.
 */
export const send = async (
  template: SlackTarget,
  message: string,
  normalized: Rec,
  userSrno: string,
): Promise<string> => {
  const store = await prisma.store.findFirst({
    where: {
      id: Number(template.workspace_id) || 0,
      userSrno,
      platform: "slack",
    },
  });
  if (!store)
    throw new SlackError("The Slack workspace was removed", "removed");
  let channel: string | null;
  const extra: Record<string, string> = {};
  if (template.target === "user") {
    const user = slackId(template.user_id, "UW");
    if (!user) throw new SlackError("Choose a Slack user", "user");
    const opened = await api(store, "conversations.open", { users: user });
    channel = slackId(rec(opened.channel).id, "CD");
  } else if (template.target === "thread") {
    const slack = rec(normalized.slack);
    channel = slackId(slack.channel_id, "C");
    const thread = text(slack.thread_ts);
    if (!channel || !thread || !/^\d{1,12}\.\d{1,8}$/.test(thread))
      throw new SlackError(
        "This event has no Slack message to reply to",
        "thread",
      );
    extra.thread_ts = thread;
  } else {
    channel = slackId(template.channel_id, "C");
  }
  if (!channel) throw new SlackError("Choose a Slack channel", "channel");
  return (
    text((await post(store, { channel, text: message, ...extra })).ts) ?? ""
  );
};

// ---- connector ----

export const verify = async (store: Store) => {
  await api(store, "auth.test");
  await addLog(store, "info", "auth", "Connection verified");
  return store;
};

/** Slack's subscriptions belong to the app, so only the local state changes. */
export const syncWebhooks = (store: Store) =>
  saveState(store, registered(enabledEvents(store)));

export const setEvents = async (store: Store, requested: unknown) => {
  if (
    !Array.isArray(requested) ||
    requested.some((name) => !SLACK_EVENTS.some((e) => e.event === name))
  ) {
    throw new HttpError(400, "Choose supported events only");
  }
  if (store.status !== "active")
    throw new HttpError(409, "Reconnect the workspace first");
  if (requested.length && !features.slackEventsEnabled)
    throw new HttpError(
      409,
      "Slack events need SLACK_SIGNING_SECRET and a public https:// address",
    );
  const chosen = [...new Set(requested as string[])];
  const removed = enabledEvents(store).filter((n) => !chosen.includes(n));
  const [updated] = await prisma.$transaction([
    prisma.store.update({
      where: { id: store.id },
      data: { enabledEvents: chosen },
    }),
    prisma.messageRule.updateMany({
      where: {
        storeId: store.id,
        userSrno: store.userSrno,
        event: { in: removed },
      },
      data: { enabled: false },
    }),
  ]);
  await addLog(
    store,
    "info",
    "webhooks",
    `Events updated: ${chosen.length} enabled`,
  );
  return saveState(updated, registered(chosen));
};

/** First call stops it here and keeps the Slack install; the second revokes and removes it. */
export const disconnect = async (store: Store) => {
  if (store.status === "disconnected") {
    let webhooksRemoved = true;
    const token = decrypt(store.accessTokenEnc);
    if (token) {
      const data = await call("auth.revoke", {}, { token }).catch((): Rec => ({
        ok: false,
      }));
      webhooksRemoved =
        data.ok === true || LOST_ACCESS.has(text(data.error) ?? "");
    }
    await prisma.store.delete({ where: { id: store.id } });
    return { removed: true, webhooksRemoved, mappingsDisabled: true };
  }
  await pauseAlerts(store);
  await prisma.store.update({
    where: { id: store.id },
    data: { status: "disconnected" },
  });
  await addLog(
    store,
    "info",
    "auth",
    "Disconnected. Messages were paused; the Slack app stays installed.",
  );
  return { removed: false, webhooksRemoved: true, mappingsDisabled: true };
};

export const slackConnector = { verify, syncWebhooks, setEvents, disconnect };
