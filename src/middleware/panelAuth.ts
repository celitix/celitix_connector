// Authenticates requests with the token the panel already issues, by asking the panel
// backend who it belongs to. No second login or shared secret.
import type { NextFunction, Request, Response } from "express";
import { sha256 } from "../lib/crypto";
import { env } from "../lib/env";
import { HttpError } from "../lib/errors";
import { rec } from "../lib/json";
import { logger } from "../lib/logger";

const CACHE_MS = 60_000;
const MAX_CACHE = 5_000;
const USER_SRNO = /^\d{1,20}$/;

const cache = new Map<string, { userSrno: string; expires: number }>();

/** For tests. */
export const clearAuthCache = () => cache.clear();

const identify = async (token: string): Promise<string> => {
  // The token itself is never kept, only its hash.
  const key = sha256(token);
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.userSrno;

  let status: number;
  let body: unknown;
  try {
    const response = await fetch(
      `${env.PANEL_API_BASE_URL}/auth/getuserdetails`,
      {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      },
    );
    status = response.status;
    body = await response.json().catch(() => null);
  } catch (err) {
    logger.error({ err }, "Panel auth request failed");
    throw new HttpError(
      502,
      "Could not verify your session. Please try again.",
    );
  }

  if (status === 401 || status === 403) {
    throw new HttpError(401, "Your session is invalid or has expired");
  }
  const parsed = rec(body);
  if (status < 200 || status >= 300 || parsed.statusCode !== 200) {
    logger.warn({ status }, "Panel auth rejected");
    throw new HttpError(401, "Your session could not be verified");
  }

  // Account owners receive `data` as an array; agent logins receive an object.
  // Every connector, message and log belongs to the account's userSrno, and only to it.
  const record = Array.isArray(parsed.data) ? rec(parsed.data[0]) : {};
  const raw = record.userSrno;
  const userSrno =
    typeof raw === "number" || typeof raw === "string"
      ? String(raw).trim()
      : "";
  if (!USER_SRNO.test(userSrno)) {
    throw new HttpError(403, "Only account owners can manage connectors");
  }

  if (cache.size >= MAX_CACHE) cache.clear();
  cache.set(key, { userSrno, expires: Date.now() + CACHE_MS });
  return userSrno;
};

export const requirePanelUser = async (
  req: Request,
  _res: Response,
  next: NextFunction,
): Promise<void> => {
  const header = req.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token || token.length > 4096) {
    throw new HttpError(401, "Missing authorization token");
  }
  const userSrno = await identify(token);

  // The panel may name the account in the URL too. It never chooses the account: the
  // login token does, and a userSrno that differs from it is refused.
  const asked: unknown = req.query.userSrno;
  if (
    asked !== undefined &&
    (typeof asked !== "string" || asked.trim() !== userSrno)
  ) {
    throw new HttpError(403, "This request is for a different account");
  }
  req.userSrno = userSrno;
  next();
};

/** The signed-in account. Only valid behind requirePanelUser. */
export const userOf = (req: Request): string => {
  if (!req.userSrno) throw new HttpError(401, "Missing authorization token");
  return req.userSrno;
};
