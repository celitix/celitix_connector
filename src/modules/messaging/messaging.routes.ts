// WhatsApp, SMS and Slack event messages and their settings (under /api/v1/integrations).
import { Router } from "express";
import type { MessageRule, Prisma } from "../../../generated/prisma/client";
import { decrypt, encrypt, sha256 } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import { bodyOf, pathId, queryId, queryText } from "../../lib/http";
import { input, ms, rec, stableStringify } from "../../lib/json";
import { prisma } from "../../lib/prisma";
import { userOf } from "../../middleware/panelAuth";
import { enabledEvents, type EventDefinition } from "../integrations/catalog";
import { maskPhone } from "../integrations/payload";
import { eventOf, platformOf, storeEventOf } from "../integrations/platforms";
import { requireStore } from "../shopify/store.service";
import * as slack from "../slack/service";
import { CelitixError, celitix, fetchPanelApiKey } from "./celitix";
import { matches, parseConditions, storedConditions } from "./conditions";
import { asBindings, asTemplate, CHANNELS } from "./messenger";
import {
  type Bindings,
  describeWhatsappTemplate,
  recipientNumber,
  recipientsOf,
  renderMessage,
  resolveVariables,
  slackVariables,
  smsVariables,
  type Template,
} from "./templates";

const MAX_RULES = 200;

/** A plain JSON copy for a Json column (drops undefined). */
const toJson = (value: unknown) =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const MAX_NUMBERS = 10;

export const messagingRouter = Router();

// ---- settings ----
// The API key is the account's own panel key. It is copied (encrypted) because webhooks
// arrive without a panel session, and it is never returned to the browser.
const syncApiKey = async (
  authorization: string,
  userSrno: string,
): Promise<boolean> => {
  const apiKey = await fetchPanelApiKey(authorization);
  if (!apiKey) return false;
  const row = await prisma.messagingSettings.findUnique({
    where: { userSrno },
  });
  if (!row || decrypt(row.apiKeyEnc) !== apiKey) {
    await prisma.messagingSettings.upsert({
      where: { userSrno },
      create: { userSrno, apiKeyEnc: encrypt(apiKey) ?? "" },
      update: { apiKeyEnc: encrypt(apiKey) ?? "" },
    });
  }
  return true;
};

const hasSettings = async (userSrno: string) =>
  Boolean(
    await prisma.messagingSettings.findUnique({
      where: { userSrno },
      select: { userSrno: true },
    }),
  );

messagingRouter.get("/messaging/settings", async (req, res) => {
  const userSrno = userOf(req);
  const synced = await syncApiKey(req.get("authorization") ?? "", userSrno);
  res.json({
    success: true,
    data: {
      api_key_saved: await hasSettings(userSrno),
      api_key_synced: synced,
    },
  });
});

const parseWabaNumber = (value: unknown): string => {
  const number = input(value, 30).replace(/[\s+-]/g, "");
  if (!/^\d{11,15}$/.test(number))
    throw new HttpError(400, "Choose a WhatsApp business number");
  return number;
};

const whatsappTemplates = async (
  userSrno: string,
  wabaNumber: string,
): Promise<Template[]> => {
  const settings = await prisma.messagingSettings.findUnique({
    where: { userSrno },
  });
  const apiKey = settings ? decrypt(settings.apiKeyEnc) : null;
  if (!apiKey)
    throw new HttpError(409, "Generate an API key in the panel settings first");
  try {
    const list = await celitix.whatsappTemplates({ apiKey, wabaNumber });
    return list
      .map(describeWhatsappTemplate)
      .filter((t) => t.status === "APPROVED");
  } catch (error) {
    // Never 401: the panel session is fine, the saved key may not be.
    if (error instanceof CelitixError) throw new HttpError(502, error.message);
    throw error;
  }
};

messagingRouter.get("/messaging/whatsapp-templates", async (req, res) => {
  res.json({
    success: true,
    data: await whatsappTemplates(
      userOf(req),
      parseWabaNumber(queryText(req, "waba_number")),
    ),
  });
});

// ---- event messages ----
const toMessage = async (row: MessageRule) => {
  const store = await prisma.store.findFirst({
    where: { id: row.storeId, userSrno: row.userSrno },
  });
  const definition = store ? eventOf(store.platform, row.event) : null;
  let status = "paused";
  if (row.enabled) status = row.lastStatus === "failed" ? "failed" : "active";
  return {
    id: row.id,
    connection_id: row.storeId,
    event: row.event,
    event_label: definition?.label ?? row.event,
    event_enabled: store ? enabledEvents(store).includes(row.event) : false,
    channel: row.channel,
    template: row.template,
    variables: row.variables,
    conditions: row.conditions,
    enabled: row.enabled,
    status,
    tested: Boolean(row.testedAt),
    last_event_at: ms(row.lastEventAt),
  };
};

