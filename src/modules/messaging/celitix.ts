// Celitix WhatsApp and SMS API, and reading the account's key from the panel.
import { env } from "../../lib/env";
import { rec, text } from "../../lib/json";
import { logger } from "../../lib/logger";
import type { Template } from "./templates";

const TIMEOUT_MS = 15_000;

/**
 * `uncertain` means the request may have reached Celitix, so it must not be repeated
 * automatically: the customer could get the same message twice.
 */
export class CelitixError extends Error {
  readonly retryable: boolean;
  readonly uncertain: boolean;

  constructor(message: string, { retryable = false, uncertain = false } = {}) {
    super(message);
    this.name = "CelitixError";
    this.retryable = retryable;
    this.uncertain = uncertain;
  }
}

const reasonOf = (data: unknown): string | null => {
  const d = rec(data);
  return text(rec(d.error).message) ?? text(d.message) ?? text(d.reason);
};

const request = async (
  path: string,
  p: { apiKey: string; wabaNumber?: string; body?: unknown },
): Promise<unknown> => {
  let response: Response;
  try {
    response = await fetch(`${env.CELITIX_API_BASE_URL}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        key: p.apiKey,
        ...(p.wabaNumber ? { wabaNumber: p.wabaNumber } : {}),
      },
      body: p.body ? JSON.stringify(p.body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new CelitixError("Could not reach the Celitix API", {
      uncertain: true,
    });
  }
  const data: unknown = await response.json().catch(() => null);
  if (response.status === 429)
    throw new CelitixError("Celitix rate limit reached", { retryable: true });
  if (response.status >= 500) {
    throw new CelitixError(`Celitix API error (${response.status})`, {
      uncertain: true,
    });
  }
  if (!response.ok) {
    const reason = reasonOf(data);
    throw new CelitixError(
      `Celitix rejected the request (${response.status})${reason ? `: ${reason.slice(0, 200)}` : ""}`,
    );
  }
  return data;
};

export const celitix = {
  async whatsappTemplates(p: {
    apiKey: string;
    wabaNumber: string;
  }): Promise<unknown[]> {
    const data = rec(await request("/wrapper/waba/getTemplateList", p));
    if (!Array.isArray(data.data)) {
      throw new CelitixError(
        "Celitix did not return a template list. Check the API key and number.",
      );
    }
    return data.data as unknown[];
  },

  async sendWhatsapp(p: {
    apiKey: string;
    wabaNumber: string;
    to: string;
    template: Template;
    components: unknown[];
  }): Promise<string> {
    const data = await request("/wrapper/waba/message", {
      apiKey: p.apiKey,
      wabaNumber: p.wabaNumber,
      body: {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: p.to,
        type: "template",
        template: {
          name: p.template.name,
          language: { code: p.template.language },
          components: p.components,
        },
      },
    });
    const messages = rec(data).messages;
    const id = text(rec(Array.isArray(messages) ? messages[0] : null).id);
    if (!id) {
      throw new CelitixError(
        reasonOf(data)?.slice(0, 200) ?? "Celitix did not accept the message",
      );
    }
    return id;
  },

  async sendSms(p: {
    apiKey: string;
    to: string;
    text: string;
    template: Template;
  }): Promise<string> {
    const data = rec(
      await request("/rest/sms/sendsms", {
        apiKey: p.apiKey,
        body: {
          listsms: [
            {
              sms: p.text,
              mobiles: p.to,
              senderid: p.template.sender_id,
              tempid: p.template.template_id,
              entityid: p.template.entity_id,
              // eslint-disable-next-line no-control-regex
              unicode: /^[\x00-\x7f]*$/.test(p.text) ? "0" : "1",
            },
          ],
        },
      }),
    );
    // The API documents two response shapes; "000" means accepted in both.
    const result = rec(data.smslist).sms ?? data.data;
    const first = rec(Array.isArray(result) ? result[0] : result);
    if (text(first.code) !== "000") {
      const reason = text(first.reason) ?? text(data.message);
      throw new CelitixError(
        `SMS not accepted${reason ? `: ${reason.slice(0, 200)}` : ""}`,
      );
    }
    return text(first.messageid) ?? text(first.messageId) ?? "";
  },
};

/**
 * Reads the signed-in account's API key from the panel backend, the same call the panel's
 * Settings page makes. It never creates or changes a key.
 */
export const fetchPanelApiKey = async (
  authorization: string,
): Promise<string | null> => {
  try {
    const response = await fetch(
      `${env.PANEL_API_BASE_URL}/settings/getApikey`,
      {
        method: "POST",
        headers: { Authorization: authorization },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      },
    );
    const body = rec(await response.json().catch(() => null));
    const key =
      response.ok && body.status === 200
        ? (text(body.oldkey) ?? "").trim()
        : "";
    return /^[\x21-\x7e]{1,500}$/.test(key) ? key : null;
  } catch (err) {
    logger.warn({ err }, "Could not read the API key from the panel");
    return null;
  }
};
