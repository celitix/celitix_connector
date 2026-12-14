// What differs between connectors once a store is saved: its events, how its payloads
// read, and its demo data.
import { type Rec, text } from "../../lib/json";
import {
  normalizeWoo,
  WOO_EVENTS,
  WOO_TOPIC_LABELS,
  wooDemoPayload,
} from "../woocommerce/events";
import {
  LSQ_EVENTS,
  lsqDemoPayload,
  normalizeLead,
} from "../leadsquared/events";
import { EVENTS, type EventDefinition } from "./catalog";
import { demoPayload, normalize } from "./payload";

export interface StoreRef {
  name: string | null;
  shopDomain: string;
}

export interface Platform {
  events: EventDefinition[];
  /** Log labels for topics that stand for several events. */
  topicLabels: Record<string, string>;
  normalize: (eventKey: string, payload: Rec, store: StoreRef) => Rec;
  demoPayload: (eventKey: string) => Rec;
}

const SHOPIFY: Platform = {
  events: EVENTS,
  topicLabels: {},
  normalize,
  demoPayload,
};

const BY_NAME: Record<string, Platform> = {
  shopify: SHOPIFY,
  woocommerce: {
    events: WOO_EVENTS,
    topicLabels: WOO_TOPIC_LABELS,
    normalize: normalizeWoo,
    demoPayload: wooDemoPayload,
  },
  leadsquared: {
    events: LSQ_EVENTS,
    topicLabels: {},
    normalize: normalizeLead,
    demoPayload: lsqDemoPayload,
  },
};

/** Stores saved before the platform column default to Shopify. */
export const platformOf = (platform: string | null | undefined): Platform =>
  platform && Object.hasOwn(BY_NAME, platform)
    ? (BY_NAME[platform] as Platform)
    : SHOPIFY;

export const eventOf = (
  platform: string | null | undefined,
  key: unknown,
): EventDefinition | null =>
  platformOf(platform).events.find((e) => e.event === key) ?? null;

/** Every event one delivery stands for (e.g. an order update with a new status). */
export const eventsForDelivery = (
  platform: string | null | undefined,
  topic: string,
  payload: Rec,
): EventDefinition[] =>
  platformOf(platform).events.filter(
    (e) =>
      e.topics.includes(topic) &&
      (!e.status || e.status === text(payload.status)),
  );

/** The log label of a delivery: its event, or the topic when it stands for several. */
export const topicLabel = (
  platform: string | null | undefined,
  topic: string,
): { event: string | null; label: string } => {
  const { events, topicLabels } = platformOf(platform);
  const label = topicLabels[topic];
  if (label) return { event: null, label };
  const definition = events.find((e) => e.topic === topic);
  return {
    event: definition?.event ?? null,
    label: definition?.label ?? topic,
  };
};
