// Connecting Freshdesk and Freshsales accounts through their API key. Neither has a
// webhook API: the webhook is an action of a Freshdesk automation rule or a Freshsales
// workflow. For Freshdesk this service can create the rules itself; otherwise it shows
// what the user pastes into a rule or workflow of their own.
// The key is only ever sent to the account's own host (a fixed pattern per product).
import { Prisma, type Store } from "../../../generated/prisma/client";
import { decrypt, encrypt, randomId } from "../../lib/crypto";
import { env, features } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { type Rec, rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { type SafeResponse, safeRequest } from "../../lib/safeHttp";
import { addLog } from "../activity/activityLog";
import { enabledEvents } from "../integrations/catalog";
import type { EventDefinition } from "../integrations/catalog";
import {
  FRESHDESK_BODY,
  FRESHDESK_EVENTS,
  FRESHSALES_BODY,
  FRESHSALES_EVENTS,
} from "./events";

/** Set on every webhook a rule sends; one secret per account. */
export const SECRET_HEADER = "X-Celitix-Secret";
const RELEASED = ["disconnected"];

export type FreshworksPlatform = "freshdesk" | "freshsales";

interface Product {
  platform: FreshworksPlatform;
  name: string;
  events: EventDefinition[];
  body: string;
  /** Only these hosts are ever contacted with the key. */
  host: RegExp;
  suffix: string;
  /** The cheapest call that proves the key works. */
  checkPath: (host: string) => string;
  auth: (key: string) => string;
  /** Celitix can create the webhook itself (Freshdesk automation rules). */
  automatic: boolean;
}

const PRODUCTS: Record<FreshworksPlatform, Product> = {
  freshdesk: {
    platform: "freshdesk",
    name: "Freshdesk",
    events: FRESHDESK_EVENTS,
    body: FRESHDESK_BODY,
    host: /^[a-z0-9][a-z0-9-]{0,60}\.freshdesk\.com$/,
    suffix: ".freshdesk.com",
    checkPath: () => "/api/v2/tickets?per_page=1",
    auth: (key) => `Basic ${Buffer.from(`${key}:X`).toString("base64")}`,
    automatic: true,
  },
  freshsales: {
    platform: "freshsales",
    name: "Freshsales",
    events: FRESHSALES_EVENTS,
    body: FRESHSALES_BODY,
    host: /^[a-z0-9][a-z0-9-]{0,60}\.(myfreshworks\.com|freshsales\.io)$/,
    suffix: ".myfreshworks.com",
    // Suite accounts live under /crm/sales; classic ones are on the host root.
    checkPath: (host) =>
      host.endsWith(".freshsales.io")
        ? "/api/contacts/filters"
        : "/crm/sales/api/contacts/filters",
    auth: (key) => `Token token=${key}`,
    automatic: false,
  },
};

const productOf = (store: Store): Product => {
  const product = Object.hasOwn(PRODUCTS, store.platform)
    ? PRODUCTS[store.platform as FreshworksPlatform]
    : null;
  if (!product) throw new HttpError(404, "Account not found");
  return product;
};

const conflictOf = (product: Product) =>
  `This ${product.name} account is already connected to another account`;

/** Swapped in tests; production always uses the SSRF-safe client. */
export const freshworksHttp = { request: safeRequest };

const isUniqueViolation = (error: unknown) => rec(error).code === "P2002";

/** "acme", "https://acme.freshdesk.com/helpdesk" -> "acme.freshdesk.com" */
export const parseHost = (
  platform: FreshworksPlatform,
  input: unknown,
): string => {
  const product = PRODUCTS[platform];
  let host =
    (typeof input === "string" ? input : "")
      .trim()
      .toLowerCase()
      .replace(/^[a-z]+:\/\//, "")
      .split(/[/?#]/)[0] ?? "";
  if (host && !host.includes(".")) host += product.suffix;
  if (!product.host.test(host))
    throw new HttpError(
      400,
      `Enter your ${product.name} address, e.g. company${product.suffix}`,
    );
  return host;
};

const apiKey = (value: unknown) => {
  const result = typeof value === "string" ? value.trim() : "";
  if (!/^[\x21-\x7e]{10,255}$/.test(result))
    throw new HttpError(400, "Enter a valid API key");
  return result;
};

const keyOf = (store: Store) => {
  const key = decrypt(store.accessTokenEnc);
  if (!key) throw new HttpError(409, "Reconnect the account first");
  return key;
};

const send = async (
  product: Product,
  host: string,
  key: string,
  path: string,
  { method = "GET", body }: { method?: string; body?: Rec } = {},
): Promise<SafeResponse> => {
  // The host is checked again here: it comes from the database, not only from input.
  if (!product.host.test(host))
    throw new HttpError(409, "Reconnect the account first");
  try {
    return await freshworksHttp.request(`https://${host}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: product.auth(key),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new HttpError(
      502,
      `Could not reach ${product.name}: the request failed or timed out`,
    );
  }
};

/** Errors are 400 (the user's key or address) or 502; never 401, which is the panel's. */
const check = async (product: Product, host: string, key: string) => {
  const { status } = await send(product, host, key, product.checkPath(host));
  if (status === 401 || status === 403)
    throw new HttpError(
      400,
      `${product.name} rejected the API key. Use the key of an admin user.`,
    );
  if (status === 404)
    throw new HttpError(
      400,
      `${product.name} account not found. Check the address.`,
    );
  if (status < 200 || status >= 300)
    throw new HttpError(502, `${product.name} responded with ${status}`);
};

/** A Freshdesk API call; its own validation messages are passed on, secrets blanked. */
const call = async (
  store: Store,
  path: string,
  options: { method?: string; body?: Rec } = {},
): Promise<unknown> => {
  const key = keyOf(store);
  const response = await send(
    productOf(store),
    store.shopDomain,
    key,
    path,
    options,
  );
  if (response.status >= 200 && response.status < 300) {
    try {
      return response.text ? (JSON.parse(response.text) as unknown) : {};
    } catch {
      return {};
    }
  }
  let reason = `status ${response.status}`;
  try {
    const data = rec(JSON.parse(response.text));
    const details = (Array.isArray(data.errors) ? data.errors : [])
      .map((e) =>
        [text(rec(e).field), text(rec(e).message)].filter(Boolean).join(": "),
      )
      .join("; ");
    reason =
      [text(data.description) ?? text(data.message), details]
        .filter(Boolean)
        .join(" — ") || reason;
  } catch {
    // Keeps the status.
  }
  const secrets = [key, decrypt(store.webhookSecretEnc) ?? ""].filter(Boolean);
  const safe = secrets.reduce((t, s) => t.replaceAll(s, "***"), reason);
  const error = new HttpError(
    response.status === 401 || response.status === 403 ? 400 : 502,
    `Freshdesk: ${safe.slice(0, 300)}`,
  );
  Object.assign(error, { upstream: response.status });
  return Promise.reject(error);
};

const upstreamOf = (error: unknown) => Number(rec(error).upstream) || 0;

interface Status {
  registered: string[];
  failed: { topic: string; error: string }[];
  /** Our automation rules by topic, as "type:id". */
  rules: Record<string, string> | null;
  syncedAt: number;
}

const rulesOf = (store: Store): Record<string, string> | null => {
  const rules = rec(store.webhookStatus).rules;
  if (!rules || typeof rules !== "object") return null;
  return Object.fromEntries(
    Object.entries(rec(rules)).flatMap(([topic, v]) => {
      const t = text(v);
      return t && /^\d{1,2}:\d{1,20}$/.test(t) ? [[topic, t]] : [];
    }),
  );
};

/** Nothing is registered with the product itself: "registered" lists the accepted topics. */
const record = (
  store: Store,
  events: string[],
  rules: Record<string, string> | null = rulesOf(store),
) => {
  const registered = [
    ...new Set(
      productOf(store)
        .events.filter((e) => events.includes(e.event))
        .map((e) => e.topic),
    ),
  ];
  const status: Status = {
    registered,
    failed: [],
    rules,
    syncedAt: Date.now(),
  };
  return prisma.store.update({
    where: { id: store.id },
    data: { webhookStatus: status as unknown as Prisma.InputJsonValue },
  });
};

const webhookUrl = (store: Store, topic: string) =>
  `${env.PUBLIC_URL}/webhooks/freshworks/${store.id}?topic=${topic}`;

const requireWebhooks = () => {
  if (!features.webhooksEnabled)
    throw new HttpError(
      409,
      "Webhooks need PUBLIC_URL to be a public https:// address",
    );
};

export const connect = async (
  platform: FreshworksPlatform,
  userSrno: string,
  body: Rec,
): Promise<Store> => {
  const product = PRODUCTS[platform];
  const conflict = conflictOf(product);
  const host = parseHost(platform, body.domain);
  const key = apiKey(body.apiKey);
  const taken = await prisma.store.findUnique({ where: { shopDomain: host } });
  if (taken && taken.userSrno !== userSrno && !RELEASED.includes(taken.status))
    throw new HttpError(409, conflict);
  await check(product, host, key);
  const name = (text(body.name) ?? "").trim().slice(0, 100);
  const fields = {
    userSrno,
    platform,
    shopDomain: host,
    authType: "api_keys",
    accessTokenEnc: encrypt(key),
    status: "active",
    connectedAt: new Date(),
  };

  let reconnected = false;
  let store: Store;
  try {
    store = await prisma.$transaction(async (tx) => {
      const existing = await tx.store.findUnique({
        where: { shopDomain: host },
      });
      if (
        existing &&
        existing.userSrno === userSrno &&
        existing.platform === platform
      ) {
        reconnected = true;
        return tx.store.update({
          where: { id: existing.id },
          data: {
            ...fields,
            name: name || existing.name || host.split(".")[0],
            webhookSecretEnc: existing.webhookSecretEnc ?? encrypt(randomId()),
          },
        });
      }
      if (existing) {
        if (!RELEASED.includes(existing.status))
          throw new HttpError(409, conflict);
        // Released by its previous owner: its history goes with it.
        await tx.store.delete({ where: { id: existing.id } });
      }
      return tx.store.create({
        data: {
          ...fields,
          name: name || host.split(".")[0],
          webhookSecretEnc: encrypt(randomId()),
          enabledEvents: [],
        },
      });
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, conflict);
    throw error;
  }
  await addLog(
    store,
    "info",
    "auth",
    reconnected ? "Account reconnected" : "Account connected",
  );
  return record(store, enabledEvents(store));
};

export const verify = async (store: Store) => {
  await check(productOf(store), store.shopDomain, keyOf(store));
  await addLog(store, "info", "auth", "Connection verified");
  return store;
};

export const syncWebhooks = async (store: Store) => {
  await check(productOf(store), store.shopDomain, keyOf(store));
  return record(store, enabledEvents(store));
};

export const setEvents = async (store: Store, requested: unknown) => {
  const { events } = productOf(store);
  if (
    !Array.isArray(requested) ||
    requested.length > 50 ||
    requested.some((name) => !events.some((e) => e.event === name))
  ) {
    throw new HttpError(400, "Choose supported events only");
  }
  if (store.status !== "active")
    throw new HttpError(409, "Reconnect the account first");
  const chosen = [...new Set(requested as string[])];
  const removed = enabledEvents(store).filter((n) => !chosen.includes(n));
  await prisma.$transaction([
    prisma.store.update({
      where: { id: store.id },
      data: { enabledEvents: chosen },
    }),
    // Messages of an event that is no longer received are paused, not deleted.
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
  return record({ ...store, enabledEvents: chosen }, chosen);
};

/**
 * What the user pastes into a Freshdesk automation or Freshsales workflow: one address
 * per topic, the secret header and the body. Shown only to the account that owns it.
 */
export const setup = (store: Store) => {
  requireWebhooks();
  const product = productOf(store);
  const topics = [...new Set(product.events.map((e) => e.topic))];
  return {
    urls: Object.fromEntries(topics.map((t) => [t, webhookUrl(store, t)])),
    header: SECRET_HEADER,
    secret: decrypt(store.webhookSecretEnc),
    body: product.body,
    automatic: product.automatic,
    rules: rulesOf(store),
  };
};

// ---- automation rules made by us ----

/** Automation types: 1 runs on ticket creation, 4 on ticket updates. */
const RULES = [
  { type: 1, topic: "ticket.create", name: "Celitix: ticket created" },
  { type: 4, topic: "ticket.update", name: "Celitix: ticket updated" },
];

/**
 * Freshdesk does not document the event format of update rules, so the ones used by the
 * account's own rules come first, then known shapes for "a ticket changed". Freshdesk
 * wants from/to as a status number (2 open, 4 resolved, 5 closed) or "--".
 */
const UPDATE_EVENTS: Rec[][] = [
  [{ field_name: "status", from: "--", to: "--" }],
  [
    { field_name: "status", from: "--", to: 4 },
    { field_name: "status", from: "--", to: 5 },
  ],
  [{ field_name: "status", from: 2, to: 4 }],
];
const PERFORMERS = [4, 1, 2, 3].map((type) => ({ type }));

/** The status events of the account's own update rules, if any. */
const learnedEvents = async (store: Store): Promise<Rec[][]> => {
  const list = await call(store, "/api/v2/automations/4/rules").catch(() => []);
  return (Array.isArray(list) ? list : [])
    .map((rule) => rec(rule).events)
    .filter(
      (events): events is unknown[] =>
        Array.isArray(events) &&
        events.some((e) => rec(e).field_name === "status"),
    )
    .map((events) => events.map(rec).filter((e) => e.field_name === "status"))
    .slice(0, 3);
};

const ruleBody = (
  store: Store,
  rule: (typeof RULES)[number],
  events: Rec[] | null,
  performer: Rec | null,
): Rec => ({
  name: rule.name,
  active: true,
  ...(performer ? { performer } : {}),
  ...(events ? { events } : {}),
  // Freshdesk needs a condition; every ticket has one of these priorities.
  conditions: [
    {
      name: "condition_set_1",
      match_type: "any",
      properties: [
        {
          resource_type: "ticket",
          field_name: "priority",
          operator: "in",
          value: [1, 2, 3, 4],
        },
      ],
    },
  ],
  actions: [
    {
      field_name: "trigger_webhook",
      request_type: "POST",
      url: webhookUrl(store, rule.topic),
      custom_headers: { [SECRET_HEADER]: decrypt(store.webhookSecretEnc) },
      content_type: "JSON",
      content_layout: "2",
      content: FRESHDESK_BODY,
    },
  ],
});

/** Returns false when a rule may be left behind in Freshdesk. */
const removeRules = async (store: Store) => {
  let removed = true;
  for (const saved of Object.values(rulesOf(store) ?? {})) {
    const [type, id] = saved.split(":");
    try {
      await call(store, `/api/v2/automations/${type}/rules/${id}`, {
        method: "DELETE",
      });
    } catch (error) {
      // Already deleted in Freshdesk is fine.
      if (upstreamOf(error) !== 404) {
        removed = false;
        logger.warn(
          { err: error, storeId: store.id },
          "Could not remove a Freshdesk automation rule",
        );
      }
    }
  }
  return removed;
};

const createRule = async (store: Store, rule: (typeof RULES)[number]) => {
  // Update rules: every performer with every event shape, until Freshdesk accepts one.
  const attempts =
    rule.type === 4
      ? [...(await learnedEvents(store)), ...UPDATE_EVENTS].flatMap((events) =>
          PERFORMERS.map((performer) => ({ events, performer })),
        )
      : [{ events: null, performer: null }];
  const tried: string[] = [];
  for (const { events, performer } of attempts) {
    try {
      const created = rec(
        await call(store, `/api/v2/automations/${rule.type}/rules`, {
          method: "POST",
          body: ruleBody(store, rule, events, performer),
        }),
      );
      const id = text(created.id);
      if (!id || !/^\d{1,20}$/.test(id))
        throw new HttpError(502, "Freshdesk did not return a rule id");
      return `${rule.type}:${id}`;
    } catch (error) {
      const message = (error as Error).message;
      // Only an event format problem is worth another shape.
      if (!/events/i.test(message)) throw error;
      tried.push(
        `performer ${text(performer?.type) ?? "-"} ${JSON.stringify(events)} → ${message.replace(/^Freshdesk: /, "")}`,
      );
    }
  }
  throw new HttpError(
    502,
    `Freshdesk refused every event format: ${tried.join(" | ")}`.slice(0, 2000),
  );
};

/** Creates our automation rules in Freshdesk, replacing ours if any. */
export const autoSetup = async (store: Store) => {
  if (!productOf(store).automatic)
    throw new HttpError(
      400,
      `${productOf(store).name} needs the webhook added by hand`,
    );
  requireWebhooks();
  if (store.status !== "active")
    throw new HttpError(409, "Reconnect the account first");
  await removeRules(store);
  const rules: Record<string, string> = {};
  try {
    for (const rule of RULES) rules[rule.topic] = await createRule(store, rule);
  } catch (error) {
    // Keeps nothing half made.
    await removeRules(await record(store, enabledEvents(store), rules));
    await record(store, enabledEvents(store), null);
    await addLog(
      store,
      "warn",
      "webhooks",
      `Automatic setup failed: ${(error as Error).message}`,
    );
    throw error;
  }
  await addLog(
    store,
    "info",
    "webhooks",
    "Automation rules created in Freshdesk",
  );
  return record(store, enabledEvents(store), rules);
};

/** First call disconnects and keeps the history; a second call removes the account. */
export const disconnect = async (store: Store) => {
  if (store.status === "disconnected") {
    await prisma.store.delete({ where: { id: store.id } });
    return { removed: true, webhooksRemoved: true, mappingsDisabled: true };
  }
  // Rules the user made by hand stay in Freshdesk; they fail once the secret is gone.
  const webhooksRemoved =
    Boolean(rulesOf(store)) &&
    store.status === "active" &&
    (await removeRules(store));
  await prisma.$transaction([
    prisma.messageRule.updateMany({
      where: { storeId: store.id, userSrno: store.userSrno },
      data: { enabled: false },
    }),
    prisma.store.update({
      where: { id: store.id },
      data: {
        status: "disconnected",
        accessTokenEnc: null,
        webhookSecretEnc: null,
        webhookStatus: Prisma.DbNull,
      },
    }),
  ]);
  await addLog(
    store,
    webhooksRemoved ? "info" : "warn",
    "auth",
    `Disconnected.${webhooksRemoved ? "" : ` Remove the webhook in ${productOf(store).name}.`}`,
  );
  return { removed: false, webhooksRemoved, mappingsDisabled: true };
};

export const freshworksConnector = {
  verify,
  syncWebhooks,
  setEvents,
  disconnect,
  setup,
  autoSetup,
};
