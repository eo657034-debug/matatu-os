import { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { env } from "../../config/env.js";
import { HttpError } from "../../http/errors.js";
import { validate } from "../../http/validation.js";
import { createPrismaRateLimitStore, limiterScope } from "../../security/prismaRateLimitStore.js";
import { blindIndexPhone, decryptField, encryptField } from "../../security/fieldCrypto.js";
import { enqueueSms } from "../../jobs/outbox.js";
import { recordAudit } from "../audit/audit.js";
import { createStaffInvite, generateInviteToken, hashInviteToken, normalizeInviteToken, normalizeStaffPhone } from "../organizations/staffInvites.js";
import { isSmsConfigured } from "../notifications/sms.js";
import { authenticate, requireRoles, type AuthenticatedRequest } from "./middleware.js";
import { createSessionSecret, hashSessionToken } from "./tokens.js";
import { hashPassword } from "./passwords.js";
import { requireStepUp } from "./mfa/stepUp.js";

const requestSchema = z.object({
  name: z.string().trim().min(2).max(80),
  phone: z.string().trim().min(9).max(20),
  password: z.string().min(8).max(128),
  email: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().trim().email().max(254).optional()
  ),
  saccoName: z.string().trim().min(2).max(120),
  saccoRegistration: z.string().trim().min(2).max(40)
});

const statusSchema = z.object({ requestCode: z.string().trim().min(32).max(256) });
const reviewSchema = z.object({ message: z.string().trim().max(240).optional() });
const listSchema = z.object({ status: z.enum(["PENDING", "APPROVED", "REJECTED", "ACTIVATED"]).optional() });
const resetRequestSchema = z.object({ phone: z.string().trim().min(9).max(20) });
const resetSchema = z.object({
  phone: z.string().trim().min(9).max(20),
  code: z.string().trim().min(16).max(64),
  password: z.string().min(8).max(128)
});
const activationSchema = z.object({ activationCode: z.string().trim().min(16).max(64) });

const accessRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("admin-access-request") }),
  message: { error: { code: "ADMIN_ACCESS_RATE_LIMITED", message: "Too many requests. Please wait before trying again." } }
});

const statusLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("admin-access-status") }),
  message: { error: { code: "ADMIN_ACCESS_RATE_LIMITED", message: "Too many checks. Please wait a minute and try again." } }
});

const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("password-reset") }),
  message: { error: { code: "PASSWORD_RESET_RATE_LIMITED", message: "Too many reset attempts. Please wait before trying again." } }
});

const invitationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("admin-access-invitation") }),
  message: { error: { code: "ADMIN_ACCESS_RATE_LIMITED", message: "Too many invitation actions. Please wait before trying again." } }
});

const activationLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("admin-access-activation") }),
  message: { error: { code: "ADMIN_ACCESS_RATE_LIMITED", message: "Too many activation attempts. Wait a minute and retry." } }
});

export const adminAccessRouter: Router = Router();

adminAccessRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

