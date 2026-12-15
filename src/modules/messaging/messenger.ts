// Sends the WhatsApp, SMS and Slack messages configured for a received event.
import type { Event, Store } from "../../../generated/prisma/client";
import { decrypt, sha256 } from "../../lib/crypto";
import { type Rec, rec, text } from "../../lib/json";
import { prisma } from "../../lib/prisma";
import { addLog } from "../activity/activityLog";
import { maskPhone } from "../integrations/payload";
import { eventsForDelivery, platformOf } from "../integrations/platforms";
import { send as sendSlack, type SlackTarget } from "../slack/service";
import { CelitixError, celitix } from "./celitix";
import {
  matches,
  OPERATORS,
  storedConditions,
  type Condition,
} from "./conditions";
import {
  type Bindings,
  recipientsOf,
  renderMessage,
  resolveVariables,
  type Template,
  whatsappComponents,
} from "./templates";

export const CHANNELS: Record<string, string> = {
  whatsapp: "WhatsApp",
  sms: "SMS",
  slack: "Slack",
};

interface SendError {
  message: string;
  retryable: boolean;
  uncertain: boolean;
}

/** Any sending error as message + whether to retry + whether it may have gone out. */
const sendErrorOf = (error: unknown): SendError => {
  if (error instanceof CelitixError) return error;
  const e = rec(error);
  if (typeof e.message === "string" && typeof e.retryable === "boolean")
    return {
      message: e.message,
      retryable: e.retryable,
      uncertain: e.uncertain === true,
    };
  return { message: "Sending failed", retryable: false, uncertain: true };
};

export interface Failure {
  message: string;
  retryable: boolean;
}

/** Which "only if" lines failed, as written in the panel. The record's values are left out. */
const unmet = (conditions: Condition[], source: unknown) =>
  conditions
    .filter((c) => !matches([c], source))
    .map(({ field, operator, value }) => {
      const label =
        OPERATORS.find((o) => o.value === operator)?.label.replace(
          / \(.*\)$/,
          "",
        ) ?? operator;
      return `${field} ${label}${value ? ` "${value}"` : ""}`;
    })
    .join(", ");

/** Remembers which numbers already got the message without storing them. */
const refOf = (number: string) => sha256(number).slice(0, 16);

export const asTemplate = (value: unknown): Template => {
  const t = rec(value);
  return {
    ...(t as unknown as Template),
    variables: Array.isArray(t.variables)
      ? (t.variables as Template["variables"])
      : [],
  };
};
export const asBindings = (value: unknown): Bindings => rec(value) as Bindings;

