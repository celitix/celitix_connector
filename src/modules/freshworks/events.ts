// Freshdesk and Freshsales events: catalogs, payload reading and demo payloads.
// Freshdesk has no webhook API, so the webhook lives in an automation rule (made by us,
// or by the user from the setup screen). The body below is the one the rule sends, so
// this module defines the payload and reads exactly that.
import { type Rec, rec } from "../../lib/json";
import {
  type EventDefinition,
  type Field,
  field,
} from "../integrations/catalog";
import { normalizePhone } from "../integrations/payload";

const PERSON = [
  field("customer.name", "text"),
  field("customer.first_name", "text"),
  field("customer.phone", "phone"),
  field("customer.email", "email"),
];
const STORE = [field("store.name", "text"), field("store.domain", "text")];
const TICKET_FIELDS = [
  ...PERSON,
  field("ticket.id", "text"),
  field("ticket.status", "text"),
  ...STORE,
];
const CONTACT_FIELDS = [...PERSON, field("contact.id", "text"), ...STORE];

const define =
  (group: string, fields: Field[]) =>
  (
    event: string,
    label: string,
    topic: string,
    extra: Partial<EventDefinition> = {},
  ): EventDefinition => ({
    group,
    event,
    label,
    topic,
    topics: [topic],
    fields,
    once: false,
    ...extra,
  });
const ticket = define("Tickets", TICKET_FIELDS);
const contact = define("Contacts", CONTACT_FIELDS);

export const FRESHDESK_EVENTS: EventDefinition[] = [
  ticket("ticket_created", "Ticket Created", "ticket.create", { once: true }),
  ticket("ticket_resolved", "Ticket Resolved", "ticket.update", {
    status: "Resolved",
    once: true,
  }),
  ticket("ticket_closed", "Ticket Closed", "ticket.update", {
    status: "Closed",
    once: true,
  }),
  ticket("ticket_updated", "Ticket Updated", "ticket.update"),
];

/** ticket.update stands for several events, so the log names the topic. */
export const FRESHDESK_TOPIC_LABELS: Record<string, string> = {
  "ticket.update": "Ticket Updated",
};
export const FRESHDESK_TOPICS = [
  ...new Set(FRESHDESK_EVENTS.map((e) => e.topic)),
];

export const FRESHSALES_EVENTS: EventDefinition[] = [
  contact("contact_created", "Contact Created", "contact.create", {
    once: true,
  }),
  contact("contact_updated", "Contact Updated", "contact.update"),
];
export const FRESHSALES_TOPICS = FRESHSALES_EVENTS.map((e) => e.topic);

/** The body the automation rule sends (Freshdesk placeholders). */
export const FRESHDESK_BODY =
  '{"id":"{{ticket.id}}","status":"{{ticket.status}}","name":"{{ticket.requester.name}}",' +
  '"mobile":"{{ticket.requester.mobile}}","phone":"{{ticket.requester.phone}}",' +
  '"email":"{{ticket.requester.email}}"}';

/** The body the workflow sends (Freshsales placeholders). */
export const FRESHSALES_BODY =
  '{"id":"{{contact.id}}","first_name":"{{contact.first_name}}","last_name":"{{contact.last_name}}",' +
  '"mobile":"{{contact.mobile_number}}","phone":"{{contact.work_number}}","email":"{{contact.email}}"}';

const KEPT = [
  "id",
  "status",
  "name",
  "first_name",
  "last_name",
  "phone",
  "mobile",
  "email",
];

const isObject = (value: unknown): value is Rec =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Only these fields are stored; a delivery may also be wrapped as {ticket: {...}}. */
export const readPayload = (body: unknown): Rec => {
  const b = rec(body);
  const record = [b.ticket, b.contact, body].find(isObject) ?? {};
  return Object.fromEntries(
    KEPT.flatMap((key) => {
      const v = record[key];
      return typeof v === "string" || typeof v === "number"
        ? [[key, String(v).slice(0, 255)]]
        : [];
    }),
  );
};

/** An unresolved placeholder arrives empty or as the placeholder itself. */
const value = (v: unknown): string | null => {
  const result =
    typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
  return result && !result.startsWith("{{") ? result : null;
};

type StoreRef = { name: string | null; shopDomain: string };

const customerOf = (payload: Rec) => {
  const name =
    value(payload.name) ??
    value(
      [value(payload.first_name), value(payload.last_name)]
        .filter(Boolean)
        .join(" "),
    );
  return {
    name,
    first_name: value(payload.first_name) ?? name?.split(/\s+/)[0] ?? null,
    phone:
      normalizePhone(value(payload.mobile)) ??
      normalizePhone(value(payload.phone)),
    email: value(payload.email),
  };
};

const storeOf = (store: StoreRef) => ({
  name: store.name ?? store.shopDomain,
  domain: store.shopDomain,
});

export const normalizeFreshdesk = (
  eventKey: string,
  payload: Rec,
  store: StoreRef,
): Rec => ({
  event: eventKey,
  store: storeOf(store),
  customer: customerOf(payload),
  ticket: { id: value(payload.id), status: value(payload.status) },
});

export const normalizeFreshsales = (
  eventKey: string,
  payload: Rec,
  store: StoreRef,
): Rec => ({
  event: eventKey,
  store: storeOf(store),
  customer: customerOf(payload),
  contact: { id: value(payload.id) },
});

/** Synthetic ticket for previews. No real data. */
export const freshdeskDemoPayload = (eventKey: string): Rec => ({
  id: "245",
  status:
    { ticket_resolved: "Resolved", ticket_closed: "Closed" }[eventKey] ??
    "Open",
  name: "Demo Customer",
  phone: "+919000001234",
  email: "demo.customer@example.com",
});

/** Synthetic contact for previews. No real data. */
export const freshsalesDemoPayload = (): Rec => ({
  id: "10245",
  first_name: "Demo",
  last_name: "Contact",
  mobile: "+919000001234",
  email: "demo.contact@example.com",
});
