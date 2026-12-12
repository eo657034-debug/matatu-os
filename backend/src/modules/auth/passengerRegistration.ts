import { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import { z } from "zod";
import { env } from "../../config/env.js";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { validate } from "../../http/validation.js";
import { recordAudit } from "../audit/audit.js";
import { blindIndexPhone, canonicalizePhone } from "../../security/fieldCrypto.js";
import { createPrismaRateLimitStore, limiterScope } from "../../security/prismaRateLimitStore.js";
import { enqueueSms } from "../../jobs/outbox.js";
import { isSmsConfigured } from "../notifications/sms.js";
import { DurableLoginAttemptTracker } from "./durableAttempts.js";
import { createSessionSecret, hashSessionToken, issueAccessToken } from "./tokens.js";
import { hashPassword } from "./passwords.js";

const CODE_TTL_SECONDS = 10 * 60;
const CONSUMED_CHALLENGE_RETENTION_MS = 24 * 60 * 60 * 1000;
const SIGNUP_AUDIENCE = `${env.JWT_AUDIENCE}:passenger-signup`;
const encoder = new TextEncoder();

const phoneSchema = z.string().trim().min(9).max(20).refine((value) => {
  const phone = canonicalizePhone(value);
  return phone.startsWith("254") && phone.length === 12;
}, "Enter a valid Kenyan mobile number.");

const requestCodeSchema = z.object({ phone: phoneSchema });
const registerSchema = z.object({
  phone: phoneSchema,
  challengeToken: z.string().min(32).max(2048),
  code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code sent to your phone."),
  displayName: z.string().trim().min(2).max(80),
  password: z.string().min(8).max(128)
});

const requestCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("passenger-signup-code") }),
  message: { error: { code: "SIGNUP_RATE_LIMITED", message: "Too many sign-up requests. Please wait before trying again." } }
});

const completeSignupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("passenger-signup-verify") }),
  message: { error: { code: "SIGNUP_RATE_LIMITED", message: "Too many verification attempts. Please wait before trying again." } }
});

const smsAttempts = new DurableLoginAttemptTracker("passenger-signup-sms", 3, 60 * 60 * 1000);
const verificationAttempts = new DurableLoginAttemptTracker("passenger-signup-verification", 5, 15 * 60 * 1000);

export function createPassengerSignupCodeMac(challengeId: string, phoneHash: string, code: string): string {
  return createHmac("sha256", env.JWT_SECRET)
    .update(`${challengeId}:${phoneHash}:${code}`)
    .digest("hex");
}