adminAccessRouter.post("/requests", accessRequestLimiter, validate(requestSchema, "body"), async (req, res, next) => {
  try {
    const input = requestSchema.parse(req.body);
    const phone = normalizeStaffPhone(input.phone);
    const phoneHash = blindIndexPhone(phone);
    const registration = input.saccoRegistration.toUpperCase();
    const requestCode = createSessionSecret();
    const passwordHash = await hashPassword(input.password);
    const accessRequest = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${phoneHash}, 0))`;
      const existingUser = await tx.user.findFirst({
        where: { phoneHash },
        select: { id: true }
      });
      if (existingUser) {
        throw new HttpError(409, "An account already uses this phone number. Sign in instead of registering another Admin account.", "ADMIN_ACCESS_ACCOUNT_EXISTS");
      }
      const duplicate = await tx.adminAccessRequest.findFirst({
        where: { phoneHash, saccoRegistration: registration, status: "PENDING" },
        select: { id: true }
      });
      if (duplicate) {
        throw new HttpError(409, "A request with this phone number is already being reviewed. Use your request code to check its status.", "ADMIN_ACCESS_REQUEST_PENDING");
      }
      const user = await tx.user.create({
        data: {
          phone: `+${phone}`,
          displayName: input.name,
          passwordHash,
          role: "SACCO_ADMIN"
        },
        select: { id: true }
      });
      const request = await tx.adminAccessRequest.create({
        data: {
          userId: user.id,
          applicantName: input.name,
          phoneEnc: encryptField(phone, "admin-access-request"),
          phoneHash,
          ...(input.email ? { applicantEmailEnc: encryptField(input.email.toLowerCase(), "admin-access-request-email") } : {}),
          saccoName: input.saccoName,
          saccoRegistration: registration,
          statusTokenHash: hashSessionToken(requestCode)
        },
        select: { id: true, userId: true }
      });
      await recordAudit({
        actorId: user.id,
        action: "ADMIN_ACCESS_REQUESTED",
        entity: "AdminAccessRequest",
        entityId: request.id,
        metadata: { saccoRegistration: registration }
      }, tx);
      return request;
    });

    res.status(201).json({
      data: {
        requestCode,
        status: "PENDING",
        message: "Your account and SACCO application have been submitted. The Creator must approve it before SACCO access is activated. Keep your password and request code."
      }
    });
  } catch (error) {
    next(error);
  }
});

adminAccessRouter.post("/status", statusLimiter, validate(statusSchema, "body"), async (req, res, next) => {
  try {
    const { requestCode } = statusSchema.parse(req.body);
    const accessRequest = await prisma.adminAccessRequest.findUnique({
      where: { statusTokenHash: hashSessionToken(requestCode) },
      select: { status: true, saccoName: true, reviewMessage: true }
    });
    if (!accessRequest) throw new HttpError(404, "We could not find that request. Check the code and try again.", "ADMIN_ACCESS_REQUEST_NOT_FOUND");
    res.json({
      data: {
        status: accessRequest.status,
        saccoName: accessRequest.saccoName,
        message: accessRequest.reviewMessage
      }
    });
  } catch (error) {
    next(error);
  }
});

adminAccessRouter.post("/activate", activationLimiter, authenticate, requireRoles("SACCO_ADMIN"), validate(activationSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const activationCode = normalizeInviteToken(activationSchema.parse(req.body).activationCode);
    if (activationCode.length !== 32) {
      throw new HttpError(400, "Enter the full activation code.", "ADMIN_ACCESS_ACTIVATION_CODE_INVALID");
    }
    const tokenHash = hashInviteToken(activationCode);
    const now = new Date();
    const invite = await prisma.staffInvite.findUnique({
      where: { tokenHash },
      select: { id: true, saccoId: true, role: true, phoneHash: true, acceptedAt: true, revokedAt: true, expiresAt: true }
    });
    if (!invite || invite.role !== "SACCO_ADMIN") {
      throw new HttpError(404, "This activation code is not valid for this account.", "ADMIN_ACCESS_ACTIVATION_CODE_INVALID");
    }
    const request = await prisma.adminAccessRequest.findUnique({
      where: { activationInviteId: invite.id },
      select: {
        id: true,
        userId: true,
        phoneHash: true,
        saccoId: true,
        status: true,
        activatedAt: true,
        inviteExpiresAt: true,
        sacco: { select: { active: true } }
      }
    });
    if (
      !request
      || request.userId !== req.auth!.userId
      || !request.saccoId
      || request.saccoId !== invite.saccoId
      || request.phoneHash !== invite.phoneHash
    ) {
      throw new HttpError(404, "This activation code is not valid for this account.", "ADMIN_ACCESS_ACTIVATION_CODE_INVALID");
    }
    if (request.status !== "APPROVED" || request.activatedAt) {
      throw new HttpError(409, "This Admin application is not awaiting activation.", "ADMIN_ACCESS_ACTIVATION_NOT_AVAILABLE");
    }
    if (
      !request.sacco?.active
      || invite.revokedAt
      || invite.acceptedAt
      || invite.expiresAt <= now
      || !request.inviteExpiresAt
      || request.inviteExpiresAt <= now
      || request.inviteExpiresAt.getTime() !== invite.expiresAt.getTime()
    ) {
      throw new HttpError(410, "This activation code has expired or been revoked. Ask the Creator to issue a new code.", "ADMIN_ACCESS_ACTIVATION_CODE_UNAVAILABLE");
    }
    const saccoId = request.saccoId;
    if (!saccoId) throw new HttpError(404, "This activation code is not valid for this account.", "ADMIN_ACCESS_ACTIVATION_CODE_INVALID");

    await prisma.$transaction(async (tx) => {
      const currentUser = await tx.user.findUnique({
        where: { id: req.auth!.userId },
        select: { role: true, phoneHash: true }
      });
      if (currentUser?.role !== "SACCO_ADMIN" || currentUser.phoneHash !== request.phoneHash) {
        throw new HttpError(404, "This activation code is not valid for this account.", "ADMIN_ACCESS_ACTIVATION_CODE_INVALID");
      }
      const claimedInvite = await tx.staffInvite.updateMany({
        where: {
          id: invite.id,
          tokenHash,
          saccoId,
          role: "SACCO_ADMIN",
          phoneHash: request.phoneHash,
          acceptedAt: null,
          revokedAt: null,
          expiresAt: { gt: now }
        },
        data: { acceptedAt: now }
      });
      if (claimedInvite.count !== 1) {
        throw new HttpError(409, "This activation code has already been used or revoked.", "ADMIN_ACCESS_ACTIVATION_CODE_USED");
      }
      const activatedRequest = await tx.adminAccessRequest.updateMany({
        where: {
          id: request.id,
          userId: req.auth!.userId,
          saccoId,
          status: "APPROVED",
          activationInviteId: invite.id,
          activatedAt: null,
          inviteExpiresAt: { gt: now }
        },
        data: { status: "ACTIVATED", activatedAt: now }
      });
      if (activatedRequest.count !== 1) {
        throw new HttpError(409, "This Admin application changed before activation completed.", "ADMIN_ACCESS_ACTIVATION_CONFLICT");
      }
      const membership = await tx.membership.updateMany({
        where: { userId: req.auth!.userId, saccoId, status: "INVITED" },
        data: { status: "ACTIVE" }
      });
      if (membership.count !== 1) {
        throw new HttpError(409, "The approved SACCO membership is not ready for activation.", "ADMIN_ACCESS_MEMBERSHIP_NOT_READY");
      }
      await recordAudit({
        actorId: req.auth!.userId,
        action: "ADMIN_ACCESS_ACTIVATED",
        entity: "AdminAccessRequest",
        entityId: request.id,
        metadata: { saccoId, inviteId: invite.id }
      }, tx);
    });

    res.json({ data: { status: "ACTIVATED", saccoId } });
  } catch (error) {
    next(error);
  }
});

adminAccessRouter.get("/requests", authenticate, requireRoles("CREATOR"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const query = listSchema.parse(req.query);
    const requests = await prisma.adminAccessRequest.findMany({
      ...(query.status ? { where: { status: query.status } } : {}),
      orderBy: { createdAt: "asc" },
      take: 100,
      select: {
        id: true,
        applicantName: true,
        phoneEnc: true,
        applicantEmailEnc: true,
        saccoName: true,
        saccoRegistration: true,
        status: true,
        reviewMessage: true,
        inviteExpiresAt: true,
        createdAt: true
      }
    });
    res.json({
      data: requests.map((request) => ({
        id: request.id,
        name: request.applicantName,
        phone: decryptField(request.phoneEnc, "admin-access-request"),
        email: request.applicantEmailEnc ? decryptField(request.applicantEmailEnc, "admin-access-request-email") : null,
        saccoName: request.saccoName,
        saccoRegistration: request.saccoRegistration,
        status: request.status,
        reviewMessage: request.reviewMessage,
        inviteExpiresAt: request.inviteExpiresAt?.toISOString() ?? null,
        createdAt: request.createdAt.toISOString()
      }))
    });
  } catch (error) {
    next(error);
  }
});

adminAccessRouter.post("/requests/:requestId/approve", authenticate, requireRoles("CREATOR"), invitationLimiter, requireStepUp("staff.manage"), validate(reviewSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const requestId = req.params.requestId;
    if (typeof requestId !== "string") throw new HttpError(400, "The access request could not be identified.", "ADMIN_ACCESS_REQUEST_INVALID");
    const input = reviewSchema.parse(req.body);
    const accessRequest = await prisma.adminAccessRequest.findUnique({ where: { id: requestId } });
    if (!accessRequest || accessRequest.status !== "PENDING") {
      throw new HttpError(409, "This request is no longer waiting for review.", "ADMIN_ACCESS_REQUEST_ALREADY_REVIEWED");
    }
    if (!accessRequest.userId) {
      throw new HttpError(409, "This legacy request has no registered account. The applicant must submit a new application before approval.", "ADMIN_ACCESS_ACCOUNT_NOT_LINKED");
    }
    const claimedAt = new Date();
    const approval = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`admin-access-sacco:${accessRequest.saccoRegistration}`}, 0))`;
      const result = await tx.adminAccessRequest.updateMany({
        where: { id: accessRequest.id, status: "PENDING" },
        data: {
          status: "APPROVED",
          reviewMessage: input.message ?? null,
          reviewedById: req.auth!.userId,
          reviewedAt: claimedAt,
          invitationClaimedAt: claimedAt
        }
      });
      if (result.count !== 1) return { claimed: false as const };

      const existingUser = await tx.user.findFirst({
        where: { phoneHash: accessRequest.phoneHash },
        select: { id: true, role: true }
      });
      if (!existingUser || existingUser.id !== accessRequest.userId) {
        throw new HttpError(409, "The registered account no longer matches this application.", "ADMIN_ACCESS_ACCOUNT_NOT_LINKED");
      }
      if (existingUser && existingUser.role !== "SACCO_ADMIN") {
        throw new HttpError(
          409,
          `This phone belongs to a ${existingUser.role.replace("_", " ").toLowerCase()} account. Use a number that will belong to the SACCO administrator.`,
          "STAFF_ROLE_CONFLICT"
        );
      }

      let sacco = await tx.sacco.findUnique({
        where: { registration: accessRequest.saccoRegistration },
        select: { id: true, active: true }
      });
      if (sacco && !sacco.active) {
        throw new HttpError(409, "This registration belongs to an inactive SACCO. Resolve its status before approving another Admin.", "ADMIN_ACCESS_SACCO_INACTIVE");
      }
      if (!sacco) {
        sacco = await tx.sacco.create({
          data: {
            name: accessRequest.saccoName,
            registration: accessRequest.saccoRegistration,
            plan: "BASIC"
          },
          select: { id: true, active: true }
        });
        await recordAudit({
          actorId: req.auth!.userId,
          action: "SACCO_CREATED",
          entity: "Sacco",
          entityId: sacco.id,
          metadata: { plan: "BASIC", source: "ADMIN_ACCESS_REQUEST", adminAccessRequestId: accessRequest.id }
        }, tx);
      }
      if (existingUser) {
        const membership = await tx.membership.findFirst({
          where: { userId: existingUser.id, saccoId: sacco.id },
          select: { status: true }
        });
        if (membership?.status === "ACTIVE") {
          throw new HttpError(409, "This Admin already belongs to the requested SACCO.", "STAFF_ALREADY_MEMBER");
        }
        if (membership?.status === "SUSPENDED") {
          throw new HttpError(409, "This Admin's SACCO membership is suspended. Reinstate it instead of creating another invite.", "STAFF_MEMBERSHIP_SUSPENDED");
        }
        if (membership?.status === "REMOVED") {
          throw new HttpError(409, "This Admin's SACCO membership was removed and cannot be reactivated by a new application.", "STAFF_MEMBERSHIP_REMOVED");
        }
      }
      const pendingInvite = await tx.staffInvite.findFirst({
        where: {
          saccoId: sacco.id,
          phoneHash: accessRequest.phoneHash,
          acceptedAt: null,
          revokedAt: null,
          expiresAt: { gt: claimedAt }
        },
        select: { id: true }
      });
      if (pendingInvite) {
        throw new HttpError(409, "An invitation for this phone number is already pending for the requested SACCO.", "STAFF_INVITE_PENDING");
      }
      await tx.adminAccessRequest.update({
        where: { id: accessRequest.id },
        data: { saccoId: sacco.id }
      });
      await tx.membership.upsert({
        where: { userId_saccoId: { userId: existingUser.id, saccoId: sacco.id } },
        update: {},
        create: { userId: existingUser.id, saccoId: sacco.id, status: "INVITED" }
      });
      await recordAudit({
        actorId: req.auth!.userId,
        action: "ADMIN_ACCESS_REQUEST_APPROVED",
        entity: "AdminAccessRequest",
        entityId: accessRequest.id,
        metadata: { saccoId: sacco.id }
      }, tx);
      return { claimed: true as const, saccoId: sacco.id };
    }, { maxWait: 30_000, timeout: 30_000 });
    if (!approval.claimed) throw new HttpError(409, "This request is no longer waiting for review.", "ADMIN_ACCESS_REQUEST_ALREADY_REVIEWED");

    let invitation;
    try {
      invitation = await issueActivationInvite(
        accessRequest.id,
        accessRequest.applicantName,
        accessRequest.phoneEnc,
        req.auth!.userId,
        null,
        claimedAt,
        false
      );
    } catch (error) {
      await prisma.adminAccessRequest.updateMany({
        where: { id: accessRequest.id, status: "APPROVED", invitationClaimedAt: claimedAt },
        data: { invitationClaimedAt: null }
      });
      throw error;
    }
    res.json({
      data: {
        status: "APPROVED",
        inviteExpiresAt: invitation.invite.expiresAt.toISOString(),
        activationCode: invitation.activationCode
      }
    });
  } catch (error) {
    next(error);
  }
});

