// Zoho CRM and Zoho Desk events: catalogs, payload reading and demo payloads.
import { type Rec, rec, text } from "../../lib/json";
import { type EventDefinition, field } from "../integrations/catalog";
import { normalizePhone } from "../integrations/payload";

type StoreRef = { name: string | null; shopDomain: string };

// ---- Zoho CRM ----

const PERSON = [
  field("customer.name", "text"),
  field("customer.first_name", "text"),
  field("customer.phone", "phone"),
  field("customer.email", "email"),
];
const RECORD = [
  field("record.id", "text"),
  field("record.title", "text"),
  field("record.status", "text"),
  field("record.amount", "number"),
  field("record.date", "date"),
  field("record.source", "text"),
  field("store.name", "text"),
  field("store.domain", "text"),
];

export interface CrmEvent extends EventDefinition {
  /** The Zoho CRM module (API name). */
  module: string;
}

/** `topic` is Zoho's name for the subscription; `once` limits a record to one message. */
const defineCrm = (
  module: string,
  group: string,
  name: string,
  operation: "create" | "edit",
): CrmEvent => {
  const created = operation === "create";
  const label = `${name.charAt(0).toUpperCase()}${name.slice(1)} ${created ? "Created" : "Updated"}`;
  return {
    group,
    event: `${name}_${created ? "created" : "updated"}`,
    label,
    module,
    topic: `${module}.${operation}`,
    topics: [`${module}.${operation}`],
    // Campaigns have no single person to message.
    fields: module === "Campaigns" ? RECORD : [...PERSON, ...RECORD],
    once: created,
  };
};

/** [Zoho module, heading, event name]. Zoho calls meetings "Events". */
const MODULES: [string, string, string][] = [
  ["Leads", "Leads", "lead"],
  ["Contacts", "Contacts", "contact"],
  ["Accounts", "Accounts", "account"],
  ["Deals", "Deals", "deal"],
  ["Tasks", "Tasks", "task"],
  ["Events", "Meetings", "meeting"],
  ["Calls", "Calls", "call"],
  ["Campaigns", "Campaigns", "campaign"],
];

/** The order numbers the notification channels: only append to MODULES. */
export const CRM_EVENTS: CrmEvent[] = MODULES.flatMap(
  ([module, group, name]) => [
    defineCrm(module, group, name, "create"),
    defineCrm(module, group, name, "edit"),
  ],
);

const PERSON_FIELDS = ["First_Name", "Last_Name", "Phone", "Mobile", "Email"];
const ACTIVITY_LINKS = ["Who_Id", "What_Id"];
/** Only these are requested from Zoho and stored. */
export const CRM_FIELDS: Record<string, string[]> = {
  Leads: [...PERSON_FIELDS, "Lead_Status", "Lead_Source"],
  Contacts: [...PERSON_FIELDS, "Lead_Source"],
  Accounts: ["Account_Name", "Phone"],
  Deals: ["Deal_Name", "Stage", "Amount", "Closing_Date", "Lead_Source"],
  Tasks: ["Subject", "Status", "Due_Date"],
  Events: ["Event_Title", "Start_DateTime"],
  Calls: ["Subject", "Call_Start_Time"],
  Campaigns: ["Campaign_Name", "Status", "Start_Date"],
};
/** Lookups that lead to the person of a record without its own phone number. */
export const CRM_LINKS: Record<string, string[]> = {
  Deals: ["Contact_Name"],
  Tasks: ACTIVITY_LINKS,
  Events: ACTIVITY_LINKS,
  Calls: ACTIVITY_LINKS,
};
export const CRM_PERSON_FIELDS = PERSON_FIELDS;

const first = (...values: unknown[]) =>
  values.map(text).find((v) => v !== null) ?? null;

export const normalizeCrm = (
  eventKey: string,
  record: Rec,
  store: StoreRef,
): Rec => ({
  event: eventKey,
  store: { name: store.name ?? store.shopDomain, domain: store.shopDomain },
  customer: {
    name: first(
      [text(record.First_Name), text(record.Last_Name)]
        .filter(Boolean)
        .join(" "),
      record.Account_Name,
    ),
    first_name: text(record.First_Name),
    phone: normalizePhone(record.Mobile) ?? normalizePhone(record.Phone),
    email: text(record.Email),
  },
  record: {
    id: text(record.id),
    title: first(
      record.Deal_Name,
      record.Subject,
      record.Event_Title,
      record.Campaign_Name,
      record.Account_Name,
    ),
    status: first(record.Lead_Status, record.Stage, record.Status),
    amount: text(record.Amount),
    date: first(
      record.Due_Date,
      record.Start_DateTime,
      record.Call_Start_Time,
      record.Closing_Date,
      record.Start_Date,
    ),
    source: text(record.Lead_Source),
  },
});

