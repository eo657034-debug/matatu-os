import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { recordAudit } from "../audit/audit.js";
import { authenticate, requireRoles, requireSaccoMembership, type AuthenticatedRequest } from "../auth/middleware.js";

const fareSchema = z.object({
  fromStageId: z.string().min(1),
  toStageId: z.string().min(1),
  amountMinor: z.number().int().positive(),
  currency: z.string().length(3).default("KES"),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  startMinute: z.number().int().min(0).max(1439).default(0),
  endMinute: z.number().int().min(0).max(1439).default(1439),
  effectiveFrom: z.coerce.date().default(() => new Date()),
  effectiveTo: z.coerce.date().optional()
}).refine((value) => value.fromStageId !== value.toStageId, { message: "Fare stages must be different" })
  .refine((value) => value.startMinute <= value.endMinute, { message: "Fare time window cannot cross midnight" })
  .refine((value) => !value.effectiveTo || value.effectiveTo > value.effectiveFrom, { message: "Fare end date must be after its start date" });

const quoteQuery = z.object({ fromStageId: z.string().min(1), toStageId: z.string().min(1), at: z.coerce.date().optional() });
type FareRuleRecord = { id: string; amountMinor: number; currency: string; daysOfWeek: number[]; startMinute: number; endMinute: number };

function NairobiTime(date: Date) {
  const parts = new Intl.DateTimeFormat("en-KE", { timeZone: "Africa/Nairobi", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(values.weekday ?? "");
  return { weekday, minute: Number(values.hour) * 60 + Number(values.minute) };
}

export const faresRouter: Router = Router({ mergeParams: true });

faresRouter.post("/", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER", "DRIVER", "RELIEF_DRIVER"), validate(fareSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const routeId = routeParam(req, "routeId");
    if (!saccoId || !routeId) throw new HttpError(400, "SACCO and route IDs are required", "FARE_ROUTE_REQUIRED");
    const input = fareSchema.parse(req.body);
    const route = await prisma.route.findFirst({ where: { id: routeId, saccoId }, select: { id: true } });
    const stages = await prisma.stage.findMany({ where: { id: { in: [input.fromStageId, input.toStageId] }, routeId }, select: { id: true, sequence: true } });
    const fromStage = stages.find((stage) => stage.id === input.fromStageId);
    const toStage = stages.find((stage) => stage.id === input.toStageId);
    if (!route || !fromStage || !toStage || fromStage.sequence >= toStage.sequence) {
      throw new HttpError(400, "Fare stages must belong to the route and be ordered from pickup to destination", "FARE_STAGES_INVALID");
    }
    const { effectiveTo, ...fareInput } = input;
    const fare = await prisma.fareRule.create({ data: { routeId, ...fareInput, ...(effectiveTo ? { effectiveTo } : {}) } });
    await recordAudit({
      action: "FARE_RULE_CREATED",
      entity: "FareRule",
      entityId: fare.id,
      ...(req.auth?.userId ? { actorId: req.auth.userId } : {}),
      metadata: { saccoId, routeId, fromStageId: input.fromStageId, toStageId: input.toStageId, amountMinor: fare.amountMinor, currency: fare.currency }
    });
    res.status(201).json({ data: fare });
  } catch (error) {
    next(error);
  }
});

faresRouter.get("/quote", authenticate, async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    const routeId = routeParam(req, "routeId");
    if (!saccoId || !routeId) throw new HttpError(400, "SACCO and route IDs are required", "FARE_ROUTE_REQUIRED");
    const query = quoteQuery.parse(req.query);
    const route = await prisma.route.findFirst({ where: { id: routeId, saccoId, active: true }, select: { id: true } });
    if (!route) throw new HttpError(404, "Route not found", "ROUTE_NOT_FOUND");
    const now = query.at ?? new Date();
    const rules = await prisma.fareRule.findMany({ where: { routeId, fromStageId: query.fromStageId, toStageId: query.toStageId, active: true, effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] }, orderBy: { effectiveFrom: "desc" } }) as unknown as FareRuleRecord[];
    const local = NairobiTime(now);
    const todayRules = rules.filter((rule) => rule.daysOfWeek.includes(local.weekday));
    const currentRules = todayRules.filter((rule) => local.minute >= rule.startMinute && local.minute <= rule.endMinute);
    if (todayRules.length === 0) throw new HttpError(404, "No fare is configured for this stage pair today", "FARE_NOT_CONFIGURED");
    const current = currentRules[0];
    res.json({ data: { routeId, fromStageId: query.fromStageId, toStageId: query.toStageId, timeZone: "Africa/Nairobi", asOf: now.toISOString(), currentFare: current ? { amountMinor: current.amountMinor, currency: current.currency, ruleId: current.id } : null, dailyEstimate: { minimumMinor: Math.min(...todayRules.map((rule) => rule.amountMinor)), maximumMinor: Math.max(...todayRules.map((rule) => rule.amountMinor)), currency: todayRules[0]!.currency, ruleCount: todayRules.length } } });
  } catch (error) {
    next(error);
  }
});
