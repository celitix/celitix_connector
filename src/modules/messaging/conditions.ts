// "Only if" conditions on the fields of an event. A condition is { field, operator, value };
// all of a list must be true.
import { HttpError } from "../../lib/errors";
import { rec, text } from "../../lib/json";
import type { Field } from "../integrations/catalog";

const DAY_MS = 86_400_000;
export const MAX_CONDITIONS = 10;

type InputKind =
  "none" | "text" | "number" | "years" | "range" | "list" | "days" | "date";

/** The ids are stored in rules, so they must not change. */
export const OPERATORS: {
  value: string;
  label: string;
  input: InputKind;
  placeholder: string;
}[] = [
  { value: "equals", label: "is", input: "text", placeholder: "Value" },
  { value: "not_equals", label: "is not", input: "text", placeholder: "Value" },
  { value: "contains", label: "contains", input: "text", placeholder: "Value" },
  {
    value: "not_contains",
    label: "does not contain",
    input: "text",
    placeholder: "Value",
  },
  {
    value: "starts_with",
    label: "starts with",
    input: "text",
    placeholder: "Value",
  },
  { value: "is_empty", label: "is empty", input: "none", placeholder: "" },
  { value: "exists", label: "is not empty", input: "none", placeholder: "" },
  {
    value: "greater_than",
    label: "greater than (number)",
    input: "number",
    placeholder: "1000",
  },
  {
    value: "less_than",
    label: "less than (number)",
    input: "number",
    placeholder: "1000",
  },
  {
    value: "between",
    label: "between (min,max)",
    input: "range",
    placeholder: "500,2000",
  },
  {
    value: "one_of",
    label: "is one of (comma list)",
    input: "list",
    placeholder: "paid, pending",
  },
  {
    value: "in_last_days",
    label: "in the last N days",
    input: "days",
    placeholder: "7",
  },
  {
    value: "not_in_last_days",
    label: "not in the last N days",
    input: "days",
    placeholder: "7",
  },
  {
    value: "on_or_after",
    label: "on or after date",
    input: "date",
    placeholder: "2026-12-31",
  },
  {
    value: "before",
    label: "before date",
    input: "date",
    placeholder: "2026-12-31",
  },
  { value: "age_below", label: "age below", input: "years", placeholder: "18" },
  { value: "age_above", label: "age above", input: "years", placeholder: "60" },
  {
    value: "age_between",
    label: "age between (min,max)",
    input: "range",
    placeholder: "20,35",
  },
];

export interface Condition {
  field: string;
  operator: string;
  value: string;
}

