import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { prisma } from "../../../db/prisma.js";
import { HttpError } from "../../../http/errors.js";
import { validate } from "../../../http/validation.js";
import { authenticate, type AuthenticatedRequest } from "../middleware.js";
import { DurableLoginAttemptTracker } from "../durableAttempts.js";
import { recordAudit } from "../../audit/audit.js";
import { decryptField, encryptField } from "../../../security/fieldCrypto.js";
import { buildOtpAuthUri, generateTotpSecret, verifyTotpCode } from "../../../security/totp.js";
import { observeMfaFailure } from "../../../security/anomaly.js";
import { generateRecoveryCodes, hashRecoveryCode, looksLikeRecoveryCode } from "../../../security/recoveryCodes.js";
import { STEP_UP_SCOPES, STEP_UP_TTL_MS, type StepUpScope } from "./stepUp.js";
import { createPrismaRateLimitStore, limiterScope } from "../../../security/prismaRateLimitStore.js";

const codeSchema = z.object({ code: z.string().trim().min(6).max(12) });
const challengeSchema = z.object({
  code: z.string().trim().min(6).max(12),
  scope: z.enum(STEP_UP_SCOPES)
});

// Ten attempts a minute per caller; the per-factor tracker below still locks
// after five bad codes, so guessing stays impractical behind a shared office IP.
const mfaLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("mfa-challenge") }),
  message: { error: { code: "MFA_RATE_LIMITED", message: "Too many authenticator attempts. Wait a minute and retry." } }
});
const mfaRegenerateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("mfa-regenerate") }),
  message: { error: { code: "MFA_RATE_LIMITED", message: "Too many authenticator attempts. Wait a minute and retry." } }
});

// Per-factor lockout: five bad codes lock that factor for 15 minutes.
const mfaAttempts = new DurableLoginAttemptTracker("mfa");
const attemptKey = (factorId: string) => `mfa:${factorId}`;

async function loadVerifiedFactor(userId: string) {
  return prisma.mfaFactor.findFirst({
    where: { userId, verified: true, revokedAt: null },
    orderBy: { confirmedAt: "desc" }
  });
}

function lastUsedStepOf(factor: { lastUsedStep: bigint | null }): number | null {
  return factor.lastUsedStep === null ? null : Number(factor.lastUsedStep);
}

async function recordFailedCode(input: { userId: string; factorId: string; ip: string | undefined; phase: string }) {
  await recordAudit({
    actorId: input.userId,
    action: "MFA_CHALLENGE_FAILED",
    entity: "MfaFactor",
    entityId: input.factorId,
    metadata: { phase: input.phase }
  });
  await observeMfaFailure(input.ip ?? "unknown");
}

/** Replaces every recovery code for the user and returns the plaintext set once. */
async function issueRecoveryCodes(userId: string): Promise<string[]> {
  const codes = generateRecoveryCodes();
  await prisma.$transaction([
    prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
    prisma.mfaRecoveryCode.createMany({
      data: codes.map((code) => ({ userId, codeHash: hashRecoveryCode(code) }))
    })
  ]);
  return codes;
}

/** Conditional update so two parallel requests cannot spend the same code. */
async function consumeRecoveryCode(userId: string, code: string): Promise<boolean> {
  const claimed = await prisma.mfaRecoveryCode.updateMany({
    where: { userId, codeHash: hashRecoveryCode(code), usedAt: null },
    data: { usedAt: new Date() }
  });
  return claimed.count === 1;
}

async function recoveryCodeCounts(userId: string) {
  const [remaining, total] = await Promise.all([
    prisma.mfaRecoveryCode.count({ where: { userId, usedAt: null } }),
    prisma.mfaRecoveryCode.count({ where: { userId } })
  ]);
  return { remaining, total };
}

export const mfaRouter: Router = Router();

mfaRouter.get("/status", authenticate, async (req: AuthenticatedRequest, res, next) => {
  try {
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const factors = await prisma.mfaFactor.findMany({
      where: { userId: req.auth.userId, revokedAt: null },
      select: { type: true, verified: true }
    });
    res.json({
      data: {
        enrolled: factors.length > 0,
        verified: factors.some((factor) => factor.verified),
        types: Array.from(new Set(factors.map((factor) => factor.type))),
        recoveryCodes: await recoveryCodeCounts(req.auth.userId)
      }
    });
  } catch (error) {
    next(error);
  }
});