adminAccessRouter.post("/requests/:requestId/reject", authenticate, requireRoles("CREATOR"), invitationLimiter, requireStepUp("staff.manage"), validate(reviewSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const requestId = req.params.requestId;
    if (typeof requestId !== "string") throw new HttpError(400, "The access request could not be identified.", "ADMIN_ACCESS_REQUEST_INVALID");
    const input = reviewSchema.parse(req.body);
    const accessRequest = await prisma.adminAccessRequest.findUnique({ where: { id: requestId } });
    if (!accessRequest || accessRequest.status !== "PENDING") {
      throw new HttpError(409, "This request is no longer waiting for review.", "ADMIN_ACCESS_REQUEST_ALREADY_REVIEWED");
    }
    const reviewedAt = new Date();
    const rejected = await prisma.$transaction(async (tx) => {
      const result = await tx.adminAccessRequest.updateMany({
        where: { id: accessRequest.id, status: "PENDING" },
        data: {
          status: "REJECTED",
          reviewMessage: input.message ?? null,
          reviewedById: req.auth!.userId,
          reviewedAt
        }
      });
      if (result.count !== 1) return false;
      await recordAudit({
        actorId: req.auth!.userId,
        action: "ADMIN_ACCESS_REQUEST_REJECTED",
        entity: "AdminAccessRequest",
        entityId: accessRequest.id
      }, tx);
      return true;
    });
    if (!rejected) throw new HttpError(409, "This request is no longer waiting for review.", "ADMIN_ACCESS_REQUEST_ALREADY_REVIEWED");

    res.json({ data: { status: "REJECTED" } });
  } catch (error) {
    next(error);
  }
});

