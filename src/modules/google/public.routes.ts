// Google's sign-in redirect and its change notifications. None of these has a panel
// session: the redirect only parks the code, Drive notifications carry the channel's
// secret token, and Pub/Sub pushes carry a Google-signed token.
import express, { Router } from "express";
import { env } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { notifyDrive, notifyPubsub, parkOauthCode } from "./service";

export const googleWebhookRouter = Router();
export const googleOauthRouter = Router();

const statusPage = (params: Record<string, string>) =>
  `${env.PANEL_URL}/integrations/connection-status?${new URLSearchParams(params).toString()}`;

googleOauthRouter.get("/oauth/google/callback", async (req, res) => {
  const { state, code, error } = req.query;
  const pendingId = error ? null : await parkOauthCode({ state, code });
  res.redirect(
    302,
    statusPage(
      pendingId
        ? { google_pending: pendingId }
        : { google_error: error ? "denied" : "expired" },
    ),
  );
});

// Drive push: the headers say which channel and what happened; the body is empty.
googleWebhookRouter.post(
  "/webhooks/google/drive",
  express.raw({ type: () => true, limit: "16kb" }),
  async (req, res) => {
    const result = await notifyDrive({
      channelId: req.get("x-goog-channel-id"),
      token: req.get("x-goog-channel-token"),
      state: req.get("x-goog-resource-state"),
    });
    if (result === "refused") {
      logger.warn("Rejected Google Drive notification");
      throw new HttpError(401, "Invalid channel token");
    }
    // An unknown channel is acknowledged and ignored, so Google stops sending it.
    res.json({ received: true });
  },
);

// Pub/Sub push for Google Forms watches, authenticated by its OIDC token.
googleWebhookRouter.post(
  "/webhooks/google/pubsub",
  express.raw({ type: () => true, limit: "64kb" }),
  async (req, res) => {
    const raw: unknown = req.body;
    let body: unknown;
    try {
      body = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : "");
    } catch {
      throw new HttpError(400, "Invalid JSON");
    }
    await notifyPubsub(req.get("authorization"), body);
    res.json({ received: true });
  },
);
