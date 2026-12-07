import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { validate } from "../../http/validation.js";
import { createSessionSecret, hashSessionToken, issueAccessToken } from "./tokens.js";
import { hashPassword, verifyPassword } from "./passwords.js";
import { recordAudit } from "../audit/audit.js";
import { normalizeInviteToken, hashInviteToken, invitePhone, maskPhone } from "../organizations/staffInvites.js";
import { createPrismaRateLimitStore, limiterScope } from "../../security/prismaRateLimitStore.js";
import type { Request, Response, NextFunction } from "express";

const acceptSchema = z.object({
  token: z.string().trim().min(16).max(64),
  password: z.string().min(8).max(128)
});
const previewSchema = z.object({ token: z.string().trim().min(16).max(64) });

const inviteLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: createPrismaRateLimitStore({ scope: limiterScope("invites") }),
  message: { error: { code: "STAFF_INVITE_RATE_LIMITED", message: "Too many invite attempts. Wait a minute and retry." } }
});

function tokenOf(value: string | undefined): string {
  const token = normalizeInviteToken(value ?? "");
  if (token.length !== 16 && token.length !== 32) throw new HttpError(400, "Enter the full invitation code.", "STAFF_INVITE_CODE_INVALID");
  return token;
}

export const invitesRouter: Router = Router();