adminAccessRouter.post("/requests/:requestId/invitation/reissue", authenticate, requireRoles("CREATOR"), invitationLimiter, requireStepUp("staff.manage"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const requestId = req.params.requestId;
    if (typeof requestId !== "string") throw new HttpError(400, "The access request could not be identified.", "ADMIN_ACCESS_REQUEST_INVALID");
    const accessRequest = await prisma.adminAccessRequest.findUnique({ where: { id: requestId } });
    const sacco = accessRequest?.saccoId
      ? await prisma.sacco.findFirst({ where: { id: accessRequest.saccoId, active: true }, select: { id: true } })
      : null;
    if (!accessRequest || accessRequest.status !== "APPROVED" || !sacco) {
      throw new HttpError(409, "Only an approved request for an active SACCO can receive an invitation.", "ADMIN_ACCESS_INVITATION_NOT_AVAILABLE");
    }
    const claimedAt = new Date();
    const claim = await prisma.adminAccessRequest.updateMany({
      where: {
        id: accessRequest.id,
        status: "APPROVED",
        OR: [{ invitationClaimedAt: null }, { invitationClaimedAt: { lt: new Date(claimedAt.getTime() - 30_000) } }]
      },
      data: { invitationClaimedAt: claimedAt }
    });
    if (claim.count !== 1) throw new HttpError(409, "An invitation was just issued. Wait 30 seconds before trying again.", "ADMIN_ACCESS_INVITATION_BUSY");
    let invite;
    try {
      invite = await issueActivationInvite(
        accessRequest.id,
        accessRequest.applicantName,
        accessRequest.phoneEnc,
        req.auth!.userId,
        accessRequest.activationInviteId,
        claimedAt,
        true
      );
    } catch (error) {
      await prisma.adminAccessRequest.updateMany({
        where: { id: accessRequest.id, invitationClaimedAt: claimedAt },
        data: { invitationClaimedAt: null }
      });
      throw error;
    }
    res.json({
      data: {
        status: "APPROVED",
        inviteExpiresAt: invite.invite.expiresAt.toISOString(),
        activationCode: invite.activationCode
      }
    });
  } catch (error) {
    next(error);
  }
});

