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
import {
  FORMS_EVENTS,
  googleDemoPayload,
  googleFields,
  normalizeGoogle,
  SHEETS_EVENTS,
} from "../google/events";
import {
  FRESHDESK_EVENTS,
  FRESHDESK_TOPIC_LABELS,
  freshdeskDemoPayload,
  FRESHSALES_EVENTS,
  freshsalesDemoPayload,
  normalizeFreshdesk,
  normalizeFreshsales,
} from "../freshworks/events";
import {
  CRM_EVENTS,
  crmDemoPayload,
  DESK_EVENTS,
  DESK_TOPIC_LABELS,
  deskDemoPayload,
  normalizeCrm,
  normalizeDesk,
} from "../zoho/events";
import {
  normalizeSalesforce,
  SALESFORCE_EVENTS,
  SALESFORCE_TOPIC_LABELS,
  salesforceDemoPayload,
} from "../salesforce/events";
import {
  normalizeSlack,
  SLACK_EVENTS,
  slackDemoPayload,
} from "../slack/events";
import { familyOf } from "./catalog";
import { EVENTS, type EventDefinition, type Field } from "./catalog";
import { demoPayload, normalize } from "./payload";

export interface StoreRef {
  name: string | null;
  shopDomain: string;
}

/** What a platform needs to know of a store beyond its name. */
export interface StoreLike extends StoreRef {
  platform: string;
  webhookStatus: unknown;
}

export interface Platform {
  events: EventDefinition[];
  /** Log labels for topics that stand for several events. */
  topicLabels: Record<string, string>;
  normalize: (eventKey: string, payload: Rec, store: StoreRef) => Rec;
  demoPayload: (eventKey: string, store: StoreLike) => Rec;
  /** Fields that follow the store's own file (Google's columns or questions). */
  fieldsOf?: (store: StoreLike, definition: EventDefinition) => Field[];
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
  zoho: {
    events: CRM_EVENTS,
    topicLabels: {},
    normalize: normalizeCrm,
    demoPayload: crmDemoPayload,
  },
  zohodesk: {
    events: DESK_EVENTS,
    topicLabels: DESK_TOPIC_LABELS,
    normalize: normalizeDesk,
    demoPayload: deskDemoPayload,
  },
  freshdesk: {
    events: FRESHDESK_EVENTS,
    topicLabels: FRESHDESK_TOPIC_LABELS,
    normalize: normalizeFreshdesk,
    demoPayload: freshdeskDemoPayload,
  },
  freshsales: {
    events: FRESHSALES_EVENTS,
    topicLabels: {},
    normalize: normalizeFreshsales,
    demoPayload: freshsalesDemoPayload,
  },
  salesforce: {
    events: SALESFORCE_EVENTS,
    topicLabels: SALESFORCE_TOPIC_LABELS,
    normalize: normalizeSalesforce,
    demoPayload: salesforceDemoPayload,
  },
  slack: {
    events: SLACK_EVENTS,
    topicLabels: {},
    normalize: normalizeSlack,
    demoPayload: slackDemoPayload,
  },
  googlesheets: {
    events: SHEETS_EVENTS,
    topicLabels: {},
    normalize: normalizeGoogle("googlesheets"),
    demoPayload: googleDemoPayload,
    fieldsOf: googleFields,
  },
  googleforms: {
    events: FORMS_EVENTS,
    topicLabels: {},
    normalize: normalizeGoogle("googleforms"),
    demoPayload: googleDemoPayload,
    fieldsOf: googleFields,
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
): EventDefinition | null => {
  // A catalog family (Freshworks) stands for its products' events.
  for (const member of familyOf(platform ?? "")) {
    const found = platformOf(member).events.find((e) => e.event === key);
    if (found) return found;
  }
  return null;
};

/** A store's events, with the fields of its own file where the platform has them. */
export const storeEvents = (store: StoreLike): EventDefinition[] => {
  const { events, fieldsOf } = platformOf(store.platform);
  return fieldsOf
    ? events.map((e) => ({ ...e, fields: fieldsOf(store, e) }))
    : events;
};

export const storeEventOf = (
  store: StoreLike,
  key: unknown,
): EventDefinition | null =>
  storeEvents(store).find((e) => e.event === key) ?? null;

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
