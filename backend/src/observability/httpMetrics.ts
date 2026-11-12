import type { NextFunction, Request, Response } from "express";
import { httpRequestDurationSeconds, httpRequestsTotal } from "./metrics.js";

function routeLabel(req: Request): string {
  const route = req.route as { path?: string } | undefined;
  if (!route?.path) return "unmatched";
  const base = req.baseUrl ?? "";
  return `${base}${route.path}` || "/";
}

/**
 * Records every response as a counter and a duration histogram. Labels use the
 * matched route template (for example `/api/v1/saccos/:saccoId/trips`), never
 * the concrete URL, so IDs cannot explode the series cardinality.
 */
export function httpMetricsMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    const startedAt = process.hrtime.bigint();
    res.on("finish", () => {
      const route = routeLabel(req);
      const status = String(res.statusCode);
      httpRequestsTotal.inc({ method: req.method, route, status });
      httpRequestDurationSeconds.observe(
        { method: req.method, route, status_class: `${status.slice(0, 1)}xx` },
        Number(process.hrtime.bigint() - startedAt) / 1e9
      );
    });
    next();
  };
}
