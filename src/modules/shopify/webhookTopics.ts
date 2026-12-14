// Webhook topics and subscription management.
import { env } from "../../lib/env";
import { rec, text } from "../../lib/json";
import { shopifyClient } from "./adminClient";

export const UNINSTALL_TOPIC = "app/uninstalled";

/** Configured in the Shopify app settings, not through the Admin API. */
export const COMPLIANCE_TOPICS = [
  "customers/data_request",
  "customers/redact",
  "shop/redact",
];

export interface WebhookStatus {
  registered: string[];
  failed: { topic: string; error: string }[];
  syncedAt: number;
}

const toEnum = (topic: string) => topic.replace("/", "_").toUpperCase();

export const webhookUri = () => `${env.PUBLIC_URL}/webhooks/shopify`;

interface Subscription {
  id: string;
  topic: string;
  uri: string;
}

const listOwn = async (storeId: number): Promise<Subscription[]> => {
  const data = await shopifyClient.query(
    storeId,
    `query Subscriptions {
      webhookSubscriptions(first: 100) { nodes { id topic uri } }
    }`,
  );
  const nodes = rec(rec(data).webhookSubscriptions).nodes;
  return (Array.isArray(nodes) ? nodes : [])
    .map((n) => ({
      id: text(rec(n).id) ?? "",
      topic: text(rec(n).topic) ?? "",
      uri: text(rec(n).uri) ?? "",
    }))
    .filter((n) => n.id && n.uri === webhookUri());
};

const unsubscribe = (storeId: number, id: string) =>
  shopifyClient.query(
    storeId,
    `mutation Unsubscribe($id: ID!) {
      webhookSubscriptionDelete(id: $id) { userErrors { message } }
    }`,
    { id },
  );

/**
 * Makes our subscriptions match `topics`. Idempotent. A topic can fail on its own
 * (missing scope or protected data approval), so failures are collected.
 */
export const syncWebhooks = async (
  storeId: number,
  topics: string[],
): Promise<WebhookStatus> => {
  const wanted = [...new Set([UNINSTALL_TOPIC, ...topics])];
  const wantedEnums = new Set(wanted.map(toEnum));
  const existing = await listOwn(storeId);
  const present = new Set(existing.map((node) => node.topic));
  const registered: string[] = [];
  const failed: WebhookStatus["failed"] = [];

  for (const node of existing) {
    if (!wantedEnums.has(node.topic)) await unsubscribe(storeId, node.id);
  }
  for (const topic of wanted) {
    if (present.has(toEnum(topic))) {
      registered.push(topic);
      continue;
    }
    try {
      const data = await shopifyClient.query(
        storeId,
        `mutation Subscribe($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
          webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
            webhookSubscription { id }
            userErrors { field message }
          }
        }`,
        { topic: toEnum(topic), sub: { uri: webhookUri() } },
      );
      const errors = rec(rec(data).webhookSubscriptionCreate).userErrors;
      if (Array.isArray(errors) && errors.length) {
        failed.push({
          topic,
          error: errors
            .map((e) => text(rec(e).message) ?? "")
            .join("; ")
            .slice(0, 300),
        });
      } else {
        registered.push(topic);
      }
    } catch (error) {
      failed.push({
        topic,
        error: error instanceof Error ? error.message.slice(0, 300) : "Failed",
      });
    }
  }
  return { registered, failed, syncedAt: Date.now() };
};

export const removeWebhooks = async (storeId: number): Promise<void> => {
  for (const node of await listOwn(storeId))
    await unsubscribe(storeId, node.id);
};

export const parseWebhookStatus = (value: unknown): WebhookStatus | null => {
  const v = rec(value);
  if (!Array.isArray(v.registered) || !Array.isArray(v.failed)) return null;
  return {
    registered: v.registered.map((t) => text(t) ?? ""),
    failed: v.failed.map((f) => ({
      topic: text(rec(f).topic) ?? "",
      error: text(rec(f).error) ?? "",
    })),
    syncedAt: Number(v.syncedAt) || 0,
  };
};