adminAccessRouter.post("/requests/:requestId/invitation/revoke", authenticate, requireRoles("CREATOR"), invitationLimiter, requireStepUp("staff.manage"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const requestId = req.params.requestId;
    if (typeof requestId !== "string") throw new HttpError(400, "The access request could not be identified.", "ADMIN_ACCESS_REQUEST_INVALID");
    const revokedAt = new Date();
    const revoked = await prisma.$transaction(async (tx) => {
      const request = await tx.adminAccessRequest.findFirst({
        where: { id: requestId, status: "APPROVED", activationInviteId: { not: null } },
        select: { activationInviteId: true, saccoId: true }
      });
      if (!request?.activationInviteId) return false;
      const inviteResult = await tx.staffInvite.updateMany({
        where: { id: request.activationInviteId, acceptedAt: null, revokedAt: null },
        data: { revokedAt }
      });
      if (inviteResult.count !== 1) return false;
      const requestResult = await tx.adminAccessRequest.updateMany({
        where: { id: requestId, status: "APPROVED", activationInviteId: request.activationInviteId },
        data: { activationInviteId: null, inviteExpiresAt: null, invitationClaimedAt: null }
      });
      if (requestResult.count !== 1) throw new HttpError(409, "This invitation is no longer active.", "ADMIN_ACCESS_INVITATION_NOT_ACTIVE");
      await recordAudit({
        actorId: req.auth!.userId,
        action: "ADMIN_ACCESS_INVITATION_REVOKED",
        entity: "AdminAccessRequest",
        entityId: requestId,
        metadata: { saccoId: request.saccoId }
      }, tx);
      return true;
    });
    if (!revoked) throw new HttpError(409, "This invitation is no longer active.", "ADMIN_ACCESS_INVITATION_NOT_ACTIVE");
    res.json({ data: { status: "APPROVED", revoked: true } });
  } catch (error) {
    next(error);
  }
});

