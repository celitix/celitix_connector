import "dotenv/config";
import { z } from "zod";

const trimSlash = (value: string) => value.trim().replace(/\/+$/, "");

/** 32 bytes, given as 64 hex characters or base64. */
const parseKey = (raw: string): Buffer | null => {
  const value = raw.trim();
  const key = /^[0-9a-f]{64}$/i.test(value)
    ? Buffer.from(value, "hex")
    : Buffer.from(value, "base64");
  return key.length === 32 ? key : null;
};

const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    PORT: z.coerce.number().int().positive().default(3000),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),

    DATABASE_URL: z.string().min(1),
    DATABASE_HOST: z.string().min(1),
    DATABASE_PORT: z.coerce.number().int().positive().default(3306),
    DATABASE_USER: z.string().min(1),
    DATABASE_PASSWORD: z.string(),
    DATABASE_NAME: z.string().min(1),

    /** Comma-separated list of allowed origins, or "*" for any (not in production). */
    CORS_ORIGIN: z.string().default("*"),
    /** Proxies in front of the app (for the client IP used by rate limits). */
    TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),

    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),

    /** Encrypts every stored credential and webhook payload. Never change it. */
    ENCRYPTION_KEY: z.string().transform((value, ctx) => {
      const key = parseKey(value);
      if (!key) {
        ctx.addIssue({
          code: "custom",
          message: "must be 32 bytes (64 hex characters or base64)",
        });
        return z.NEVER;
      }
      return key;
    }),
    /** The panel backend; it verifies login tokens and holds the API key. */
    PANEL_API_BASE_URL: z.url().transform(trimSlash),
    /** The panel web app; OAuth returns the browser here. Always allowed by CORS. */
    PANEL_URL: z.url().default("http://localhost:5173").transform(trimSlash),
    /** Public https:// URL of this server, for OAuth and webhooks. */
    PUBLIC_URL: z
      .string()
      .default("")
      .transform(trimSlash)
      .refine((v) => v === "" || URL.canParse(v), "must be a URL"),

    SHOPIFY_API_KEY: z.string().trim().default(""),
    SHOPIFY_API_SECRET: z.string().trim().default(""),
    SHOPIFY_SCOPES: z
      .string()
      .default(
        "read_products,write_products,read_orders,write_orders,read_customers,write_customers",
      ),
    SHOPIFY_API_VERSION: z
      .string()
      .regex(/^\d{4}-\d{2}$/)
      .default("2026-10"),

    /** "Sign in with Google" for Sheets and Forms (scope drive.file + Google Picker). */
    GOOGLE_CLIENT_ID: z.string().trim().default(""),
    GOOGLE_CLIENT_SECRET: z.string().trim().default(""),
    /** Defaults to <PUBLIC_URL>/oauth/google/callback. */
    GOOGLE_REDIRECT_URI: z
      .string()
      .default("")
      .transform(trimSlash)
      .refine((v) => v === "" || URL.canParse(v), "must be a URL"),
    /** Google Picker in the panel: a browser API key and the Cloud project number. */
    GOOGLE_PICKER_API_KEY: z.string().trim().default(""),
    GOOGLE_PROJECT_NUMBER: z
      .string()
      .trim()
      .regex(/^\d*$/, "must be the numeric project number")
      .default(""),
    /** Backup checks, for a missed push notification. */
    GOOGLE_SHEETS_POLL_SECONDS: z.coerce.number().int().min(60).default(1800),
    GOOGLE_FORMS_RECONCILE_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .default(1800),
    /** Google Forms push: a Pub/Sub topic and the push subscription's service account. */
    GOOGLE_PUBSUB_TOPIC: z.string().trim().default(""),
    GOOGLE_PUBSUB_SERVICE_ACCOUNT: z.string().trim().default(""),
    /** Defaults to <PUBLIC_URL>/webhooks/google/pubsub. */
    GOOGLE_PUBSUB_AUDIENCE: z.string().default("").transform(trimSlash),

    /**
     * "Sign in with Zoho" for Zoho CRM and Zoho Desk: one server-based client for all
     * users. With Multi-DC each data centre may have its own secret
     * (ZOHO_CLIENT_SECRET_IN, _COM, _EU, _AU, _JP); ZOHO_CLIENT_SECRET is the fallback.
     */
    ZOHO_CLIENT_ID: z.string().trim().default(""),
    ZOHO_CLIENT_SECRET: z.string().trim().default(""),
    ZOHO_CLIENT_SECRET_IN: z.string().trim().default(""),
    ZOHO_CLIENT_SECRET_COM: z.string().trim().default(""),
    ZOHO_CLIENT_SECRET_EU: z.string().trim().default(""),
    ZOHO_CLIENT_SECRET_AU: z.string().trim().default(""),
    ZOHO_CLIENT_SECRET_JP: z.string().trim().default(""),

    /**
     * "Sign in with Slack": one Slack app for all users. Its events arrive signed at
     * <PUBLIC_URL>/webhooks/slack/events (needs SLACK_SIGNING_SECRET).
     */
    SLACK_APP_ID: z.string().trim().default(""),
    SLACK_CLIENT_ID: z.string().trim().default(""),
    SLACK_CLIENT_SECRET: z.string().trim().default(""),
    SLACK_SIGNING_SECRET: z.string().trim().default(""),
    /** Defaults to <PUBLIC_URL>/oauth/slack/callback. */
    SLACK_REDIRECT_URI: z
      .string()
      .default("")
      .transform(trimSlash)
      .refine((v) => v === "" || URL.canParse(v), "must be a URL"),

    /**
     * "Sign in with Salesforce": one External Client App (OAuth with PKCE) for all users.
     * Records are found by polling every SF_POLL_SECONDS.
     */
    SF_CLIENT_ID: z.string().trim().default(""),
    SF_CLIENT_SECRET: z.string().trim().default(""),
    /** Defaults to <PUBLIC_URL>/oauth/salesforce/callback. */
    SF_REDIRECT_URI: z
      .string()
      .default("")
      .transform(trimSlash)
      .refine((v) => v === "" || URL.canParse(v), "must be a URL"),
    /** Pinned: the org must offer it; the newest is never assumed. */
    SF_API_VERSION: z
      .string()
      .trim()
      .regex(/^v\d{2,3}\.0$/, "must look like v60.0")
      .default("v60.0"),
    SF_POLL_SECONDS: z.coerce.number().int().min(30).max(3600).default(60),

    /** WhatsApp and SMS send API. Fixed by the operator, never by users. */
    CELITIX_API_BASE_URL: z
      .url()
      .default("https://api.celitix.com")
      .transform(trimSlash),
    /** Days to keep processed webhook payloads and activity logs. */
    EVENT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV === "production" && value.CORS_ORIGIN.trim() === "*") {
      ctx.addIssue({
        code: "custom",
        path: ["CORS_ORIGIN"],
        message: 'must list origins in production, not "*"',
      });
    }
  });

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("\n");

  // Fail loudly at boot rather than at first query with a vague driver error.
  console.error(`Invalid environment variables:\n${details}`);
  process.exit(1);
}

