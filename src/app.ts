import express, { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import pinoHttp from "pino-http";
import { env } from "./lib/env";
import { logger } from "./lib/logger";
import { HttpError, NotFoundError } from "./lib/errors";
import { rec } from "./lib/json";
import { requirePanelUser, userOf } from "./middleware/panelAuth";
import { freshworksWebhookRouter } from "./modules/freshworks/public.routes";
import { integrationsRouter } from "./modules/integrations/integrations.routes";
import {
  googleOauthRouter,
  googleWebhookRouter,
} from "./modules/google/public.routes";
import { lsqWebhookRouter } from "./modules/leadsquared/public.routes";
import { messagingRouter } from "./modules/messaging/messaging.routes";
import { ShopifyApiError } from "./modules/shopify/adminClient";
import { ShopifyAuthError } from "./modules/shopify/oauth";
import { shopifyPublicRouter } from "./modules/shopify/public.routes";
import { storeRouter } from "./modules/shopify/store.routes";
import { salesforceOauthRouter } from "./modules/salesforce/public.routes";
import {
  slackOauthRouter,
  slackWebhookRouter,
} from "./modules/slack/public.routes";
import {
  wooOauthRouter,
  wooWebhookRouter,
} from "./modules/woocommerce/public.routes";
import {
  zohoOauthRouter,
  zohoWebhookRouter,
} from "./modules/zoho/public.routes";

export const app = express();

app.disable("x-powered-by");
app.set("trust proxy", env.TRUST_PROXY);

// No line per request: only errors are logged, by the error handler below, through
// the req.log this gives every request.
app.use(
  pinoHttp({
    logger,
    autoLogging: false,
    serializers: {
      // Query strings can hold OAuth codes; only the path is logged.
      req: (req: { id: unknown; method: string; url: string }) => ({
        id: req.id,
        method: req.method,
        url: req.url.split("?")[0],
      }),
    },
  }),
);
app.use(helmet());

const allowedOrigins = new Set(
  [env.PANEL_URL, ...env.CORS_ORIGIN.split(",")]
    .map((o) => o.trim())
    .filter((o) => o && o !== "*" && URL.canParse(o))
    .map((o) => new URL(o).origin),
);
app.use(
  cors({
    origin: env.CORS_ORIGIN.trim() === "*" ? true : [...allowedOrigins],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["Authorization", "Content-Type"],
    maxAge: 600,
  }),
);

app.get("/", (_req, res) => {
  res.status(200).json({ message: "Welcome" });
});

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok", uptime: process.uptime() });
});

// Stores deliver webhooks in bursts, so they skip the per-address limit. They are
// authenticated by their HMAC signature, and read their own raw body.
app.use(shopifyPublicRouter);
app.use(wooWebhookRouter);
app.use(lsqWebhookRouter);
app.use(googleWebhookRouter);
app.use(zohoWebhookRouter);
app.use(freshworksWebhookRouter);
app.use(slackWebhookRouter);

app.use(
  rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    limit: env.RATE_LIMIT_MAX,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: {
      success: false,
      message: "Too many requests. Please slow down.",
    },
  }),
);
// Reads its own raw body, so it comes before the JSON parser.
app.use(wooOauthRouter);
app.use(googleOauthRouter);
app.use(zohoOauthRouter);
app.use(slackOauthRouter);
app.use(salesforceOauthRouter);
app.use(express.json({ limit: "100kb" }));

// Everything under /api needs a panel login; the account comes only from the token.
const api = Router();
api.use(requirePanelUser);
api.use(
  rateLimit({
    windowMs: 60_000,
    limit: 300,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (req) => `user:${userOf(req)}`,
    message: {
      success: false,
      message: "Too many requests. Please slow down.",
    },
  }),
);
api.use("/v1/integrations", integrationsRouter, messagingRouter);
api.use(storeRouter);
app.use("/api", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
app.use("/api", api);

// Unmatched routes: hand a 404 to the error handler below.
app.use((_req, _res, next: NextFunction) => {
  next(new NotFoundError());
});

const statusOf = (err: unknown): { status: number; message: string } | null => {
  if (err instanceof HttpError)
    return { status: err.status, message: err.message };
  if (err instanceof ShopifyApiError || err instanceof ShopifyAuthError) {
    // Never forward Shopify's 401 as ours: the panel session is still valid.
    // Rejected credentials are the caller's input (400); the rest is upstream.
    const permanent = err instanceof ShopifyAuthError && err.permanent;
    const rejected = permanent || [401, 403, 404].includes(err.status ?? 0);
    const status = [409, 429].includes(err.status ?? 0)
      ? (err.status as number)
      : rejected
        ? 400
        : 502;
    return { status, message: err.message };
  }
  // Body parser errors (bad JSON, body too large) carry their own 4xx status.
  const e = rec(err);
  if (
    typeof e.type === "string" &&
    typeof e.status === "number" &&
    e.status >= 400 &&
    e.status < 500
  ) {
    return {
      status: e.status,
      message:
        e.status === 413 ? "Request body too large" : "Invalid request body",
    };
  }
  return null;
};

app.use(
  (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const known = statusOf(err);
    const status = known?.status ?? 500;
    const message = known?.message ?? "Something went wrong on the server";

    // Client errors are noise at error level; server errors are not.
    if (status >= 500) req.log.error({ err }, "Unhandled request error");

    if (res.headersSent) {
      res.end();
      return;
    }
    res.status(status).json({ success: false, message });
  },
);