invitesRouter.post("/preview", inviteLimiter, validate(previewSchema, "body"), async (req, res, next) => {
  try {
    const token = tokenOf(previewSchema.parse(req.body).token);
    const invite = await prisma.staffInvite.findUnique({
      where: { tokenHash: hashInviteToken(token) },
      include: {
        sacco: { select: { name: true } },
        adminAccessRequest: { select: { userId: true } }
      }
    });
    if (!invite || invite.acceptedAt || invite.revokedAt || invite.expiresAt <= new Date() || invite.adminAccessRequest?.userId) {
      throw new HttpError(404, "This invite is not valid. Ask your SACCO administrator for a new one.", "STAFF_INVITE_INVALID");
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({
      data: {
        saccoName: invite.sacco.name,
        role: invite.role,
        displayName: invite.displayName,
        phoneMasked: maskPhone(invitePhone(invite)),
        expiresAt: invite.expiresAt.toISOString()
      }
    });
  } catch (error) {
    next(error);
  }
});

invitesRouter.post("/accept", inviteLimiter, validate(acceptSchema, "body"), async (req, res, next) => {
  try {
    const input = acceptSchema.parse(req.body);
    const tokenHash = hashInviteToken(tokenOf(input.token));

    const invite = await prisma.staffInvite.findUnique({
      where: { tokenHash },
      include: { adminAccessRequest: { select: { userId: true } } }
    });
    if (!invite || invite.acceptedAt || invite.revokedAt || invite.expiresAt <= new Date() || invite.adminAccessRequest?.userId) {
      throw new HttpError(404, "This invite is not valid. Ask your SACCO administrator for a new one.", "STAFF_INVITE_INVALID");
    }

    const existingUser = await prisma.user.findFirst({
      where: { phoneHash: invite.phoneHash },
      select: { id: true, role: true, displayName: true, passwordHash: true }
    });

    if (existingUser) {
      if (existingUser.role !== invite.role) {
        throw new HttpError(
          409,
          `This phone belongs to an existing ${existingUser.role.replace("_", " ").toLowerCase()} account, which cannot be changed to ${invite.role.replace("_", " ").toLowerCase()}. Ask for an invite to a different number.`,
          "STAFF_ROLE_CONFLICT"
        );
      }
      const passwordOk = await verifyPassword(input.password, existingUser.passwordHash);
      if (!passwordOk) {
        throw new HttpError(401, "Enter the password already used by this phone number to accept the invite.", "AUTH_INVALID");
      }

      const membership = await prisma.membership.findUnique({
        where: { userId_saccoId: { userId: existingUser.id, saccoId: invite.saccoId } },
        select: { status: true }
      });
      if (membership?.status === "ACTIVE") {
        throw new HttpError(409, "This account is already an active member of this SACCO.", "STAFF_ALREADY_MEMBER");
      }
      if (membership?.status === "SUSPENDED") {
        throw new HttpError(403, "This membership is suspended. Ask the SACCO administrator to reinstate it.", "STAFF_MEMBERSHIP_SUSPENDED");
      }
      if (invite.role === "DRIVER" || invite.role === "RELIEF_DRIVER") {
        if (!invite.licenseNo) throw new HttpError(409, "This invite is missing a driving licence number.", "STAFF_LICENSE_REQUIRED");
        const driver = await prisma.driver.findUnique({ where: { userId: existingUser.id }, select: { licenseNo: true } });
        if (driver && driver.licenseNo !== invite.licenseNo) {
          throw new HttpError(409, "The driving licence on this invite differs from the one on file.", "STAFF_LICENSE_CONFLICT");
        }
      }
    } else if (invite.role === "DRIVER" || invite.role === "RELIEF_DRIVER") {
      if (!invite.licenseNo) throw new HttpError(409, "This invite is missing a driving licence number.", "STAFF_LICENSE_REQUIRED");
      const licenseHolder = await prisma.driver.findUnique({ where: { licenseNo: invite.licenseNo }, select: { id: true } });
      if (licenseHolder) throw new HttpError(409, "That driving licence is already registered to another driver.", "DRIVER_LICENSE_IN_USE");
    }

    const passwordHash = existingUser ? undefined : await hashPassword(input.password);
    const phone = invitePhone(invite);

    const accepted = await prisma.$transaction(async (tx) => {
      const claimed = await tx.staffInvite.updateMany({
        where: { id: invite.id, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
        data: { acceptedAt: new Date() }
      });
      if (claimed.count !== 1) {
        throw new HttpError(409, "This invite has already been used.", "STAFF_INVITE_USED");
      }

      const user = existingUser
        ? await tx.user.findUniqueOrThrow({ where: { id: existingUser.id }, select: { id: true, displayName: true, role: true, phone: true } })
        : await tx.user.create({
            data: {
              phone: `+${phone}`,
              displayName: invite.displayName,
              role: invite.role,
              passwordHash: passwordHash!
            },
            select: { id: true, displayName: true, role: true, phone: true }
          });

      await tx.membership.upsert({
        where: { userId_saccoId: { userId: user.id, saccoId: invite.saccoId } },
        update: { status: "ACTIVE" },
        create: { userId: user.id, saccoId: invite.saccoId, status: "ACTIVE" }
      });

      if (invite.role === "DRIVER" || invite.role === "RELIEF_DRIVER") {
        const existingDriver = await tx.driver.findUnique({ where: { userId: user.id }, select: { id: true } });
        if (!existingDriver) {
          await tx.driver.create({ data: { userId: user.id, licenseNo: invite.licenseNo! } });
        }
      }

      await recordAudit(
        {
          actorId: user.id,
          action: "STAFF_INVITE_ACCEPTED",
          entity: "StaffInvite",
          entityId: invite.id,
          metadata: { saccoId: invite.saccoId, role: invite.role }
        },
        tx
      );
      const accessRequest = invite.role === "SACCO_ADMIN"
        ? await tx.adminAccessRequest.findUnique({
            where: { activationInviteId: invite.id },
            select: { id: true }
          })
        : null;
      const activatedRequest = await tx.adminAccessRequest.updateMany({
        where: { activationInviteId: invite.id, status: "APPROVED" },
        data: { status: "ACTIVATED", activatedAt: new Date() }
      });
      if (activatedRequest.count === 1 && accessRequest) {
        await recordAudit({
          actorId: user.id,
          action: "ADMIN_ACCESS_ACTIVATED",
          entity: "AdminAccessRequest",
          entityId: accessRequest.id,
          metadata: { saccoId: invite.saccoId, role: invite.role }
        }, tx);
      }

      return user;
    });

    const sessionSecret = createSessionSecret();
    const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 12);
    const session = await prisma.session.create({
      data: { userId: accepted.id, tokenHash: hashSessionToken(sessionSecret), expiresAt }
    });
    const accessToken = await issueAccessToken(accepted.id, accepted.role, session.id, expiresAt);

    await recordAudit({
      actorId: accepted.id,
      action: "AUTH_LOGIN",
      entity: "User",
      entityId: accepted.id,
      metadata: { ip: req.ip ?? null, via: "STAFF_INVITE", saccoId: invite.saccoId, role: invite.role }
    });

    res.status(201).json({
      data: {
        accessToken,
        refreshToken: sessionSecret,
        expiresAt: expiresAt.toISOString(),
        user: { id: accepted.id, displayName: accepted.displayName, role: accepted.role, phone: accepted.phone },
        saccoId: invite.saccoId
      }
    });
  } catch (error) {
    next(error);
  }
});