async function issueActivationInvite(
  requestId: string,
  applicantName: string,
  phoneEnc: string,
  actorId: string,
  priorInviteId: string | null,
  claimedAt: Date | null,
  replacePending: boolean
) {
  const accessRequest = await prisma.adminAccessRequest.findUnique({
    where: { id: requestId },
    select: { saccoId: true, status: true, userId: true }
  });
  if (!accessRequest?.saccoId || !accessRequest.userId || accessRequest.status !== "APPROVED") {
    throw new HttpError(409, "This request is not ready for an activation code.", "ADMIN_ACCESS_ACTIVATION_NOT_AVAILABLE");
  }
  const saccoId = accessRequest.saccoId;
  if (priorInviteId) {
    await prisma.staffInvite.updateMany({
      where: { id: priorInviteId, acceptedAt: null, revokedAt: null },
      data: { revokedAt: new Date() }
    });
  } else if (replacePending) {
    const phone = decryptField(phoneEnc, "admin-access-request");
    await prisma.staffInvite.updateMany({
      where: {
        saccoId,
        phoneHash: blindIndexPhone(phone),
        acceptedAt: null,
        revokedAt: null,
        expiresAt: { gt: new Date() }
      },
      data: { revokedAt: new Date() }
    });
  }
  const phone = decryptField(phoneEnc, "admin-access-request");
  const invite = await createStaffInvite({
    saccoId,
    role: "SACCO_ADMIN",
    phone,
    displayName: applicantName,
    actorId,
    tokenLength: 32,
    queueSms: false
  });

  try {
    await prisma.$transaction(async (tx) => {
      const linked = await tx.adminAccessRequest.updateMany({
        where: { id: requestId, status: "APPROVED", invitationClaimedAt: claimedAt },
        data: {
          activationInviteId: invite.invite.id,
          inviteExpiresAt: invite.invite.expiresAt,
          invitationClaimedAt: replacePending ? claimedAt : null
        }
      });
      if (linked.count !== 1) throw new HttpError(409, "This invitation could not be linked to the access request.", "ADMIN_ACCESS_INVITATION_LINK_FAILED");
      await recordAudit({
        actorId,
        action: "ADMIN_ACCESS_ACTIVATION_CODE_ISSUED",
        entity: "AdminAccessRequest",
        entityId: requestId,
        metadata: { saccoId, inviteExpiresAt: invite.invite.expiresAt.toISOString(), inviteId: invite.invite.id }
      }, tx);
    });
  } catch (error) {
    await prisma.staffInvite.updateMany({
      where: { id: invite.invite.id, acceptedAt: null, revokedAt: null },
      data: { revokedAt: new Date() }
    });
    throw error;
  }

  return { invite: invite.invite, activationCode: invite.token };
}

