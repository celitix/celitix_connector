// Google Sheets and Google Forms events: catalog, per-source fields, payloads.
// A payload is { id, submitted_at?, phone, columns: [{ key, name, value }], change? },
// built by the sync from the columns or questions the user connected.
import { type Rec, rec, text } from "../../lib/json";
import type { EventDefinition, Field } from "../integrations/catalog";
import { normalizePhone } from "../integrations/payload";

const MAX_COLUMNS = 50;

const rowEvent = (
  event: string,
  label: string,
  topic: string,
  once: boolean,
): EventDefinition => ({
  group: "Rows",
  event,
  label,
  topic,
  topics: [topic],
  fields: [],
  once,
});

/**
 * Sheets have no row notifications of their own: each check compares the rows with the
 * values seen last time.
 */
export const SHEETS_EVENTS: EventDefinition[] = [
  rowEvent("row_ready", "New Row Ready", "row.ready", true),
  rowEvent("row_updated", "Row Updated", "row.updated", false),
  rowEvent(
    "column_changed",
    "Column Value Changed",
    "row.column_changed",
    false,
  ),
  rowEvent("row_deleted", "Row Deleted", "row.deleted", true),
];
export const FORMS_EVENTS: EventDefinition[] = [
  {
    group: "Responses",
    event: "response_submitted",
    label: "Response Submitted",
    topic: "response.new",
    topics: ["response.new"],
    fields: [],
    once: true,
  },
];

export interface Column {
  key: string;
  name: string;
}

/** The connected sheet tab or form, kept with the store's sync state. */
export interface Source {
  fileId: string;
  name: string;
  phoneKey: string;
  columns: Column[];
  paused: boolean;
  // Sheets
  idKey?: string;
  watchKey?: string | null;
  sheetId?: number;
  tabTitle?: string;
  lastColumn?: string;
  // Forms: responses created before `cutoff` are never sent; `cursor` is the last seen.
  cutoff?: number;
  cursor?: number;
}

export const sourceOf = (store: { webhookStatus: unknown }): Source | null => {
  const s = rec(rec(store.webhookStatus).source);
  if (typeof s.fileId !== "string" || !Array.isArray(s.columns)) return null;
  return s as unknown as Source;
};

type Thing = "row" | "response";
const thingOf = (platform: string): Thing =>
  platform === "googleforms" ? "response" : "row";

/** Field keys must be safe path parts: a sheet column letter, or "q_" + a question id. */
const fieldKey = (key: string) => (/^[A-Z]{1,3}$/.test(key) ? key : `q_${key}`);

const field = (path: string, type: Field["type"], label = path): Field => ({
  path,
  type,
  label,
});

/** What changed, for the update events. */
const CHANGE_FIELDS: Record<string, [string, string][]> = {
  row_updated: [["change.columns", "Changed columns"]],
  column_changed: [
    ["change.column", "Watched column"],
    ["change.old_value", "Previous value"],
    ["change.new_value", "New value"],
  ],
};

/** Fields follow the connected columns or questions, labelled with their titles. */
export const googleFields = (
  store: { platform: string; webhookStatus: unknown },
  definition: EventDefinition,
): Field[] => {
  const thing = thingOf(store.platform);
  const columns = sourceOf(store)?.columns ?? [];
  return [
    field("customer.phone", "phone"),
    field("customer.name", "text"),
    field("customer.first_name", "text"),
    field("customer.email", "email"),
    field(`${thing}.id`, "text"),
    ...(thing === "response" ? [field("response.submitted_at", "date")] : []),
    ...columns.map((c) =>
      field(
        `${thing}.${fieldKey(c.key)}`,
        "text",
        `${thing}.${fieldKey(c.key)} (${c.name})`,
      ),
    ),
    ...(CHANGE_FIELDS[definition.event] ?? []).map(([path, label]) =>
      field(path, "text", `${path} (${label})`),
    ),
    field("store.name", "text"),
    field("store.domain", "text"),
  ];
};

