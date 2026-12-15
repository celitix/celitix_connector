// Salesforce's sign-in redirect. It has no panel session: the code is only parked, and the
// account that started the sign-in completes it in the panel.
import { Router } from "express";
import { env } from "../../lib/env";
import { parkOauthCode } from "./service";

export const salesforceOauthRouter = Router();

salesforceOauthRouter.get("/oauth/salesforce/callback", async (req, res) => {
  const { state, code, error, error_description: description } = req.query;
  const pendingId = error ? null : await parkOauthCode({ state, code });
  // Salesforce says why it refused (access_denied, invalid_scope...): only a short plain
  // code and text are passed on to the screen.
  const reason = (typeof error === "string" ? error : "")
    .replace(/[^A-Za-z0-9_]/g, "")
    .slice(0, 60);
  const detail = (typeof description === "string" ? description : "")
    .replace(/[^\w .,'()/:-]/g, " ")
    .trim()
    .slice(0, 200);
  const params: Record<string, string> = pendingId
    ? { salesforce_pending: pendingId }
    : {
        salesforce_error: reason
          ? reason === "access_denied"
            ? "denied"
            : reason
          : "expired",
        ...(reason && detail ? { salesforce_error_description: detail } : {}),
      };
  res.redirect(
    302,
    `${env.PANEL_URL}/integrations/connection-status?${new URLSearchParams(params).toString()}`,
  );
});