/** Own properties only, so "__proto__" and friends never resolve. */
export const readPath = (source: unknown, path: string): unknown => {
  let current: unknown = source;
  for (const part of path.split(".")) {
    if (
      current == null ||
      typeof current !== "object" ||
      !Object.hasOwn(current, part)
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
};

/** 1499, "1499.00" and "1,49,900" are numbers; "12 pcs" and "" are not. */
export const toNumber = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const t = (text(value) ?? "").trim().replace(/,/g, "");
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i;
const DAY_FIRST = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/;

const validDay = (year: number, month: number, day: number): number | null => {
  const time = Date.UTC(year, month - 1, day);
  const date = new Date(time);
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? time
    : null;
};

/**
 * A moment in time from ISO text, epoch seconds or milliseconds, or "25/12/2026"
 * (day first). Times without a zone are read as UTC.
 */
export const toTime = (value: unknown): number | null => {
  const t = (text(value) ?? "").trim();
  if (typeof value === "number" || /^\d{9,13}$/.test(t)) {
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n < 1e11 ? n * 1000 : n;
  }
  if (!t || t.length > 60) return null;
  if (ISO_DATE.test(t)) {
    const [y = 0, m = 0, d = 0] = t.split("-").map(Number);
    return validDay(y, m, d);
  }
  const dayFirst = DAY_FIRST.exec(t);
  if (dayFirst)
    return validDay(
      Number(dayFirst[3]),
      Number(dayFirst[2]),
      Number(dayFirst[1]),
    );
  if (ISO_DATETIME.test(t)) {
    const iso = t.replace(" ", "T");
    const time = Date.parse(
      /(Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : `${iso}Z`,
    );
    return Number.isNaN(time) ? null : time;
  }
  return null;
};

export const ageAt = (born: number, now: number): number | null => {
  if (born > now) return null;
  const from = new Date(born);
  const to = new Date(now);
  let years = to.getUTCFullYear() - from.getUTCFullYear();
  if (
    to.getUTCMonth() < from.getUTCMonth() ||
    (to.getUTCMonth() === from.getUTCMonth() &&
      to.getUTCDate() < from.getUTCDate())
  ) {
    years -= 1;
  }
  return years;
};

export const parseRange = (value: string): [number, number] | null => {
  const parts = value.split(",");
  if (parts.length !== 2) return null;
  const [min, max] = parts.map(toNumber);
  return min == null || max == null || min > max ? null : [min, max];
};

const listOf = (value: string) =>
  value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

const YES_WHEN_BLANK = new Set([
  "not_equals",
  "not_contains",
  "not_in_last_days",
]);

const isBlank = (value: unknown) =>
  value == null || value === "" || (Array.isArray(value) && value.length === 0);

const same = (a: string, b: string): boolean => {
  // "0987" is an id or a phone number, not the number 987.
  const plain = (v: string) => !/^\s*-?0\d/.test(v);
  const [x, y] =
    plain(a) && plain(b) ? [toNumber(a), toNumber(b)] : [null, null];
  return x != null && y != null
    ? x === y
    : a.trim().toLowerCase() === b.trim().toLowerCase();
};

const check = (
  { operator, value }: Condition,
  actual: unknown,
  now: number,
): boolean => {
  const blank = isBlank(actual);
  if (operator === "is_empty") return blank;
  if (operator === "exists") return !blank;
  if (blank) return YES_WHEN_BLANK.has(operator);

  const isObject = typeof actual === "object";
  const actualText = isObject ? JSON.stringify(actual) : (text(actual) ?? "");
  const left = actualText.trim().toLowerCase();
  const right = value.trim().toLowerCase();
  switch (operator) {
    case "equals":
      return isObject ? left === right : same(actualText, value);
    case "not_equals":
      return isObject ? left !== right : !same(actualText, value);
    case "contains":
      return left.includes(right);
    case "not_contains":
      return !left.includes(right);
    case "starts_with":
      return left.startsWith(right);
    case "one_of":
      return !isObject && listOf(value).some((item) => same(actualText, item));
    case "greater_than":
    case "less_than": {
      const [a, b] = [toNumber(actual), toNumber(value)];
      if (a == null || b == null) return false;
      return operator === "greater_than" ? a > b : a < b;
    }
    case "between": {
      const range = parseRange(value);
      const n = toNumber(actual);
      return (
        Boolean(range) &&
        n != null &&
        range !== null &&
        n >= range[0] &&
        n <= range[1]
      );
    }
    case "in_last_days":
    case "not_in_last_days": {
      const time = toTime(actual);
      const days = toNumber(value);
      const inside =
        time != null &&
        days != null &&
        time <= now + 60_000 &&
        time >= now - days * DAY_MS;
      return operator === "in_last_days" ? inside : !inside;
    }
    case "on_or_after":
    case "before": {
      const time = toTime(actual);
      const limit = toTime(value);
      if (time == null || limit == null) return false;
      return operator === "on_or_after" ? time >= limit : time < limit;
    }
    case "age_below":
    case "age_above":
    case "age_between": {
      const born = toTime(actual);
      const age = born == null ? null : ageAt(born, now);
      if (age == null) return false;
      if (operator === "age_between") {
        const range = parseRange(value);
        return range !== null && age >= range[0] && age <= range[1];
      }
      const limit = toNumber(value);
      if (limit == null) return false;
      return operator === "age_below" ? age < limit : age > limit;
    }
    default:
      return false;
  }
};

/** `source` is what the field paths are read from; a missing field is blank. */
export const matches = (
  conditions: Condition[],
  source: unknown,
  now = Date.now(),
): boolean => conditions.every((c) => check(c, readPath(source, c.field), now));

const valueOf = (spec: (typeof OPERATORS)[number], raw: unknown): string => {
  if (spec.input === "none") return "";
  const value = (text(raw) ?? "").trim();
  if (!value) throw new HttpError(400, `Enter a value for "${spec.label}"`);
  if (value.length > 255)
    throw new HttpError(
      400,
      "A condition value must be at most 255 characters",
    );
  switch (spec.input) {
    case "number":
      if (toNumber(value) == null)
        throw new HttpError(400, `"${spec.label}" needs a number`);
      break;
    case "years":
      if (!/^\d{1,3}$/.test(value) || Number(value) > 150) {
        throw new HttpError(
          400,
          `"${spec.label}" needs a whole number of years`,
        );
      }
      break;
    case "days":
      if (
        !/^\d{1,4}$/.test(value) ||
        Number(value) < 1 ||
        Number(value) > 3650
      ) {
        throw new HttpError(
          400,
          `"${spec.label}" needs a number of days from 1 to 3650`,
        );
      }
      break;
    case "range":
      if (!parseRange(value)) {
        throw new HttpError(
          400,
          `"${spec.label}" needs two numbers, the smaller first, like ${spec.placeholder}`,
        );
      }
      break;
    case "list":
      if (listOf(value).length === 0 || listOf(value).length > 50) {
        throw new HttpError(
          400,
          `"${spec.label}" needs 1 to 50 values separated by commas`,
        );
      }
      break;
    case "date":
      if (!ISO_DATE.test(value) || toTime(value) == null) {
        throw new HttpError(
          400,
          `"${spec.label}" needs a date like ${spec.placeholder}`,
        );
      }
      break;
    default:
  }
  return value;
};

/** Checks what the panel sent. Only the event's own fields can be named. */
export const parseConditions = (
  value: unknown = [],
  fields: Field[],
): Condition[] => {
  if (!Array.isArray(value) || value.length > MAX_CONDITIONS) {
    throw new HttpError(
      400,
      `Conditions must be a list of at most ${MAX_CONDITIONS} items`,
    );
  }
  const allowed = new Set(fields.map((f) => f.path));
  return value.map((item) => {
    const condition = rec(item);
    const field =
      typeof condition.field === "string" ? condition.field.trim() : "";
    if (!field || field.length > 100)
      throw new HttpError(400, "Choose a field for every condition");
    if (!allowed.has(field)) {
      throw new HttpError(
        400,
        `"${field.slice(0, 60)}" is not a field of this event`,
      );
    }
    const spec = OPERATORS.find((o) => o.value === condition.operator);
    if (!spec) throw new HttpError(400, "Unknown condition operator");
    return {
      field,
      operator: spec.value,
      value: valueOf(spec, condition.value),
    };
  });
};

/** Stored conditions back to their type; anything malformed is dropped. */
export const storedConditions = (value: unknown): Condition[] =>
  (Array.isArray(value) ? value : []).map((c) => ({
    field: text(rec(c).field) ?? "",
    operator: text(rec(c).operator) ?? "",
    value: text(rec(c).value) ?? "",
  }));
