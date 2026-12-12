import { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import { z } from "zod";
import { env } from "../../config/env.js";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { validate } from "../../http/validation.js";
import { blindIndexPhone, canonicalizePhone } from "../../security/fieldCrypto.js";
import { createPrismaRateLimitStore, limiterScope } from "../../security/prismaRateLimitStore.js";
import { enqueueSms } from "../../jobs/outbox.js";
import { isSmsConfigured } from "../notifications/sms.js";
import { recordAudit } from "../audit/audit.js";
import { DurableLoginAttemptTracker } from "./durableAttempts.js";
import { hashPassword } from "./passwords.js";

const CODE_TTL_SECONDS = 10 * 60;
const CONSUMED_CHALLENGE_RETENTION_MS = 24 * 60 * 60 * 1000;
const PENDING_REQUEST_RETENTION_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const SIGNUP_AUDIENCE = `${env.JWT_AUDIENCE}:admin-signup`;
const encoder = new TextEncoder();
const requestStateActions = ["ADMIN_SIGNUP_REQUESTED", "ADMIN_SIGNUP_APPROVED", "ADMIN_SIGNUP_REJECTED"];

const phoneSchema = z.string().trim().min(9).max(20).refine((value) => {
  const phone = canonicalizePhone(value);
  return phone.startsWith("254") && phone.length === 12;
}, "Enter a valid Kenyan mobile number.");

const requestSchema = z.object({
  phone: phoneSchema,
  displayName: z.string().trim().min(2).max(80),
  saccoName: z.string().trim().min(2).max(120),
  registration: z.string().trim().min(2).max(40).transform((value) => value.toUpperCase())
});

const requestCodeSchema = requestSchema;
const registerSchema = requestSchema.extend({
  challengeToken: z.string().min(32).max(2048),
  code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code sent to your phone."),
  password: z.string().min(8).max(128)
});

const requestCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("admin-signup-code") }),
  message: { error: { code: "SIGNUP_RATE_LIMITED", message: "Too many sign-up requests. Please wait before trying again." } }
});

const completeSignupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("admin-signup-verify") }),
  message: { error: { code: "SIGNUP_RATE_LIMITED", message: "Too many verification attempts. Please wait before trying again." } }
});

const smsAttempts = new DurableLoginAttemptTracker("admin-signup-sms", 3, 60 * 60 * 1000);
const verificationAttempts = new DurableLoginAttemptTracker("admin-signup-verification", 5, 15 * 60 * 1000);

export function createAdminSignupRequestFingerprint(phoneHash: string, displayName: string, saccoName: string, registration: string): string {
  return createHmac("sha256", env.JWT_SECRET)
    .update(`${phoneHash}\0${displayName}\0${saccoName}\0${registration}`)
    .digest("hex");
}

export function createAdminSignupCodeMac(challengeId: string, fingerprint: string, code: string): string {
  return createHmac("sha256", env.JWT_SECRET)
    .update(`${challengeId}:${fingerprint}:${code}`)
    .digest("hex");
}