/** Synthetic record for previews. No real data. */
export const crmDemoPayload = (): Rec => ({
  id: "1000000010245",
  First_Name: "Demo",
  Last_Name: "Lead",
  Mobile: "+919000001234",
  Email: "demo.lead@example.com",
  Lead_Status: "Contacted",
  Subject: "Demo follow-up",
  Amount: 1499,
  Due_Date: "2026-12-10",
  Lead_Source: "Website",
});

// ---- Zoho Desk ----

const DESK_FIELDS = [
  field("customer.name", "text"),
  field("customer.first_name", "text"),
  field("customer.phone", "phone"),
  field("customer.email", "email"),
  field("ticket.id", "text"),
  field("ticket.number", "text"),
  field("ticket.subject", "text"),
  field("ticket.status", "text"),
  field("store.name", "text"),
  field("store.domain", "text"),
];

const defineDesk = (
  group: string,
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
  fields: DESK_FIELDS,
  once: false,
  ...extra,
});

export const DESK_EVENTS: EventDefinition[] = [
  defineDesk("Tickets", "ticket_created", "Ticket Created", "Ticket_Add", {
    once: true,
  }),
  defineDesk("Tickets", "ticket_closed", "Ticket Closed", "Ticket_Update", {
    status: "Closed",
    once: true,
  }),
  defineDesk("Tickets", "ticket_updated", "Ticket Updated", "Ticket_Update"),
  defineDesk("Contacts", "contact_created", "Contact Created", "Contact_Add", {
    once: true,
  }),
  defineDesk(
    "Contacts",
    "contact_updated",
    "Contact Updated",
    "Contact_Update",
  ),
];

/** Topics that stand for several events are logged under these labels. */
export const DESK_TOPIC_LABELS: Record<string, string> = {
  Ticket_Update: "Ticket Updated",
};
export const DESK_TOPICS = [...new Set(DESK_EVENTS.map((e) => e.topic))];

const DESK_PERSON = ["firstName", "lastName", "phone", "mobile", "email"];

/** Only the named text and number fields, shortened. */
export const pick = (source: unknown, names: string[]): Rec => {
  const s = rec(source);
  return Object.fromEntries(
    names.flatMap((n): [string, string | number][] => {
      const v = s[n];
      if (typeof v === "string") return [[n, v.slice(0, 255)]];
      return typeof v === "number" ? [[n, v]] : [];
    }),
  );
};

/** Only the fields used here are stored; custom ticket fields never are. */
export const readDeskPayload = (payload: unknown): Rec => {
  const p = rec(payload);
  return {
    ...pick(p, ["id", "ticketNumber", "subject", "status", ...DESK_PERSON]),
    ...(p.contact ? { contact: pick(p.contact, DESK_PERSON) } : {}),
  };
};

export const normalizeDesk = (
  eventKey: string,
  payload: Rec,
  store: StoreRef,
): Rec => {
  const person = payload.contact ? rec(payload.contact) : payload;
  return {
    event: eventKey,
    store: { name: store.name ?? store.shopDomain, domain: store.shopDomain },
    customer: {
      name: text(
        [text(person.firstName), text(person.lastName)]
          .filter(Boolean)
          .join(" "),
      ),
      first_name: text(person.firstName),
      phone:
        normalizePhone(person.mobile) ??
        normalizePhone(person.phone ?? payload.phone),
      email: first(person.email, payload.email),
    },
    ticket: {
      id: text(payload.id),
      number: text(payload.ticketNumber),
      subject: text(payload.subject),
      status: text(payload.status),
    },
  };
};

/** Synthetic ticket for previews. No real data. */
export const deskDemoPayload = (eventKey: string): Rec => ({
  id: "1000000010245",
  ticketNumber: "245",
  subject: "Demo request",
  status: eventKey === "ticket_closed" ? "Closed" : "Open",
  contact: { firstName: "Demo", lastName: "Customer", mobile: "+919000001234" },
});