const requireRule = async (
  userSrno: string,
  id: unknown,
): Promise<MessageRule> => {
  const row = await prisma.messageRule.findFirst({
    where: { id: pathId(id, "Message"), userSrno },
  });
  if (!row) throw new HttpError(404, "Message not found");
  return row;
};

const parseSmsTemplate = (raw: unknown): Template => {
  const t = rec(raw);
  const template = {
    name: input(t.name, 100),
    message: input(t.message, 2000),
    sender_id: input(t.sender_id, 20),
    template_id: input(t.template_id, 40),
    entity_id: input(t.entity_id, 40),
  };
  if (!template.message)
    throw new HttpError(400, "Enter the DLT approved message");
  if (!/^[A-Za-z0-9-]{3,20}$/.test(template.sender_id))
    throw new HttpError(400, "Enter a valid sender ID");
  if (!/^\d{5,40}$/.test(template.template_id))
    throw new HttpError(400, "Enter the DLT template ID");
  if (!/^\d{5,40}$/.test(template.entity_id))
    throw new HttpError(400, "Enter the DLT entity ID");
  template.name ||= template.template_id;
  return { ...template, variables: smsVariables(template.message) };
};

/**
 * Where a Slack alert goes is checked with Slack, not trusted from the browser.
 * target: channel, user (direct message) or thread (reply to the Slack message itself).
 */
const parseSlackTemplate = async (
  userSrno: string,
  raw: unknown,
  store: { id: number },
  definition: EventDefinition,
): Promise<Template> => {
  const t = rec(raw);
  const workspace = await slack.requireSlack(userSrno, t.workspace_id);
  if (workspace.status !== "active")
    throw new HttpError(409, "Reconnect this Slack workspace first");
  const message = input(t.message, 3000);
  if (!message) throw new HttpError(400, "Enter the Slack message");
  const base = {
    workspace_id: workspace.id,
    workspace_name: workspace.name,
    message,
    variables: slackVariables(message),
  };
  const target = input(t.target, 10) || "channel";
  if (target === "thread") {
    if (store.id !== workspace.id || definition.event !== "message_posted") {
      throw new HttpError(
        400,
        "Thread replies work only for New Channel Message in the same workspace",
      );
    }
    return { ...base, target, name: "Thread reply" };
  }
  if (target === "user") {
    const userId = input(t.user_id, 30);
    const user = (await slack.users(userSrno, workspace.id)).find(
      (u) => u.id === userId,
    );
    if (!user) throw new HttpError(400, "Choose a Slack user");
    return {
      ...base,
      target,
      user_id: user.id,
      user_name: user.name,
      name: `@${user.name}`,
    };
  }
  if (target !== "channel")
    throw new HttpError(400, "Choose where to post in Slack");
  const channelId = input(t.channel_id, 30);
  const channel = (await slack.channels(userSrno, workspace.id)).find(
    (c) => c.id === channelId,
  );
  if (!channel) throw new HttpError(400, "Choose a Slack channel");
  if (!channel.member)
    throw new HttpError(
      400,
      `Invite the app to #${channel.name} in Slack first (/invite @app)`,
    );
  return {
    ...base,
    target,
    channel_id: channel.id,
    channel_name: channel.name,
    name: `#${channel.name}`,
  };
};

/** A Slack alert can be switched on only while its workspace (of this account) works. */
const workspaceReady = async (userSrno: string, id: unknown) => {
  const workspace = await slack.requireSlack(userSrno, id).catch(() => null);
  return workspace?.status === "active";
};

/** Optional: messages can go to fixed numbers instead of the customer. */
const parseFixedNumbers = (raw: unknown): string | null => {
  const r = rec(raw);
  if (r.type !== "fixed") return null;
  const entered = input(r.phone, 1000)
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  const numbers = entered.map(recipientNumber);
  if (!numbers.length || numbers.includes(null)) {
    throw new HttpError(
      400,
      "Enter each fixed mobile number with country code",
    );
  }
  const unique = [...new Set(numbers as string[])];
  if (unique.length > MAX_NUMBERS)
    throw new HttpError(400, `You can add at most ${MAX_NUMBERS} numbers`);
  return unique.join(",");
};