export const runMessages = async (event: Event, payload: Rec, store: Store) => {
  const result = {
    failures: [] as Failure[],
    total: 0,
    duplicates: 0,
    skipped: 0,
  };
  // One delivery can stand for several events (e.g. an order update with a new status).
  const definitions = eventsForDelivery(store.platform, event.topic, payload);
  if (!definitions.length) return result;
  const { normalize } = platformOf(store.platform);

  const rules = await prisma.messageRule.findMany({
    where: {
      storeId: store.id,
      userSrno: store.userSrno,
      event: { in: definitions.map((d) => d.event) },
      enabled: true,
    },
    orderBy: { id: "asc" },
  });
  if (!rules.length) return result;
  const settings = await prisma.messagingSettings.findUnique({
    where: { userSrno: store.userSrno },
  });

  for (const rule of rules) {
    const definition = definitions.find((d) => d.event === rule.event);
    if (!definition) continue;
    const normalized = normalize(definition.event, payload, store);
    const dedupeKey = (
      definition.once && event.resourceId ? event.resourceId : `evt:${event.id}`
    ).slice(0, 128);
    result.total += 1;

    const previous = await prisma.execution.findUnique({
      where: { eventId_ruleId: { eventId: event.id, ruleId: rule.id } },
    });
    if (previous && previous.status !== "failed") continue;

    const template = asTemplate(rule.template);
    const name =
      `${CHANNELS[rule.channel] ?? rule.channel}: ${template.name}`.slice(
        0,
        255,
      );
    // Slack alerts go to the team (a channel, a person or the message's thread).
    const toTeam = rule.channel === "slack";
    const numbers = toTeam
      ? []
      : recipientsOf(template, rec(normalized.customer).phone);
    const many = numbers.length > 1;
    // With several numbers, a retry must not send again to the ones already done.
    const done = new Set<string>(
      many && previous
        ? ((rec(previous.parameters).done as string[] | undefined) ?? [])
        : [],
    );

    const record = (status: string, detail: string) => {
      const data = {
        ruleName: name,
        dedupeKey,
        status,
        detail: detail.slice(0, 500),
        parameters: numbers.length
          ? {
              to: numbers.map(maskPhone).join(", "),
              ...(done.size ? { done: [...done] } : {}),
            }
          : undefined,
      };
      return prisma.execution.upsert({
        where: { eventId_ruleId: { eventId: event.id, ruleId: rule.id } },
        create: {
          ...data,
          userSrno: store.userSrno,
          eventId: event.id,
          ruleId: rule.id,
        },
        update: data,
      });
    };
    const touch = (status: string) =>
      prisma.messageRule.updateMany({
        where: { id: rule.id, userSrno: store.userSrno },
        data: { lastStatus: status, lastEventAt: new Date() },
      });
    const fail = async (
      message: string,
      { retryable = false, uncertain = false } = {},
    ) => {
      const detail = uncertain
        ? `${message}. Delivery is unknown, so it was not sent again.`
        : message;
      await record(uncertain ? "unknown" : "failed", detail);
      await touch("failed");
      await addLog(
        store,
        "error",
        "message",
        `${definition.label} → ${name}: ${detail}`,
      );
      result.failures.push({ message: detail, retryable });
    };

    // The message's own "only if". Not a failure: the event just is not for this message.
    const conditions = storedConditions(rule.conditions);
    if (!matches(conditions, normalized)) {
      await record(
        "skipped",
        `The conditions were not met: ${unmet(conditions, normalized)}. Nothing was sent.`,
      );
      result.skipped += 1;
      continue;
    }
    const sentBefore = await prisma.execution.findFirst({
      where: {
        ruleId: rule.id,
        dedupeKey,
        status: "success",
        eventId: { not: event.id },
        userSrno: store.userSrno,
      },
      select: { id: true },
    });
    if (sentBefore) {
      await record("duplicate", "Already sent for this record");
      result.duplicates += 1;
      continue;
    }
    const apiKey = settings ? decrypt(settings.apiKeyEnc) : null;
    if (!apiKey && !toTeam) {
      await fail("No API key for this account. Nothing was sent.");
      continue;
    }
    if (!numbers.length && !toTeam) {
      await fail("The customer has no valid mobile number. Nothing was sent.");
      continue;
    }
    const { values, missing } = resolveVariables(
      template.variables,
      asBindings(rule.variables),
      normalized,
    );
    if (missing.length) {
      await fail(`No value for ${missing.join(", ")}. Nothing was sent.`);
      continue;
    }

    const ids: string[] = [];
    const errors: { to: string; error: SendError }[] = [];
    for (const to of toTeam ? [""] : numbers) {
      if (many && done.has(refOf(to))) continue;
      try {
        ids.push(
          toTeam
            ? await sendSlack(
                template as unknown as SlackTarget,
                renderMessage("slack", template, values),
                normalized,
                store.userSrno,
              )
            : rule.channel === "sms"
              ? await celitix.sendSms({
                  apiKey: apiKey ?? "",
                  to,
                  template,
                  text: renderMessage("sms", template, values),
                })
              : await celitix.sendWhatsapp({
                  apiKey: apiKey ?? "",
                  wabaNumber:
                    template.waba_number || settings?.wabaNumber || "",
                  to,
                  template,
                  components: whatsappComponents(template, values),
                }),
        );
        if (many) done.add(refOf(to));
      } catch (error) {
        const e = sendErrorOf(error);
        // Unknown delivery counts as done: better missed than sent twice.
        if (many && e.uncertain) done.add(refOf(to));
        errors.push({ to, error: e });
      }
    }

    if (!errors.length) {
      const by = toTeam
        ? `Posted to Slack ${template.name}`
        : "Accepted by Celitix";
      const count = many ? ` for ${numbers.length} numbers` : "";
      const accepted = toTeam ? "" : ids.filter(Boolean).join(", ");
      await record(
        "success",
        `${by}${count}${accepted ? ` (${accepted})` : ""}`,
      );
      await touch("success");
    } else if (!many && errors[0]) {
      await fail(errors[0].error.message, errors[0].error);
    } else {
      const definite = errors.filter(({ error }) => !error.uncertain);
      await fail(
        `${errors.length} of ${numbers.length} numbers failed: ${errors
          .map(({ to, error }) => `${maskPhone(to)} ${error.message}`)
          .join("; ")}`,
        {
          retryable: definite.some(({ error }) => error.retryable),
          uncertain: !definite.length,
        },
      );
    }
  }
  return result;
};

export const ruleName = (rule: { channel: string; template: unknown }) =>
  `${CHANNELS[rule.channel] ?? rule.channel}: ${text(rec(rule.template).name) ?? ""}`;