function buildPasswordResetUrl(token: string): string {
  const baseUrl = env.ADMIN_APP_URL ?? env.WEB_ORIGIN;
  const url = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  url.hash = new URLSearchParams({ "password-reset": token }).toString();
  return url.toString();
}

adminAccessRouter.post("/requests/:requestId/password-reset/link", authenticate, requireRoles("CREATOR"), invitationLimiter, requireStepUp("staff.manage"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const requestId = req.params.requestId;
    if (typeof requestId !== "string") throw new HttpError(400, "The access request could not be identified.", "ADMIN_ACCESS_REQUEST_INVALID");
    const accessRequest = await prisma.adminAccessRequest.findUnique({
      where: { id: requestId },
      select: { status: true, phoneHash: true, saccoId: true, sacco: { select: { active: true } } }
    });
    if (accessRequest?.status !== "ACTIVATED" || !accessRequest.saccoId || !accessRequest.sacco?.active) {
      throw new HttpError(409, "A recovery link is available only for an active, approved Admin account.", "ADMIN_ACCESS_RECOVERY_NOT_AVAILABLE");
    }

    const user = await prisma.user.findFirst({
      where: {
        phoneHash: accessRequest.phoneHash,
        role: "SACCO_ADMIN",
        memberships: { some: { saccoId: accessRequest.saccoId, status: "ACTIVE" } }
      },
      select: { id: true }
    });
    if (!user) throw new HttpError(409, "The approved Admin account is not active. Check the SACCO membership before continuing.", "ADMIN_ACCESS_RECOVERY_NOT_AVAILABLE");

    const token = generateInviteToken(32);
    const tokenHash = hashInviteToken(token);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 60 * 1000);
    await prisma.$transaction(async (tx) => {
      await tx.passwordResetToken.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: now }
      });
      await tx.passwordResetToken.create({
        data: { userId: user.id, tokenHash, expiresAt }
      });
      await recordAudit({
        actorId: req.auth!.userId,
        action: "AUTH_PASSWORD_RESET_LINK_ISSUED",
        entity: "User",
        entityId: user.id,
        metadata: { saccoId: accessRequest.saccoId, expiresAt: expiresAt.toISOString() }
      }, tx);
    });

    res.setHeader("Cache-Control", "no-store");
    res.json({ data: { resetUrl: buildPasswordResetUrl(token), expiresAt: expiresAt.toISOString() } });
  } catch (error) {
    next(error);
  }
});