mfaRouter.post("/enroll", authenticate, async (req: AuthenticatedRequest, res, next) => {
  try {
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");

    const existing = await loadVerifiedFactor(req.auth.userId);
    if (existing) throw new HttpError(409, "An authenticator is already enrolled", "MFA_ALREADY_ENROLLED");

    // Replace any half-finished enrollment instead of accumulating secrets.
    await prisma.mfaFactor.updateMany({
      where: { userId: req.auth.userId, verified: false, revokedAt: null },
      data: { revokedAt: new Date() }
    });

    const secret = generateTotpSecret();
    const factor = await prisma.mfaFactor.create({
      data: { userId: req.auth.userId, secretEnc: encryptField(secret, "mfa-secret") }
    });
    const user = await prisma.user.findUnique({
      where: { id: req.auth.userId },
      select: { phone: true, displayName: true }
    });

    await recordAudit({
      actorId: req.auth.userId,
      action: "MFA_ENROLLED",
      entity: "MfaFactor",
      entityId: factor.id
    });

    res.json({
      data: {
        secret,
        otpauthUri: buildOtpAuthUri({ secret, accountName: user?.phone ?? user?.displayName ?? req.auth.userId })
      }
    });
  } catch (error) {
    next(error);
  }
});

mfaRouter.post("/verify-enrollment", authenticate, validate(codeSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const { code } = codeSchema.parse(req.body);

    const factor = await prisma.mfaFactor.findFirst({
      where: { userId: req.auth.userId, verified: false, revokedAt: null },
      orderBy: { createdAt: "desc" }
    });
    if (!factor) throw new HttpError(409, "Start authenticator enrollment first", "MFA_NOT_ENROLLED");

    const key = attemptKey(factor.id);
    if (await mfaAttempts.isLocked(key)) throw new HttpError(429, "Too many invalid codes. Try again later.", "MFA_RATE_LIMITED");

    const step = verifyTotpCode(decryptField(factor.secretEnc, "mfa-secret"), code, {
      lastUsedStep: lastUsedStepOf(factor)
    });
    if (step === null) {
      await mfaAttempts.recordFailure(key);
      await recordFailedCode({ userId: req.auth.userId, factorId: factor.id, ip: req.ip, phase: "enrollment" });
      throw new HttpError(401, "That code did not match. Check the authenticator clock and try again.", "MFA_CODE_INVALID");
    }

    await mfaAttempts.clear(key);
    await prisma.mfaFactor.update({
      where: { id: factor.id },
      data: { verified: true, confirmedAt: new Date(), lastUsedStep: BigInt(step) }
    });
    const recoveryCodes = await issueRecoveryCodes(req.auth.userId);
    await recordAudit({
      actorId: req.auth.userId,
      action: "MFA_VERIFIED",
      entity: "MfaFactor",
      entityId: factor.id
    });
    await recordAudit({
      actorId: req.auth.userId,
      action: "MFA_RECOVERY_CODES_ISSUED",
      entity: "MfaRecoveryCode",
      entityId: factor.id,
      metadata: { count: recoveryCodes.length, reason: "enrollment" }
    });

    res.json({ data: { enrolled: true, verified: true, recoveryCodes } });
  } catch (error) {
    next(error);
  }
});

mfaRouter.post("/challenge", authenticate, mfaLimiter, validate(challengeSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const { code, scope } = challengeSchema.parse(req.body) as { code: string; scope: StepUpScope };

    const factor = await loadVerifiedFactor(req.auth.userId);
    if (!factor) throw new HttpError(428, "Enroll an authenticator app before this action", "MFA_ENROLLMENT_REQUIRED", { scope });

    const key = attemptKey(factor.id);
    if (looksLikeRecoveryCode(code)) {
      // Recovery codes are single-use and 40-bit, so they are not subject to
      // the TOTP lockout that could otherwise strand a user who lost the app.
      const used = await consumeRecoveryCode(req.auth.userId, code);
      if (!used) {
        await mfaAttempts.recordFailure(key);
        await recordFailedCode({ userId: req.auth.userId, factorId: factor.id, ip: req.ip, phase: "challenge-recovery" });
        throw new HttpError(401, "That recovery code did not match or was already used.", "MFA_CODE_INVALID");
      }
      await mfaAttempts.clear(key);
      await recordAudit({
        actorId: req.auth.userId,
        action: "MFA_RECOVERY_USED",
        entity: "MfaRecoveryCode",
        entityId: factor.id,
        metadata: { scope, phase: "challenge" }
      });
    } else {
      if (await mfaAttempts.isLocked(key)) throw new HttpError(429, "Too many invalid codes. Try again later.", "MFA_RATE_LIMITED");

      const step = verifyTotpCode(decryptField(factor.secretEnc, "mfa-secret"), code, {
        lastUsedStep: lastUsedStepOf(factor)
      });
      if (step === null) {
        await mfaAttempts.recordFailure(key);
        await recordFailedCode({ userId: req.auth.userId, factorId: factor.id, ip: req.ip, phase: "challenge" });
        throw new HttpError(401, "That code did not match. Check the authenticator clock and try again.", "MFA_CODE_INVALID");
      }
      await mfaAttempts.clear(key);

      // Atomic replay guard: the same time window can only ever be accepted once.
      const claimed = await prisma.mfaFactor.updateMany({
        where: { id: factor.id, OR: [{ lastUsedStep: null }, { lastUsedStep: { lt: BigInt(step) } }] },
        data: { lastUsedStep: BigInt(step) }
      });
      if (claimed.count !== 1) {
        throw new HttpError(401, "That code was already used. Wait for the next code.", "MFA_CODE_INVALID");
      }
    }

    const expiresAt = new Date(Date.now() + STEP_UP_TTL_MS);
    await prisma.stepUpGrant.create({ data: { userId: req.auth.userId, scope, expiresAt } });

    await recordAudit({
      actorId: req.auth.userId,
      action: "MFA_CHALLENGE_OK",
      entity: "StepUpGrant",
      entityId: scope,
      metadata: { scope }
    });

    res.json({ data: { scope, expiresAt: expiresAt.toISOString() } });
  } catch (error) {
    next(error);
  }
});

