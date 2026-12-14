// LeadSquared events: catalog, payload reading and demo payload.
import { type Rec, rec, text } from "../../lib/json";
import { type EventDefinition, field } from "../integrations/catalog";
import { normalizePhone } from "../integrations/payload";

const FIELDS = [
  field("customer.name", "text"),
  field("customer.first_name", "text"),
  field("customer.phone", "phone"),
  field("customer.email", "email"),
  field("lead.id", "text"),
  field("lead.number", "text"),
  field("lead.stage", "text"),
  field("lead.source", "text"),
  field("lead.modified_at", "date"),
  field("store.name", "text"),
  field("store.domain", "text"),
];

export interface LsqEvent extends EventDefinition {
  /** LeadSquared's webhook event number. */
  code: string;
  /** The extra setting LeadSquared demands for some events. */
  properties: Rec | null;
}

/** `once` limits a lead to one message. */
const define = (
  event: string,
  label: string,
  topic: string,
  code: string,
  {
    once = false,
    properties = null,
  }: { once?: boolean; properties?: Rec | null } = {},
): LsqEvent => ({
  group: "Leads",
  event,
  label,
  topic,
  topics: [topic],
  fields: FIELDS,
  once,
  code,
  properties,
});

export const LSQ_EVENTS: LsqEvent[] = [
  define("lead_created", "Lead Created", "lead.create", "3", { once: true }),
  // Empty stages mean a change from any stage to any stage.
  define("lead_stage_changed", "Lead Stage Changed", "lead.stage", "5", {
    properties: { FromLeadStage: "", ToLeadStage: "" },
  }),
  define("lead_updated", "Lead Updated", "lead.update", "6"),
];

export const LSQ_TOPICS = LSQ_EVENTS.map((e) => e.topic);

const KEPT = [
  "ProspectID",
  "ProspectAutoId",
  "FirstName",
  "LastName",
  "Phone",
  "Mobile",
  "EmailAddress",
  "ProspectStage",
  "Source",
  "ModifiedOn",
];

const isObject = (value: unknown): value is Rec =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * The lead may arrive on its own or wrapped. Only the fields used here are kept, so
 * custom lead fields (PAN numbers and the like) are never stored; their names help to
 * diagnose.
 */
export const readLead = (body: unknown): Rec => {
  const b = rec(body);
  const record = [b.After, b.Data, b.Current, body].find(isObject) ?? {};
  const lead: Rec = {};
  for (const key of KEPT) {
    const value = record[key];
    if (typeof value === "string" || typeof value === "number")
      lead[key] = typeof value === "string" ? value.slice(0, 255) : value;
  }
  return {
    ...lead,
    received_fields: Object.keys(record)
      .slice(0, 100)
      .map((k) => k.slice(0, 64)),
  };
};

export const normalizeLead = (
  eventKey: string,
  lead: Rec,
  store: { name: string | null; shopDomain: string },
): Rec => ({
  event: eventKey,
  store: { name: store.name ?? store.shopDomain, domain: store.shopDomain },
  customer: {
    name: text(
      [text(lead.FirstName), text(lead.LastName)].filter(Boolean).join(" "),
    ),
    first_name: text(lead.FirstName),
    // LeadSquared writes numbers as "+91-9000001234".
    phone: normalizePhone(lead.Mobile) ?? normalizePhone(lead.Phone),
    email: text(lead.EmailAddress),
  },
  lead: {
    id: text(lead.ProspectID),
    number: text(lead.ProspectAutoId),
    stage: text(lead.ProspectStage),
    source: text(lead.Source),
    modified_at: text(lead.ModifiedOn),
  },
});

/** Synthetic lead for previews. No real data. */
export const lsqDemoPayload = (): Rec => ({
  ProspectID: "00000000-0000-0000-0000-000000000000",
  ProspectAutoId: "10245",
  FirstName: "Demo",
  LastName: "Lead",
  Mobile: "+91-9000001234",
  EmailAddress: "demo.lead@example.com",
  ProspectStage: "Prospect",
  Source: "Website",
  ModifiedOn: "2026-12-10 10:30:00",
});
