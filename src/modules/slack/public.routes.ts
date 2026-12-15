// Slack's sign-in redirect and its Events API endpoint. Neither has a panel session: the
// redirect only parks the code, and every delivery is checked against Slack's signature.
import express, { Router } from "express";
import { env } from "../../lib/env";
import { HttpError } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { drainSoon } from "../events/worker";
import { parkOauthCode, receive, verifySignature } from "./service";

export const slackOauthRouter = Router();
export const slackWebhookRouter = Router();

slackOauthRouter.get("/oauth/slack/callback", async (req, res) => {
  const { state, code, error } = req.query;
  const pendingId = error ? null : await parkOauthCode({ state, code });
  const params: Record<string, string> = pendingId
    ? { slack_pending: pendingId }
    : { slack_error: error ? "denied" : "expired" };
  res.redirect(
    302,
    `${env.PANEL_URL}/integrations/connection-status?${new URLSearchParams(params).toString()}`,
  );
});

// One address for every workspace; the signature proves it came from Slack.
slackWebhookRouter.post(
  "/webhooks/slack/events",
  express.raw({ type: () => true, limit: "256kb" }),
  async (req, res) => {
    const raw: unknown = req.body;
    if (
      !Buffer.isBuffer(raw) ||
      !verifySignature(
        raw,
        req.get("x-slack-request-timestamp"),
        req.get("x-slack-signature"),
      )
    ) {
      logger.warn("Rejected Slack delivery");
      throw new HttpError(401, "Invalid signature");
    }
    const { challenge, queued } = await receive(raw);
    if (queued) drainSoon();
    // Slack expects the challenge back as it is.
    res.json(challenge === undefined ? { received: true } : { challenge });
  },
);
