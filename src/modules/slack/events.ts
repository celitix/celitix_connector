// Slack events: catalog, the stored record and a demo record.
// Slack gives no reliable mobile number, so customer.phone is only a number written in
// the message text; other events are sent to a fixed number or posted to Slack.
import { type Rec, rec, text } from "../../lib/json";
import { type EventDefinition, field } from "../integrations/catalog";

const SENDER = [
  field("customer.name", "text"),
  field("customer.first_name", "text"),
];
const COMMON = [
  field("slack.user_name", "text"),
  field("slack.time", "date"),
  field("store.name", "text"),
  field("store.domain", "text"),
];

/** `topic` is Slack's event type; `once` limits a person (or channel) to one message. */
const BASE: Omit<EventDefinition, "topics">[] = [
  {
    group: "Messages",
    event: "message_posted",
    label: "New Channel Message",
    topic: "message",
    fields: [
      ...SENDER,
      {
        path: "customer.phone",
        type: "phone",
        label: "customer.phone (number in the message)",
      },
      field("slack.channel", "text"),
      field("slack.text", "text"),
      ...COMMON,
    ],
    once: false,
  },
  {
    group: "Channels",
    event: "channel_created",
    label: "Public Channel Created",
    topic: "channel_created",
    fields: [...SENDER, field("slack.channel", "text"), ...COMMON],
    once: true,
  },
  {
    group: "Members",
    event: "team_joined",
    label: "Member Joined Workspace",
    topic: "team_join",
    fields: [...SENDER, ...COMMON],
    once: true,
  },
];
export const SLACK_EVENTS: EventDefinition[] = BASE.map((e) => ({
  ...e,
  topics: [e.topic],
}));

/** Installation lifecycle: handled by the connector, never messaged. */
export const SLACK_LIFECYCLE = ["app_uninstalled", "tokens_revoked"];

/**
 * A mobile number: "+" and 10 to 15 digits, or an Indian mobile (6-9 and 9 more digits,
 * maybe after 91). Other bare numbers (order numbers, amounts, dates, landlines with a
 * leading 0) are not taken as phones, so nobody else is messaged.
 */
const mobileOf = (candidate: string) => {
  const digits = candidate.replace(/\D/g, "");
  if (candidate.startsWith("+"))
    return digits.length >= 10 && digits.length <= 15 ? `+${digits}` : null;
  return /^(?:91)?[6-9]\d{9}$/.test(digits) ? digits.slice(-10) : null;
};

/**
 * The first mobile number written in the text, e.g. "Call +91 90000 01234". Numbers may
 * be split by spaces or dashes, and two numbers may stand side by side.
 */
export const phoneInText = (value: unknown): string | null => {
  const source = (text(value) ?? "").slice(0, 4000);
  for (const [run] of source.matchAll(/\+?\d[\d\s-]*\d/g)) {
    const parts = run.split(/[\s-]+/);
    for (let from = 0; from < parts.length; from += 1) {
      let candidate = "";
      for (
        let to = from;
        to < parts.length && candidate.replace(/\D/g, "").length < 15;
        to += 1
      ) {
        candidate += parts[to];
        const phone = mobileOf(candidate);
        if (phone) return phone;
      }
    }
  }
  return null;
};

/**
 * Slack text uses markup ("<@U123>", "<#C123|general>", "<https://x|x>") and escapes &,
 * < and >. Plain text is wanted, so mentions show as text and nothing is escaped twice.
 */
const readable = (value: unknown) =>
  text(
    (text(value) ?? "")
      .replace(
        /<@[A-Z0-9]+(?:\|([^>]*))?>/g,
        (_, name?: string) => `@${name || "someone"}`,
      )
      .replace(
        /<#[A-Z0-9]+(?:\|([^>]*))?>/g,
        (_, name?: string) => `#${name || "channel"}`,
      )
      .replace(
        /<!(\w+)(?:\^[^|>]*)?(?:\|([^>]*))?>/g,
        (_, name: string, label?: string) => label || `@${name}`,
      )
      .replace(/<(https?:[^|>]+)(?:\|[^>]*)?>/g, "$1")
      .replace(/<(?:mailto|tel):([^|>]+)(?:\|[^>]*)?>/g, "$1")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      .trim()
      .slice(0, 1000),
  );

/** Slack time stamps are seconds ("1765180800.000100"). */
const timeOf = (ts: unknown) => {
  const time = Number(ts) * 1000;
  return ts && Number.isFinite(time) ? new Date(time).toISOString() : null;
};

/** record: { type, user: { id, name, first_name }, channel: { id, name }, text, ts, thread_ts }. */
export const normalizeSlack = (
  eventKey: string,
  record: Rec,
  store: { name: string | null; shopDomain: string },
): Rec => {
  const user = rec(record.user);
  const channel = rec(record.channel);
  const name = text(user.name);
  return {
    event: eventKey,
    store: { name: store.name ?? store.shopDomain, domain: store.shopDomain },
    customer: {
      name,
      first_name: text(user.first_name) ?? text(name?.split(" ")[0]),
      phone: phoneInText(record.text),
    },
    slack: {
      user_name: name,
      channel: text(channel.name) ? `#${text(channel.name)}` : null,
      channel_id: text(channel.id),
      text: readable(record.text),
      time: timeOf(record.ts),
      // For replies in the message's thread.
      thread_ts: text(record.thread_ts) ?? text(record.ts),
    },
  };
};

/** Synthetic message for previews. No real data. */
export const slackDemoPayload = (): Rec => ({
  type: "message",
  user: { id: "U0DEMO1234", name: "Demo User", first_name: "Demo" },
  channel: { id: "C0DEMO1234", name: "leads" },
  text: "New enquiry from Rahul, call +91 90000 01234",
  ts: "1765180800.000100",
});