export const env = parsed.data;

export const isProduction = env.NODE_ENV === "production";
export const isTest = env.NODE_ENV === "test";

const publicHttps = env.PUBLIC_URL.startsWith("https://");

/** What this deployment can do, from its configuration. */
export const features = {
  /** Shopify only delivers webhooks to public HTTPS endpoints. */
  webhooksEnabled: publicHttps,
  shopifyOauthEnabled: Boolean(
    env.SHOPIFY_API_KEY && env.SHOPIFY_API_SECRET && publicHttps,
  ),
  googleOauthEnabled: Boolean(
    env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && publicHttps,
  ),
  zohoOauthEnabled: Boolean(
    env.ZOHO_CLIENT_ID && env.ZOHO_CLIENT_SECRET && publicHttps,
  ),
  slackOauthEnabled: Boolean(
    env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET && publicHttps,
  ),
  salesforceOauthEnabled: Boolean(
    env.SF_CLIENT_ID && env.SF_CLIENT_SECRET && publicHttps,
  ),
  slackEventsEnabled: Boolean(env.SLACK_SIGNING_SECRET && publicHttps),
  googleFormsPushEnabled: Boolean(
    env.GOOGLE_PUBSUB_TOPIC && env.GOOGLE_PUBSUB_SERVICE_ACCOUNT && publicHttps,
  ),
};

export const google = {
  redirectUri:
    env.GOOGLE_REDIRECT_URI || `${env.PUBLIC_URL}/oauth/google/callback`,
  pubsubAudience:
    env.GOOGLE_PUBSUB_AUDIENCE || `${env.PUBLIC_URL}/webhooks/google/pubsub`,
  sheetsPollMs: env.GOOGLE_SHEETS_POLL_SECONDS * 1000,
  formsPollMs: env.GOOGLE_FORMS_RECONCILE_SECONDS * 1000,
};

export const salesforce = {
  redirectUri:
    env.SF_REDIRECT_URI || `${env.PUBLIC_URL}/oauth/salesforce/callback`,
  apiVersion: env.SF_API_VERSION,
  pollSeconds: env.SF_POLL_SECONDS,
};

export const slack = {
  redirectUri:
    env.SLACK_REDIRECT_URI || `${env.PUBLIC_URL}/oauth/slack/callback`,
};

export const shopifyScopes = env.SHOPIFY_SCOPES.split(",")
  .map((s) => s.trim())
  .filter(Boolean);