export function isPassengerSignupCodeValid(
  challengeId: string,
  phoneHash: string,
  code: string,
  expectedMac: string
): boolean {
  const actual = Buffer.from(createPassengerSignupCodeMac(challengeId, phoneHash, code), "hex");
  const expected = Buffer.from(expectedMac, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export const passengerRegistrationRouter: Router = Router();

passengerRegistrationRouter.post("/register/code", validate(requestCodeSchema, "body"), requestCodeLimiter, async (req, res, next) => {
  try {
    if (!isSmsConfigured()) {
      throw new HttpError(503, "Passenger sign-up requires the SMS service to be configured.", "SMS_NOT_CONFIGURED");
    }

    const input = requestCodeSchema.parse(req.body);
    const phone = canonicalizePhone(input.phone);
    const phoneHash = blindIndexPhone(phone);
    if (await smsAttempts.isLocked(phoneHash)) {
      throw new HttpError(429, "Too many verification codes were requested for this phone. Try again later.", "SIGNUP_RATE_LIMITED");
    }
    await smsAttempts.recordFailure(phoneHash);

    const code = String(randomInt(100_000, 1_000_000));
    const challengeId = randomUUID();
    const challengeExpiresAt = new Date(Date.now() + CODE_TTL_SECONDS * 1000);
    const challengeToken = await new SignJWT({
      purpose: "passenger-signup",
      phoneHash,
      codeMac: createPassengerSignupCodeMac(challengeId, phoneHash, code)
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
      message: `Matatu GO verification code: ${code}. It expires in 10 minutes. Do not share it.`,
      dedupeKey: `passenger-signup:${challengeId}`
    });
    if (!queued.queued) {
      throw new HttpError(503, "The verification message could not be queued. Please try again later.", "SIGNUP_SMS_UNAVAILABLE");
    }

    res.status(202).json({
      data: {
        challengeToken,
        expiresAt: challengeExpiresAt.toISOString()
      }
    });
  } catch (error) {
    next(error);
  }
});

passengerRegistrationRouter.post("/register", validate(registerSchema, "body"), completeSignupLimiter, async (req, res, next) => {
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
    const expectedMac = payload.codeMac;
    if (typeof challengeId !== "string" || payload.purpose !== "passenger-signup"
      || typeof expectedPhoneHash !== "string" || typeof expectedMac !== "string") {
      throw new HttpError(400, "The verification request is invalid. Request a new code.", "SIGNUP_CHALLENGE_INVALID");
    }
    if (expectedPhoneHash !== phoneHash) {
      throw new HttpError(401, "The verification code does not match this phone.", "SIGNUP_CODE_INVALID");
    }

    const attemptKey = `${phoneHash}:${challengeId}`;
    if (await verificationAttempts.isLocked(attemptKey)) {
      throw new HttpError(429, "Too many incorrect verification codes. Request a new code later.", "SIGNUP_CODE_LOCKED");
    }
    if (!isPassengerSignupCodeValid(challengeId, phoneHash, input.code, expectedMac)) {
      await verificationAttempts.recordFailure(attemptKey);
      throw new HttpError(401, "The verification code is incorrect or does not match this phone.", "SIGNUP_CODE_INVALID");
    }

    const passwordHash = await hashPassword(input.password);
    const sessionSecret = createSessionSecret();
    const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000);
    const consumedChallengeHash = createHash("sha256").update(challengeId).digest("hex");
    const consumedChallengeScope = "passenger-signup-consumed";

    let result: {
      accessToken: string;
      refreshToken: string;
      expiresAt: string;
      user: { id: string; displayName: string; role: string };
    };
    try {
      result = await prisma.$transaction(async (tx) => {
        try {
          await tx.rateLimitBucket.create({
            data: {
              scope: consumedChallengeScope,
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

        const existing = await tx.user.findFirst({
          where: { phoneHash },
          select: { id: true, role: true }
        });
        if (existing && existing.role !== "PASSENGER") {
          throw new HttpError(409, "This phone is already registered for a staff account.", "SIGNUP_ROLE_CONFLICT");
        }

        const user = existing
          ? await tx.user.update({
              where: { id: existing.id },
              data: { displayName: input.displayName, passwordHash },
              select: { id: true, displayName: true, role: true }
            })
          : await tx.user.create({
              data: { phone: `+${phone}`, displayName: input.displayName, passwordHash, role: "PASSENGER" },
              select: { id: true, displayName: true, role: true }
            });

        const session = await tx.session.create({
          data: { userId: user.id, tokenHash: hashSessionToken(sessionSecret), expiresAt }
        });
        const accessToken = await issueAccessToken(user.id, user.role, session.id, expiresAt);
        await recordAudit({
          actorId: user.id,
          action: existing ? "PASSENGER_ACCOUNT_CLAIMED" : "PASSENGER_ACCOUNT_REGISTERED",
          entity: "User",
          entityId: user.id,
          metadata: { verification: "SMS_OTP" }
        }, tx);

        return {
          accessToken,
          refreshToken: sessionSecret,
          expiresAt: expiresAt.toISOString(),
          user
        };
      });
    } catch (error) {
      if (hasCode(error, "P2002")) {
        throw new HttpError(409, "This phone already has an account. Sign in or request a new verification code.", "SIGNUP_ACCOUNT_EXISTS");
      }
      throw error;
    }

    await verificationAttempts.clear(attemptKey);
    res.status(201).json({ data: result });
  } catch (error) {
    next(error);
  }
});
