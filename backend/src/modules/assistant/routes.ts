import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { env } from "../../config/env.js";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { validate } from "../../http/validation.js";
import { createPrismaRateLimitStore, limiterScope } from "../../security/prismaRateLimitStore.js";
import { authenticate, type AuthenticatedRequest } from "../auth/middleware.js";
import { assertAssistantAccess, assistantEnabled, cancelAction, chat, confirmAction, sweepInterruptedClaims, type AssistantContext } from "./engine.js";

const saccoIdSchema = z.string().regex(/^[A-Za-z0-9_-]{6,64}$/, "A SACCO must be selected");
const chatSchema = z.object({ saccoId: saccoIdSchema, message: z.string().trim().min(1).max(2000) });
const historySchema = z.object({ saccoId: saccoIdSchema });
const actionSchema = z.object({ saccoId: saccoIdSchema });

export const assistantRouter: Router = Router();

const chatLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 40,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("assistant-chat") }),
  message: { error: { code: "ASSISTANT_RATE_LIMIT", message: "Too many assistant requests. Wait a few minutes and try again." } }
});

function context(req: AuthenticatedRequest, saccoId: string): AssistantContext {
  if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
  const token = req.header("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
  return { userId: req.auth.userId, role: req.auth.role, saccoId, token };
}

assistantRouter.get("/status", authenticate, async (_req, res) => {
  res.json({
    data: {
      enabled: assistantEnabled(),
      dailyMessages: env.AI_DAILY_MESSAGES,
      actionTtlMinutes: env.AI_ACTION_TTL_MINUTES
    }
  });
});

assistantRouter.get("/history", authenticate, validate(historySchema, "query"), async (req: AuthenticatedRequest, res, next) => {
  try {
    if (!assistantEnabled()) throw new HttpError(503, "The assistant is not configured on this deployment", "ASSISTANT_NOT_CONFIGURED");
    const { saccoId } = historySchema.parse(req.query);
    const ctx = context(req, saccoId);
    await assertAssistantAccess(ctx);
    await sweepInterruptedClaims(ctx.userId);

    const messages = await prisma.assistantMessage.findMany({
      where: { userId: ctx.userId, saccoId },
      orderBy: { createdAt: "desc" },
      take: 40,
      select: { id: true, role: true, content: true, createdAt: true }
    });
    const actions = await prisma.assistantAction.findMany({
      where: { userId: ctx.userId, saccoId, status: "PENDING", expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
      select: { id: true, tool: true, risk: true, scope: true, summary: true, expiresAt: true }
    });

    res.json({
      data: {
        messages: messages.reverse().map((item) => ({ ...item, createdAt: item.createdAt.toISOString() })),
        actions: actions.map((item) => ({ ...item, expiresAt: item.expiresAt.toISOString() }))
      }
    });
  } catch (error) {
    next(error);
  }
});

assistantRouter.post("/chat", authenticate, chatLimiter, validate(chatSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const { saccoId, message } = chatSchema.parse(req.body);
    const result = await chat(context(req, saccoId), message);
    res.json({ data: result });
  } catch (error) {
    if (error instanceof HttpError) {
      next(error);
      return;
    }
    // Provider failures must not leak their bodies; the operator gets a retry hint.
    next(new HttpError(502, error instanceof Error && error.message.includes("timed out") ? "The assistant took too long to answer. Try again." : "The assistant could not answer right now. Try again in a moment.", "ASSISTANT_UNAVAILABLE"));
  }
});

assistantRouter.post("/actions/:actionId/submit", authenticate, validate(actionSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const { saccoId } = actionSchema.parse(req.body);
    const result = await confirmAction(context(req, saccoId), String(req.params.actionId));
    res.json({ data: result });
  } catch (error) {
    next(error);
  }
});

assistantRouter.post("/actions/:actionId/cancel", authenticate, validate(actionSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const { saccoId } = actionSchema.parse(req.body);
    const result = await cancelAction(context(req, saccoId), String(req.params.actionId));
    res.json({ data: result });
  } catch (error) {
    next(error);
  }
});
