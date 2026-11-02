import type { Request, RequestHandler } from "express";
import type { ZodType } from "zod";
import { HttpError } from "./errors.js";

export function validate<T>(schema: ZodType<T>, source: "body" | "query" | "params"): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      next(new HttpError(400, "Request validation failed", "VALIDATION_ERROR", result.error.issues));
      return;
    }
    (req as Request & { validated?: Record<string, unknown> }).validated = result.data as Record<string, unknown>;
    next();
  };
}

export function routeParam(req: Request, name: string): string | undefined {
  const value = req.params[name];
  return typeof value === "string" ? value : undefined;
}
