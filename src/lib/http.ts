import type { Request } from "express";
import { HttpError } from "./errors";
import { rec } from "./json";

/** The JSON body as an object; anything else is refused. */
export const bodyOf = (req: Request): Record<string, unknown> => {
  const body: unknown = req.body;
  if (body === undefined) return {};
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Invalid JSON body");
  }
  return rec(body);
};

export const queryText = (req: Request, name: string): string | null => {
  const value: unknown = req.query[name];
  return typeof value === "string" ? value : null;
};

/** A positive integer query parameter, or null. */
export const queryId = (req: Request, name: string): number | null => {
  const value = queryText(req, name);
  return value && /^\d{1,10}$/.test(value) && Number(value) > 0
    ? Number(value)
    : null;
};

export const paging = (req: Request, defaultLimit: number) => {
  const page = Math.max(
    1,
    Number.parseInt(queryText(req, "page") ?? "", 10) || 1,
  );
  const limit = Math.min(
    100,
    Math.max(
      1,
      Number.parseInt(queryText(req, "limit") ?? "", 10) || defaultLimit,
    ),
  );
  return {
    page: Math.min(page, 100_000),
    limit,
    offset: (Math.min(page, 100_000) - 1) * limit,
  };
};

/** A route id such as "/logs/:id" as a positive integer, or a 404. */
export const pathId = (value: unknown, what: string): number => {
  if (
    typeof value !== "string" ||
    !/^\d{1,10}$/.test(value) ||
    Number(value) < 1
  ) {
    throw new HttpError(404, `${what} not found`);
  }
  return Number(value);
};