/** WhatsApp templates are read from Celitix, not trusted from the browser. */
const findWhatsappTemplate = async (
  userSrno: string,
  raw: unknown,
): Promise<Template> => {
  const t = rec(raw);
  const wabaNumber = parseWabaNumber(t.waba_number);
  const found = (await whatsappTemplates(userSrno, wabaNumber)).find(
    (x) => x.name === t.name && x.language === t.language,
  );
  if (!found) throw new HttpError(400, "Choose an approved WhatsApp template");
  if (found.unsupported) throw new HttpError(400, found.unsupported);
  return { ...found, waba_number: wabaNumber };
};

const parseBindings = (
  template: Template,
  raw: unknown,
  definition: EventDefinition,
): Bindings => {
  const values = rec(raw);
  const fields = new Set(definition.fields.map((f) => f.path));
  const bindings: Bindings = {};
  for (const { key, label } of template.variables) {
    const field = input(rec(values[key]).field, 60);
    const fixed = input(rec(values[key]).text, 1000);
    if (field) {
      if (!fields.has(field))
        throw new HttpError(
          400,
          `${field} is not available for ${definition.label}`,
        );
      bindings[key] = { field };
    } else if (fixed) {
      if (key === "header_media" && !fixed.startsWith("https://")) {
        throw new HttpError(400, "The media link must use https://");
      }
      bindings[key] = { text: fixed };
    } else {
      throw new HttpError(400, `Map a value for ${label}`);
    }
  }
  return bindings;
};

const parseRule = async (
  userSrno: string,
  body: Record<string, unknown>,
  existing?: MessageRule,
) => {
  // An existing message stays on its own store.
  const store = await requireStore(
    // The panel sends the id as a number; input() accepts both forms.
    String(existing?.storeId ?? input(body.connection_id, 12)),
    userSrno,
  );
  if (store.status === "disconnected")
    throw new HttpError(409, "Reconnect the store first");
  // Google fields follow the connected file, so they are the store's own.
  const definition = storeEventOf(store, body.event);
  if (!definition) throw new HttpError(400, "Choose a supported event");
  if (
    typeof body.channel !== "string" ||
    !Object.hasOwn(CHANNELS, body.channel)
  ) {
    throw new HttpError(400, "Choose WhatsApp, SMS or Slack");
  }
  const channel = body.channel;
  const toTeam = channel === "slack";
  const fixedTo = toTeam ? null : parseFixedNumbers(body.recipient);
  const hasPhone = definition.fields.some((f) => f.path === "customer.phone");
  if (!toTeam && !fixedTo && !hasPhone) {
    throw new HttpError(
      400,
      `"${definition.label}" has no customer mobile number. Send to a fixed number instead.`,
    );
  }
  if (!enabledEvents(store).includes(definition.event)) {
    throw new HttpError(
      409,
      `Enable "${definition.label}" for this store first`,
    );
  }
  const template =
    channel === "sms"
      ? parseSmsTemplate(body.template)
      : toTeam
        ? await parseSlackTemplate(userSrno, body.template, store, definition)
        : await findWhatsappTemplate(userSrno, body.template);
  if (fixedTo) template.fixed_to = fixedTo;
  const conditions = parseConditions(body.conditions, definition.fields);
  const variables = parseBindings(template, body.variables, definition);
  return {
    userSrno,
    storeId: store.id,
    event: definition.event,
    channel,
    template: toJson(template),
    variables: toJson(variables),
    conditions: toJson(conditions),
    // An event can send several messages, each for its own "only if"; the same template
    // under the same conditions twice is refused by a unique index.
    fingerprint: sha256(stableStringify({ template, conditions })),
  };
};

const isUniqueViolation = (error: unknown) => rec(error).code === "P2002";
const DUPLICATE =
  "This event already sends this message under the same conditions. Change the conditions or the template.";

messagingRouter.get("/messages", async (req, res) => {
  const userSrno = userOf(req);
  const storeId = queryId(req, "connection_id");
  const rows = await prisma.messageRule.findMany({
    where: { userSrno, ...(storeId ? { storeId } : {}) },
    orderBy: { id: "desc" },
  });
  res.json({ success: true, data: await Promise.all(rows.map(toMessage)) });
});