export function isAdminSignupCodeValid(
  challengeId: string,
  fingerprint: string,
  code: string,
  expectedMac: string
): boolean {
  const actual = Buffer.from(createAdminSignupCodeMac(challengeId, fingerprint, code), "hex");
  const expected = Buffer.from(expectedMac, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export const adminRegistrationRouter: Router = Router();

adminRegistrationRouter.post("/register/code", validate(requestCodeSchema, "body"), requestCodeLimiter, async (req, res, next) => {
  try {
    if (!isSmsConfigured()) {
      throw new HttpError(503, "SACCO Admin sign-up requires the SMS service to be configured.", "SMS_NOT_CONFIGURED");
    }

    const input = requestCodeSchema.parse(req.body);
    const phone = canonicalizePhone(input.phone);
    const phoneHash = blindIndexPhone(phone);
    if (await smsAttempts.isLocked(phoneHash)) {
      throw new HttpError(429, "Too many verification codes were requested for this phone. Try again later.", "SIGNUP_RATE_LIMITED");
    }
    await smsAttempts.recordFailure(phoneHash);

    const challengeId = randomUUID();
    const code = String(randomInt(100_000, 1_000_000));
    const fingerprint = createAdminSignupRequestFingerprint(phoneHash, input.displayName, input.saccoName, input.registration);
    const challengeExpiresAt = new Date(Date.now() + CODE_TTL_SECONDS * 1000);
    const challengeToken = await new SignJWT({
      purpose: "admin-signup",
      phoneHash,
      fingerprint,
      codeMac: createAdminSignupCodeMac(challengeId, fingerprint, code)
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(env.JWT_ISSUER)
      .setAudience(SIGNUP_AUDIENCE)
      .setJti(challengeId)
      .setIssuedAt()
      .setExpirationTime(Math.floor(challengeExpiresAt.getTime() / 1000))
      .sign(encoder.encode(env.JWT_SECRET));

    const queued = await enqueueSms({
      to: `+${phone}`,
      message: `Matatu OS verification code: ${code}. It expires in 10 minutes. Do not share it.`,
      dedupeKey: `admin-signup:${challengeId}`
    });
    if (!queued.queued) {
      throw new HttpError(503, "The verification message could not be queued. Please try again later.", "SIGNUP_SMS_UNAVAILABLE");
    }

    res.status(202).json({ data: { challengeToken, expiresAt: challengeExpiresAt.toISOString() } });
  } catch (error) {
    next(error);
  }
});

adminRegistrationRouter.post("/register", validate(registerSchema, "body"), completeSignupLimiter, async (req, res, next) => {
  try {
    const input = registerSchema.parse(req.body);
    const phone = canonicalizePhone(input.phone);
    const phoneHash = blindIndexPhone(phone);

    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(input.challengeToken, encoder.encode(env.JWT_SECRET), {
        issuer: env.JWT_ISSUER,
        audience: SIGNUP_AUDIENCE,
        algorithms: ["HS256"]
      }));
    } catch {
      throw new HttpError(400, "The verification request expired. Request a new code.", "SIGNUP_CHALLENGE_INVALID");
    }

    const challengeId = payload.jti;
    const expectedPhoneHash = payload.phoneHash;
    const expectedFingerprint = payload.fingerprint;
    const expectedMac = payload.codeMac;
    if (typeof challengeId !== "string" || payload.purpose !== "admin-signup"
      || typeof expectedPhoneHash !== "string" || typeof expectedFingerprint !== "string" || typeof expectedMac !== "string") {
      throw new HttpError(400, "The verification request is invalid. Request a new code.", "SIGNUP_CHALLENGE_INVALID");
    }
    if (expectedPhoneHash !== phoneHash) {
      throw new HttpError(401, "The verification code does not match this phone.", "SIGNUP_CODE_INVALID");
    }

    const fingerprint = createAdminSignupRequestFingerprint(phoneHash, input.displayName, input.saccoName, input.registration);
    if (expectedFingerprint !== fingerprint) {
      throw new HttpError(401, "The verified sign-up details changed. Request a new code.", "SIGNUP_DETAILS_CHANGED");
    }

    const attemptKey = `${phoneHash}:${challengeId}`;
    if (await verificationAttempts.isLocked(attemptKey)) {
      throw new HttpError(429, "Too many incorrect verification codes. Request a new code later.", "SIGNUP_CODE_LOCKED");
    }
    if (!isAdminSignupCodeValid(challengeId, fingerprint, input.code, expectedMac)) {
      await verificationAttempts.recordFailure(attemptKey);
      throw new HttpError(401, "The verification code is incorrect.", "SIGNUP_CODE_INVALID");
    }

    const passwordHash = await hashPassword(input.password);
    const consumedChallengeHash = createHash("sha256").update(challengeId).digest("hex");
    let userId: string;

    try {
      userId = await prisma.$transaction(async (tx) => {
        try {
          await tx.rateLimitBucket.create({
            data: {
              scope: "admin-signup-consumed",
              keyHash: consumedChallengeHash,
              hits: 1,
              resetAt: new Date(Date.now() + CONSUMED_CHALLENGE_RETENTION_MS),
              updatedAt: new Date()
            }
          });
        } catch (error) {
          if (hasCode(error, "P2002")) {
            throw new HttpError(409, "This verification code has already been used. Request a new code.", "SIGNUP_CHALLENGE_USED");
          }
          throw error;
        }

        const claimPendingRequest = async () => {
          try {
            await tx.rateLimitBucket.create({
              data: {
                scope: "admin-signup-pending",
                keyHash: phoneHash,
                hits: 1,
                resetAt: new Date(Date.now() + PENDING_REQUEST_RETENTION_MS),
                updatedAt: new Date()
              }
            });
          } catch (error) {
            if (hasCode(error, "P2002")) {
              throw new HttpError(409, "A sign-up request for this phone is already awaiting review.", "SIGNUP_REQUEST_PENDING");
            }
            throw error;
          }
        };

        const existing = await tx.user.findFirst({
          where: { phoneHash },
          select: { id: true, role: true }
        });
        let userIdToUse: string;
        if (existing) {
          if (existing.role !== "SACCO_ADMIN") {
            throw new HttpError(409, "This phone is already registered for another account type.", "SIGNUP_ROLE_CONFLICT");
          }
          const membership = await tx.membership.findFirst({
            where: { userId: existing.id, status: "ACTIVE" },
            select: { id: true }
          });
          if (membership) {
            throw new HttpError(409, "This phone already has an active SACCO Admin account. Sign in instead.", "SIGNUP_ACCOUNT_EXISTS");
          }
          const latestRequest = await tx.auditEvent.findFirst({
            where: { entity: "User", entityId: existing.id, action: { in: requestStateActions } },
            orderBy: { createdAt: "desc" },
            select: { action: true }
          });
          if (latestRequest?.action !== "ADMIN_SIGNUP_REJECTED") {
            throw new HttpError(409, "A sign-up request for this phone is already awaiting review.", "SIGNUP_REQUEST_PENDING");
          }
          await claimPendingRequest();
          const user = await tx.user.update({
            where: { id: existing.id },
            data: { displayName: input.displayName, passwordHash },
            select: { id: true }
          });
          userIdToUse = user.id;
        } else {
          await claimPendingRequest();
          const user = await tx.user.create({
            data: { phone: `+${phone}`, displayName: input.displayName, passwordHash, role: "SACCO_ADMIN" },
            select: { id: true }
          });
          userIdToUse = user.id;
        }

        await recordAudit({
          actorId: userIdToUse,
          action: "ADMIN_SIGNUP_REQUESTED",
          entity: "User",
          entityId: userIdToUse,
          metadata: { saccoName: input.saccoName, registration: input.registration }
        }, tx);

        return userIdToUse;
      });
    } catch (error) {
      if (hasCode(error, "P2002")) {
        throw new HttpError(409, "This phone already has an account. Sign in or contact support.", "SIGNUP_ACCOUNT_EXISTS");
      }
      throw error;
    }

    await verificationAttempts.clear(attemptKey);
    res.status(202).json({ data: { status: "PENDING_APPROVAL", requestId: userId } });
  } catch (error) {
    next(error);
  }
});
