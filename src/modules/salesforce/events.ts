// Salesforce events: which objects are watched, what is read from them, the common field
// names and a demo record. Records are found by polling (see service.ts).
import { type Rec, text } from "../../lib/json";
import { type EventDefinition, field } from "../integrations/catalog";
import { normalizePhone } from "../integrations/payload";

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
  field("record.modified_at", "date"),
  field("store.name", "text"),
  field("store.domain", "text"),
];

interface ObjectDefinition {
  group: string;
  name: string;
  /** Has a person to message. */
  people: boolean;
  /** Asked for only when this user may read them (see readableFields). */
  fields: string[];
}

export const OBJECTS: Record<string, ObjectDefinition> = {
  Lead: {
    group: "Leads",
    name: "lead",
    people: true,
    fields: [
      "FirstName",
      "LastName",
      "Company",
      "Email",
      "Phone",
      "MobilePhone",
      "Status",
      "LeadSource",
    ],
  },
  Contact: {
    group: "Contacts",
    name: "contact",
    people: true,
    fields: [
      "FirstName",
      "LastName",
      "Email",
      "Phone",
      "MobilePhone",
      "LeadSource",
    ],
  },
  Account: {
    group: "Accounts",
    name: "account",
    people: true,
    fields: ["Name", "Phone", "Type"],
  },
  Opportunity: {
    group: "Opportunities",
    name: "opportunity",
    people: false,
    fields: ["Name", "StageName", "Amount", "CloseDate", "LeadSource"],
  },
  Case: {
    group: "Cases",
    name: "case",
    people: true,
    fields: [
      "Subject",
      "Status",
      "Priority",
      "ContactPhone",
      "ContactMobile",
      "ContactEmail",
    ],
  },
};

/** Always read: identity, timing and the watermark. */
export const SYSTEM_FIELDS = ["Id", "CreatedDate", "SystemModstamp"];

export type SalesforceEvent = EventDefinition & { object: string };

const define = (
  object: string,
  operation: "create" | "update",
): SalesforceEvent => {
  const { group, name, people } = OBJECTS[object] as ObjectDefinition;
  const created = operation === "create";
  const topic = `${object}.${operation}`;
  return {
    group,
    event: `${name}_${created ? "created" : "updated"}`,
    label: `${name[0]?.toUpperCase() ?? ""}${name.slice(1)} ${created ? "Created" : "Updated"}`,
    object,
    topic,
    topics: [topic],
    fields: people ? [...PERSON, ...RECORD] : RECORD,
    // A new record is one message, however often it is edited later.
    once: created,
  };
};

export const SALESFORCE_EVENTS: SalesforceEvent[] = Object.keys(
  OBJECTS,
).flatMap((object) => [define(object, "create"), define(object, "update")]);

export const SALESFORCE_TOPIC_LABELS: Record<string, string> =
  Object.fromEntries(SALESFORCE_EVENTS.map((e) => [e.topic, e.label]));

export const normalizeSalesforce = (
  eventKey: string,
  record: Rec,
  store: { name: string | null; shopDomain: string },
): Rec => ({
  event: eventKey,
  store: { name: store.name ?? store.shopDomain, domain: store.shopDomain },
  customer: {
    name: text(
      [text(record.FirstName), text(record.LastName)]
        .filter(Boolean)
        .join(" ") || record.Name,
    ),
    first_name: text(record.FirstName),
    phone:
      normalizePhone(record.MobilePhone) ??
      normalizePhone(record.ContactMobile) ??
      normalizePhone(record.Phone) ??
      normalizePhone(record.ContactPhone),
    email: text(record.Email) ?? text(record.ContactEmail),
  },
  record: {
    id: text(record.Id),
    title: text(record.Name) ?? text(record.Subject) ?? text(record.Company),
    status: text(record.Status) ?? text(record.StageName),
    amount: text(record.Amount),
    date: text(record.CloseDate),
    source: text(record.LeadSource),
    modified_at: text(record.SystemModstamp),
  },
});

/** Synthetic record for previews. No real data. */
export const salesforceDemoPayload = (): Rec => ({
  Id: "00Q5g00000DemoLEAA",
  FirstName: "Demo",
  LastName: "Lead",
  Company: "Demo Traders",
  MobilePhone: "+919000001234",
  Email: "demo.lead@example.com",
  Status: "Open - Not Contacted",
  LeadSource: "Web",
  Amount: 1499,
  CloseDate: "2026-12-10",
  SystemModstamp: "2026-12-09T10:30:00.000+0000",
});