messagingRouter.post("/messages", async (req, res) => {
  const userSrno = userOf(req);
  const data = await parseRule(userSrno, bodyOf(req));
  if ((await prisma.messageRule.count({ where: { userSrno } })) >= MAX_RULES) {
    throw new HttpError(409, `You can create at most ${MAX_RULES} messages`);
  }
  try {
    const created = await prisma.messageRule.create({ data });
    res.json({ success: true, data: await toMessage(created) });
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, DUPLICATE);
    throw error;
  }
});

messagingRouter.put("/messages/:id", async (req, res) => {
  const userSrno = userOf(req);
  const existing = await requireRule(userSrno, req.params.id);
  const data = await parseRule(userSrno, bodyOf(req), existing);
  try {
    // Editing what is sent disables the message until it is previewed again.
    const { count } = await prisma.messageRule.updateMany({
      where: { id: existing.id, userSrno },
      data: {
        event: data.event,
        channel: data.channel,
        template: data.template,
        variables: data.variables,
        conditions: data.conditions,
        fingerprint: data.fingerprint,
        enabled: false,
        testedAt: null,
        lastStatus: null,
      },
    });
    if (count !== 1) throw new HttpError(404, "Message not found");
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, DUPLICATE);
    throw error;
  }
  res.json({
    success: true,
    data: await toMessage(await requireRule(userSrno, String(existing.id))),
  });
});

/** Preview with demo data. Nothing is sent. */
messagingRouter.post("/messages/:id/test", async (req, res) => {
  const userSrno = userOf(req);
  const row = await requireRule(userSrno, req.params.id);
  const store = await requireStore(String(row.storeId), userSrno);
  const template = asTemplate(row.template);
  const platform = platformOf(store.platform);
  const normalized = platform.normalize(
    row.event,
    platform.demoPayload(row.event, store),
    store,
  );
  const { values, missing } = resolveVariables(
    template.variables,
    asBindings(row.variables),
    normalized,
  );
  const errors = missing.map((label) => `No value for ${label} in the sample`);
  const toTeam = row.channel === "slack";
  if (toTeam) {
    if (!(await workspaceReady(userSrno, template.workspace_id)))
      errors.push("Reconnect the Slack workspace first");
  } else if (!(await hasSettings(userSrno)))
    errors.push("Generate an API key in the panel settings first");
  if (!errors.length) {
    await prisma.messageRule.updateMany({
      where: { id: row.id, userSrno },
      data: { testedAt: new Date() },
    });
  }
  res.json({
    success: true,
    data: {
      valid: !errors.length,
      message_sent: false,
      conditions_met: matches(storedConditions(row.conditions), normalized),
      to: toTeam
        ? `${template.workspace_name ?? "Slack"} ${template.name}`
        : recipientsOf(template, rec(normalized.customer).phone)
            .map(maskPhone)
            .join(", "),
      preview: renderMessage(row.channel, template, values),
      errors,
    },
  });
});

messagingRouter.patch("/messages/:id", async (req, res) => {
  const userSrno = userOf(req);
  const body = bodyOf(req);
  const row = await requireRule(userSrno, req.params.id);
  if (typeof body.enabled !== "boolean")
    throw new HttpError(400, "Nothing to change");
  if (body.enabled) {
    const store = await requireStore(String(row.storeId), userSrno);
    if (store.status !== "active")
      throw new HttpError(409, "Reconnect the store first");
    if (!enabledEvents(store).includes(row.event)) {
      throw new HttpError(
        409,
        `Enable "${eventOf(store.platform, row.event)?.label ?? row.event}" for this store first`,
      );
    }
    if (row.channel === "slack") {
      if (
        !(await workspaceReady(userSrno, asTemplate(row.template).workspace_id))
      )
        throw new HttpError(409, "Reconnect the Slack workspace first");
    } else if (!(await hasSettings(userSrno))) {
      throw new HttpError(
        409,
        "Generate an API key in the panel settings first",
      );
    }
  }
  await prisma.messageRule.updateMany({
    where: { id: row.id, userSrno },
    data: { enabled: body.enabled, lastStatus: null },
  });
  res.json({
    success: true,
    data: await toMessage(await requireRule(userSrno, String(row.id))),
  });
});

messagingRouter.delete("/messages/:id", async (req, res) => {
  const userSrno = userOf(req);
  const row = await requireRule(userSrno, req.params.id);
  await prisma.messageRule.deleteMany({ where: { id: row.id, userSrno } });
  res.json({ success: true, data: { deleted: true } });
});
