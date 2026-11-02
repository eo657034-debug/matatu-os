import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code = "HTTP_ERROR",
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "HttpError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function getRequestId(res: Response): string | undefined {
  const requestId = res.getHeader("X-Request-Id");
  return typeof requestId === "string" ? requestId : undefined;
}

export function errorHandler(error: unknown, _req: Request, res: Response, _next: NextFunction) {
  const requestId = getRequestId(res);

  if (error instanceof HttpError) {
    res.status(error.statusCode).json({
      error: { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) },
      requestId
    });
    return;
  }

  if (error instanceof ZodError) {
    res.status(400).json({
      error: { code: "VALIDATION_ERROR", message: "Request validation failed", details: error.issues },
      requestId
    });
    return;
  }

  if (typeof error === "object" && error !== null && "statusCode" in error) {
    const candidate = error as { statusCode?: number; message?: unknown; code?: unknown; details?: unknown };
    if (typeof candidate.statusCode !== "number") {
      console.error({ requestId, error });
      res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred" }, requestId });
      return;
    }

    const statusCode = candidate.statusCode;
    const message = typeof candidate.message === "string" ? candidate.message : "An unexpected error occurred";
    const code = typeof candidate.code === "string" ? candidate.code : "HTTP_ERROR";
    const details = candidate.details;

    res.status(statusCode).json({ error: { code, message, ...(details !== undefined ? { details } : {}) }, requestId });
    return;
  }

  console.error({ requestId, error });
  res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred" }, requestId });
}

