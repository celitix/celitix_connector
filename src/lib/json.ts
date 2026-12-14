// Helpers for reading untyped JSON (webhook bodies, upstream responses) safely.

export type Rec = Record<string, unknown>;

/** The value as a plain object, or an empty one. */
export const rec = (value: unknown): Rec =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Rec)
    : {};

/** A scalar as text; null for nothing, empty text, objects and arrays. */
export const text = (value: unknown): string | null => {
  if (value == null || value === "") return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "bigint") return value.toString();
  return null;
};

/** A request body value as trimmed text of at most `max` characters. */
export const input = (value: unknown, max: number): string =>
  (typeof value === "number" && Number.isFinite(value)) ||
  typeof value === "bigint"
    ? String(value).slice(0, max)
    : typeof value === "string"
      ? value.trim().slice(0, max)
      : "";

/** Milliseconds since the epoch, as the panel expects. */
export const ms = (date: Date | null | undefined): number | null =>
  date ? date.getTime() : null;

/** Same text for the same value, whatever the key order. */
export const stableStringify = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Rec)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};