const passwordResetRequestHandler = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = resetRequestSchema.parse(req.body);
    const phone = normalizeStaffPhone(input.phone);
    const phoneHash = blindIndexPhone(phone);
    const user = await prisma.user.findFirst({
      where: { phoneHash, role: { in: ["SACCO_ADMIN", "DISPATCHER"] } },
      select: { id: true, phone: true }
    });

    if (user && isSmsConfigured()) {
      const code = generateInviteToken();
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
      const token = await prisma.$transaction(async (tx) => {
        await tx.passwordResetToken.updateMany({
          where: { userId: user.id, usedAt: null },
          data: { usedAt: new Date() }
        });
        return tx.passwordResetToken.create({
          data: { userId: user.id, tokenHash: hashInviteToken(code), expiresAt }
        });
      });
      const queued = await enqueueSms({
        to: user.phone,
        dedupeKey: `password-reset:${token.id}`,
        message: `Matatu OS password reset code: ${code}. It expires in 15 minutes. If you did not ask for this, ignore this message.`
      });
      if (!queued.queued && !queued.duplicate) {
        await prisma.passwordResetToken.updateMany({ where: { id: token.id, usedAt: null }, data: { usedAt: new Date() } });
      }
    }

    res.status(202).json({ data: { message: "If there is an Admin account for this number, reset instructions will be sent by SMS. If you do not receive them, ask the platform Creator for a private recovery link." } });
  } catch (error) {
    next(error);
  }
};

const passwordResetConfirmHandler = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = resetSchema.parse(req.body);
    const phoneHash = blindIndexPhone(normalizeStaffPhone(input.phone));
    const tokenHash = hashInviteToken(input.code);
    const reset = await prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      select: { id: true, userId: true, expiresAt: true, usedAt: true, user: { select: { phoneHash: true, role: true } } }
    });
    if (!reset || reset.usedAt || reset.expiresAt <= new Date() || reset.user.phoneHash !== phoneHash || !["SACCO_ADMIN", "DISPATCHER"].includes(reset.user.role)) {
      throw new HttpError(400, "That reset code is not valid. Request a new one and try again.", "PASSWORD_RESET_INVALID");
    }

    const passwordHash = await hashPassword(input.password);
    const now = new Date();
    const updated = await prisma.$transaction(async (tx) => {
      const claimed = await tx.passwordResetToken.updateMany({
        where: { id: reset.id, userId: reset.userId, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now }
      });
      if (claimed.count !== 1) return false;
      await tx.user.update({ where: { id: reset.userId }, data: { passwordHash } });
      await tx.passwordResetToken.updateMany({
        where: { userId: reset.userId, id: { not: reset.id }, usedAt: null },
        data: { usedAt: now }
      });
      await tx.session.updateMany({ where: { userId: reset.userId, revokedAt: null }, data: { revokedAt: now } });
      await tx.auditEvent.create({
        data: {
          actorId: reset.userId,
          action: "AUTH_PASSWORD_RESET",
          entity: "User",
          entityId: reset.userId
        }
      });
      return true;
    });
    if (!updated) throw new HttpError(400, "That reset code is not valid. Request a new one and try again.", "PASSWORD_RESET_INVALID");
    res.json({ data: { message: "Your password has been changed. Sign in with your new password." } });
  } catch (error) {
    next(error);
  }
};

adminAccessRouter.post("/password-reset/request", passwordResetLimiter, validate(resetRequestSchema, "body"), passwordResetRequestHandler);
adminAccessRouter.post("/password-reset/confirm", passwordResetLimiter, validate(resetSchema, "body"), passwordResetConfirmHandler);