mfaRouter.post("/recovery-codes/regenerate", authenticate, mfaRegenerateLimiter, validate(codeSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const { code } = codeSchema.parse(req.body);

    const factor = await loadVerifiedFactor(req.auth.userId);
    if (!factor) throw new HttpError(409, "No authenticator is enrolled", "MFA_NOT_ENROLLED");

    const key = attemptKey(factor.id);
    if (await mfaAttempts.isLocked(key)) throw new HttpError(429, "Too many invalid codes. Try again later.", "MFA_RATE_LIMITED");

    const step = verifyTotpCode(decryptField(factor.secretEnc, "mfa-secret"), code, {
      lastUsedStep: lastUsedStepOf(factor)
    });
    if (step === null) {
      await mfaAttempts.recordFailure(key);
      await recordFailedCode({ userId: req.auth.userId, factorId: factor.id, ip: req.ip, phase: "recovery-regenerate" });
      throw new HttpError(401, "That code did not match. Check the authenticator clock and try again.", "MFA_CODE_INVALID");
    }
    await mfaAttempts.clear(key);

    // Regeneration needs a fresh authenticator code, so a stolen old code set
    // cannot be rolled forward forever.
    const claimed = await prisma.mfaFactor.updateMany({
      where: { id: factor.id, OR: [{ lastUsedStep: null }, { lastUsedStep: { lt: BigInt(step) } }] },
      data: { lastUsedStep: BigInt(step) }
    });
    if (claimed.count !== 1) {
      throw new HttpError(401, "That code was already used. Wait for the next code.", "MFA_CODE_INVALID");
    }

    const recoveryCodes = await issueRecoveryCodes(req.auth.userId);
    await recordAudit({
      actorId: req.auth.userId,
      action: "MFA_RECOVERY_CODES_ISSUED",
      entity: "MfaRecoveryCode",
      entityId: factor.id,
      metadata: { count: recoveryCodes.length, reason: "regenerate" }
    });

    res.json({ data: { recoveryCodes } });
  } catch (error) {
    next(error);
  }
});

mfaRouter.post("/disable", authenticate, validate(codeSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    if (!req.auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const { code } = codeSchema.parse(req.body);

    const factor = await loadVerifiedFactor(req.auth.userId);
    if (!factor) throw new HttpError(409, "No authenticator is enrolled", "MFA_NOT_ENROLLED");

    const key = attemptKey(factor.id);
    if (looksLikeRecoveryCode(code)) {
      const used = await consumeRecoveryCode(req.auth.userId, code);
      if (!used) {
        await mfaAttempts.recordFailure(key);
        await recordFailedCode({ userId: req.auth.userId, factorId: factor.id, ip: req.ip, phase: "disable-recovery" });
        throw new HttpError(401, "That recovery code did not match or was already used.", "MFA_CODE_INVALID");
      }
      await recordAudit({
        actorId: req.auth.userId,
        action: "MFA_RECOVERY_USED",
        entity: "MfaRecoveryCode",
        entityId: factor.id,
        metadata: { phase: "disable" }
      });
    } else {
      if (await mfaAttempts.isLocked(key)) throw new HttpError(429, "Too many invalid codes. Try again later.", "MFA_RATE_LIMITED");

      const step = verifyTotpCode(decryptField(factor.secretEnc, "mfa-secret"), code, {
        lastUsedStep: lastUsedStepOf(factor)
      });
      if (step === null) {
        await mfaAttempts.recordFailure(key);
        await recordFailedCode({ userId: req.auth.userId, factorId: factor.id, ip: req.ip, phase: "disable" });
        throw new HttpError(401, "That code did not match. Check the authenticator clock and try again.", "MFA_CODE_INVALID");
      }
    }
    await mfaAttempts.clear(key);

    await prisma.mfaFactor.updateMany({
      where: { userId: req.auth.userId, revokedAt: null },
      data: { revokedAt: new Date() }
    });
    await prisma.mfaRecoveryCode.deleteMany({ where: { userId: req.auth.userId } });
    await prisma.stepUpGrant.deleteMany({ where: { userId: req.auth.userId, consumedAt: null } });

    await recordAudit({
      actorId: req.auth.userId,
      action: "MFA_DISABLED",
      entity: "MfaFactor",
      entityId: factor.id
    });

    res.json({ data: { enrolled: false, verified: false, types: [], recoveryCodes: { remaining: 0, total: 0 } } });
  } catch (error) {
    next(error);
  }
});
