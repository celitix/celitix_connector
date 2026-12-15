// Template variables: reading them from a template and filling them from an event.
import { rec, text } from "../../lib/json";
import { readPath } from "./conditions";

const MEDIA = ["IMAGE", "VIDEO", "DOCUMENT"];
const POSITIONAL = /\{\{\s*(\d+)\s*\}\}/g;
export const SMS_VARIABLE = /\{#[^{}#]*#\}/g;

export interface Variable {
  key: string;
  label: string;
}

/** What is stored in a rule's `template` column. */
export interface Template {
  name: string;
  // WhatsApp
  language?: string;
  category?: string | null;
  status?: string | null;
  header_format?: string | null;
  header?: string | null;
  body?: string;
  waba_number?: string;
  // SMS
  message?: string;
  sender_id?: string;
  template_id?: string;
  entity_id?: string;
  // Slack: where the alert goes (checked with Slack when saved).
  workspace_id?: number;
  workspace_name?: string | null;
  target?: "channel" | "user" | "thread";
  channel_id?: string;
  channel_name?: string;
  user_id?: string;
  user_name?: string;
  // All
  variables: Variable[];
  /** Comma-separated numbers to send to instead of the customer. */
  fixed_to?: string;
  unsupported?: string | null;
}

/** binding: { field: "order.number" } or { text: "fixed value" }. */
export type Bindings = Record<string, { field?: string; text?: string }>;

const countPositional = (value: string | null | undefined) =>
  Math.max(
    0,
    ...[...String(value ?? "").matchAll(POSITIONAL)].map((m) => Number(m[1])),
  );

/** Celitix template -> what the panel needs to map and send it. */
export const describeWhatsappTemplate = (raw: unknown): Template => {
  const r = rec(raw);
  const components = Array.isArray(r.components) ? r.components.map(rec) : [];
  const part = (type: string) =>
    components.find((c) => (text(c.type) ?? "").toUpperCase() === type);
  const header = part("HEADER");
  const body = part("BODY");
  const format = header ? (text(header.format) ?? "TEXT").toUpperCase() : null;
  const buttonsRaw = part("BUTTONS")?.buttons;
  const buttons = (Array.isArray(buttonsRaw) ? buttonsRaw : []).map(rec);

  const variables: Variable[] = [];
  if (format && MEDIA.includes(format)) {
    variables.push({
      key: "header_media",
      label: `Header ${format.toLowerCase()} link`,
    });
  } else if (format === "TEXT") {
    for (let i = 1; i <= countPositional(text(header?.text)); i += 1) {
      variables.push({ key: `header_${i}`, label: `Header {{${i}}}` });
    }
  }
  for (let i = 1; i <= countPositional(text(body?.text)); i += 1) {
    variables.push({ key: `body_${i}`, label: `Body {{${i}}}` });
  }

  let unsupported: string | null = null;
  if ((text(r.parameter_format) ?? "").toUpperCase() === "NAMED") {
    unsupported = "Named variables are not supported";
  } else if (format && format !== "TEXT" && !MEDIA.includes(format)) {
    unsupported = "This header type is not supported";
  } else if (
    buttons.some(
      (b) =>
        /\{\{/.test(text(b.url) ?? "") ||
        /OTP|COPY_CODE|FLOW/i.test(text(b.type) ?? ""),
    )
  ) {
    unsupported = "Templates with dynamic buttons are not supported";
  } else if (["CAROUSEL", "LIMITED_TIME_OFFER"].some((t) => part(t))) {
    unsupported = "This template type is not supported";
  }

  return {
    name: text(r.name) ?? "",
    language: text(r.language) ?? "",
    category: text(r.category),
    status: text(r.status),
    header_format: format,
    header: format === "TEXT" ? (text(header?.text) ?? "") : null,
    body: text(body?.text) ?? "",
    variables,
    unsupported,
  };
};

/** Slack alerts use {{1}}, {{2}}... in their text, like a WhatsApp body. */
export const slackVariables = (message: string): Variable[] =>
  Array.from({ length: countPositional(message) }, (_, index) => ({
    key: `body_${index + 1}`,
    label: `{{${index + 1}}}`,
  }));

/** Values come from events, so Slack markup in them (e.g. <!channel>) is escaped. */
export const slackEscape = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const smsVariables = (message: string): Variable[] =>
  [...message.matchAll(SMS_VARIABLE)].map((_, index) => ({
    key: `var_${index + 1}`,
    label: `Variable ${index + 1}`,
  }));

export const resolveVariables = (
  variables: Variable[],
  bindings: Bindings,
  normalized: unknown,
) => {
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const { key, label } of variables) {
    const binding = bindings[key];
    const value = binding?.field
      ? text(readPath(normalized, binding.field))
      : (binding?.text ?? null);
    if (value == null || value === "") missing.push(label);
    else values[key] = value;
  }
  return { values, missing };
};

export const whatsappComponents = (
  template: Template,
  values: Record<string, string>,
) => {
  const components: Record<string, unknown>[] = [];
  const parameters = (prefix: string) =>
    template.variables
      .filter((v) => v.key.startsWith(`${prefix}_`) && v.key !== "header_media")
      .map((v) => ({ type: "text", text: values[v.key] ?? "" }));

  const media = values.header_media;
  if (media && template.header_format) {
    const type = template.header_format.toLowerCase();
    const link: Record<string, string> = { link: media };
    if (type === "document") link.filename = "document.pdf";
    components.push({ type: "header", parameters: [{ type, [type]: link }] });
  } else if (parameters("header").length) {
    components.push({ type: "header", parameters: parameters("header") });
  }
  if (parameters("body").length)
    components.push({ type: "body", parameters: parameters("body") });
  return components;
};

/** The message as the customer (or, for Slack, the team) will read it. */
export const renderMessage = (
  channel: string,
  template: Template,
  values: Record<string, string>,
) => {
  if (channel === "sms") {
    let index = 0;
    return (template.message ?? "").replace(SMS_VARIABLE, (match) => {
      index += 1;
      return values[`var_${index}`] ?? match;
    });
  }
  if (channel === "slack") {
    return (template.message ?? "").replace(POSITIONAL, (match, n: string) => {
      const value = values[`body_${n}`];
      return value === undefined ? match : slackEscape(value);
    });
  }
  const fill = (value: string | null | undefined, prefix: string) =>
    String(value ?? "").replace(
      POSITIONAL,
      (match, n: string) => values[`${prefix}_${n}`] ?? match,
    );
  return [fill(template.header, "header"), fill(template.body, "body")]
    .filter(Boolean)
    .join("\n");
};

/** Digits only with country code. A bare 10 digit number is treated as Indian. */
export const recipientNumber = (phone: unknown): string | null => {
  const digits = (text(phone) ?? "").replace(/\D/g, "");
  if (digits.length === 10) return `91${digits}`;
  return digits.length >= 11 && digits.length <= 15 ? digits : null;
};

/** Who a message goes to: its fixed numbers, otherwise the customer. */
export const recipientsOf = (
  template: Template,
  customerPhone: unknown,
): string[] =>
  (template.fixed_to ? template.fixed_to.split(",") : [customerPhone])
    .map(recipientNumber)
    .filter((n): n is string => Boolean(n));