const clip = (value: unknown, limit = 500): string | null => {
  const result =
    value == null
      ? ""
      : typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean"
        ? String(value).trim()
        : "";
  return result ? result.slice(0, limit) : null;
};

export interface Change {
  columns?: string;
  column?: string;
  oldValue?: string;
  newValue?: string;
}

export const buildPayload = (p: {
  id: string;
  submittedAt?: string | null;
  phone: string | null | undefined;
  columns: { key: string; name: string; value: string }[];
  change?: Change;
}): Rec => ({
  id: clip(p.id, 200),
  ...(p.change
    ? {
        change: {
          columns: clip(p.change.columns),
          column: clip(p.change.column, 100),
          old_value: clip(p.change.oldValue),
          new_value: clip(p.change.newValue),
        },
      }
    : {}),
  ...(p.submittedAt ? { submitted_at: clip(p.submittedAt, 40) } : {}),
  phone: clip(p.phone, 40),
  columns: p.columns.slice(0, MAX_COLUMNS).map((c) => ({
    key: String(c.key).slice(0, 40),
    name: clip(c.name, 100) ?? c.key,
    value: clip(c.value),
  })),
});

interface PayloadColumn {
  key: string;
  name: string;
  value: string | null;
}
const columnsOf = (payload: Rec): PayloadColumn[] =>
  (Array.isArray(payload.columns) ? payload.columns : []).map((c) => {
    const r = rec(c);
    return {
      key: text(r.key) ?? "",
      name: text(r.name) ?? "",
      value: clip(r.value),
    };
  });

/** Name and email are found by the titles; the phone is the column the user chose. */
const find = (columns: PayloadColumn[], pattern: RegExp) =>
  columns.find((c) => pattern.test(c.name) && c.value)?.value ?? null;

export const normalizeGoogle =
  (platform: "googlesheets" | "googleforms") =>
  (
    eventKey: string,
    payload: Rec,
    store: { name: string | null; shopDomain: string },
  ): Rec => {
    const thing = thingOf(platform);
    const columns = columnsOf(payload);
    const first = find(columns, /first ?name/i);
    const name = find(
      columns.filter((c) => !/(last|sur) ?name|company|business/i.test(c.name)),
      /name/i,
    );
    return {
      event: eventKey,
      store: { name: store.name ?? store.shopDomain, domain: store.shopDomain },
      customer: {
        name,
        first_name: first ?? (name ? (name.split(/\s+/)[0] ?? null) : null),
        phone: normalizePhone(payload.phone),
        email: find(columns, /e-?mail/i),
      },
      change: rec(payload.change),
      [thing]: {
        id: clip(payload.id, 200),
        ...(thing === "response"
          ? { submitted_at: clip(payload.submitted_at, 40) }
          : {}),
        ...Object.fromEntries(columns.map((c) => [fieldKey(c.key), c.value])),
      },
    };
  };

/** Sample values for the connected columns, for message previews. */
export const googleDemoPayload = (
  _eventKey: string,
  store: { platform: string; webhookStatus: unknown },
): Rec => {
  const source = sourceOf(store);
  const columns = source?.columns ?? [];
  const sample =
    columns.find((c) => c.key === source?.watchKey) ?? columns[0] ?? null;
  return {
    id: store.platform === "googleforms" ? "ACYDBNjDemoResponse" : "L001",
    change: {
      columns:
        columns
          .slice(0, 2)
          .map((c) => c.name)
          .join(", ") || "City",
      column: sample?.name ?? "Status",
      old_value: "Old value",
      new_value: "New value",
    },
    submitted_at: "2026-01-01T10:00:00.000Z",
    phone: "+919000001234",
    columns: columns.map((c) => ({
      key: c.key,
      name: c.name,
      value:
        c.key === source?.phoneKey
          ? "+919000001234"
          : `Sample ${c.name}`.slice(0, 100),
    })),
  };
};
