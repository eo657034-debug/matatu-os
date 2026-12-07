import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { recordAudit } from "../audit/audit.js";
import { authenticate, requireRoles, requireSaccoMembership, type AuthenticatedRequest } from "../auth/middleware.js";
import { requireStepUp } from "../auth/mfa/stepUp.js";
import { STAFF_ROLES, buildStaffInvitationUrl, createStaffInvite, inviteSummary, type CreatedStaffInvite } from "./staffInvites.js";

const inviteSchema = z.object({
  role: z.enum(["SACCO_ADMIN", "DISPATCHER", "CONDUCTOR", "TURNBOY", "INSPECTOR", "RELIEF_DRIVER", "DRIVER"]),
  phone: z.string().trim().min(9).max(20),
  displayName: z.string().trim().min(2).max(80),
  licenseNo: z.string().trim().min(3).max(24).optional()
});

const statusSchema = z.object({
  status: z.enum(["ACTIVE", "SUSPENDED", "REMOVED"])
});

const STAFF_ROLE_FILTER = ["SACCO_ADMIN", "DISPATCHER", "CONDUCTOR", "TURNBOY", "INSPECTOR", "RELIEF_DRIVER", "DRIVER"] as const;
const ACTIVE_TRIP_STATUSES = ["SCHEDULED", "BOARDING", "IN_TRANSIT"] as const;

export const staffRouter: Router = Router({ mergeParams: true });

function saccoIdOf(req: AuthenticatedRequest): string {
  const saccoId = routeParam(req, "saccoId");
  if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");
  return saccoId;
}

function createdInviteBody(created: CreatedStaffInvite, invitedByName: string | null) {
  return { ...inviteSummary(created.invite, invitedByName), smsQueued: created.smsQueued };
}

staffRouter.get("/", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = saccoIdOf(req);
    const memberships = await prisma.membership.findMany({
      where: { saccoId, user: { role: { in: [...STAFF_ROLE_FILTER] } } },
      orderBy: { user: { displayName: "asc" } },
      select: {
        status: true,
        createdAt: true,
        user: {
          select: {
            id: true,
            displayName: true,
            phone: true,
            role: true,
            driver: {
              select: {
                id: true,
                licenseNo: true,
                verifiedAt: true,
                assignments: {
                  where: { vehicle: { saccoId } },
                  select: { vehicle: { select: { id: true, fleetNumber: true, plateNumber: true } } }
                }
              }
            }
          }
        }
      }
    });

    const members = memberships.map((membership) => ({
      userId: membership.user.id,
      displayName: membership.user.displayName,
      phone: membership.user.phone,
      role: membership.user.role,
      membershipStatus: membership.status,
      joinedAt: membership.createdAt.toISOString(),
      isSelf: membership.user.id === req.auth?.userId,
      driver: membership.user.driver
        ? {
            id: membership.user.driver.id,
            licenseNo: membership.user.driver.licenseNo,
            verifiedAt: membership.user.driver.verifiedAt ? membership.user.driver.verifiedAt.toISOString() : null,
            assignedVehicles: membership.user.driver.assignments.map((assignment) => assignment.vehicle)
          }
        : null
    }));

    res.setHeader("Cache-Control", "no-store");
    res.json({ data: { generatedAt: new Date().toISOString(), total: members.length, members } });
  } catch (error) {
    next(error);
  }
});

staffRouter.get("/invites", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = saccoIdOf(req);
    const invites = await prisma.staffInvite.findMany({
      where: { saccoId, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
      include: { invitedBy: { select: { displayName: true } } }
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({
      data: {
        generatedAt: new Date().toISOString(),
        total: invites.length,
        invites: invites.map((invite) => inviteSummary(invite, invite.invitedBy?.displayName ?? null))
      }
    });
  } catch (error) {
    next(error);
  }
});

staffRouter.post("/invites", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN"), requireStepUp("staff.manage"), validate(inviteSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = saccoIdOf(req);
    const input = inviteSchema.parse(req.body);
    if (req.auth?.role === "SACCO_ADMIN" && input.role === "SACCO_ADMIN") {
      throw new HttpError(403, "Only the platform creator can appoint SACCO administrators.", "STAFF_ROLE_FORBIDDEN");
    }
    const created = await createStaffInvite({
      saccoId,
      role: input.role,
      phone: input.phone,
      displayName: input.displayName,
      licenseNo: input.licenseNo,
      actorId: req.auth!.userId
    });
    const invitationUrl = created.smsQueued ? undefined : buildStaffInvitationUrl(created.token);
    if (invitationUrl) {
      await recordAudit({
        actorId: req.auth!.userId,
        action: "STAFF_INVITE_PROVIDER_UNAVAILABLE",
        entity: "StaffInvite",
        entityId: created.invite.id,
        metadata: { saccoId, role: input.role, channel: "PRIVATE_LINK" }
      });
    }
    const actor = await prisma.user.findUnique({ where: { id: req.auth!.userId }, select: { displayName: true } });
    res.status(201).json({
      data: {
        ...createdInviteBody(created, actor?.displayName ?? null),
        ...(invitationUrl ? { invitationUrl } : {})
      }
    });
  } catch (error) {
    next(error);
  }
});

staffRouter.delete("/invites/:inviteId", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN"), requireStepUp("staff.manage"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = saccoIdOf(req);
    const inviteId = routeParam(req, "inviteId");
    if (!inviteId) throw new HttpError(400, "Invite ID is required", "STAFF_INVITE_ID_REQUIRED");

    const revoked = await prisma.staffInvite.updateMany({
      where: { id: inviteId, saccoId, acceptedAt: null, revokedAt: null },
      data: { revokedAt: new Date() }
    });
    if (revoked.count !== 1) throw new HttpError(404, "Invite not found or already used", "STAFF_INVITE_NOT_FOUND");

    await recordAudit({
      actorId: req.auth!.userId,
      action: "STAFF_INVITE_REVOKED",
      entity: "StaffInvite",
      entityId: inviteId,
      metadata: { saccoId }
    });
    res.json({ data: { id: inviteId, revoked: true } });
  } catch (error) {
    next(error);
  }
});

staffRouter.patch("/:userId", authenticate, requireSaccoMembership, requireRoles("CREATOR", "SACCO_ADMIN"), requireStepUp("staff.manage"), validate(statusSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = saccoIdOf(req);
    const userId = routeParam(req, "userId");
    if (!userId) throw new HttpError(400, "User ID is required", "STAFF_USER_ID_REQUIRED");
    const { status } = statusSchema.parse(req.body);

    if (userId === req.auth!.userId) throw new HttpError(400, "You cannot change your own membership.", "STAFF_SELF_CHANGE");
    const target = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    if (!target) throw new HttpError(404, "Staff member not found", "STAFF_NOT_FOUND");
    if (target.role === "CREATOR") throw new HttpError(403, "The platform creator account cannot be changed here.", "STAFF_CREATOR_PROTECTED");
    if (!STAFF_ROLES.includes(target.role as (typeof STAFF_ROLES)[number])) {
      throw new HttpError(400, "This membership is not a staff role.", "STAFF_ROLE_UNSUPPORTED");
    }

    const membership = await prisma.membership.findUnique({
      where: { userId_saccoId: { userId, saccoId } },
      select: { id: true, status: true }
    });
    if (!membership) throw new HttpError(404, "Staff member not found", "STAFF_NOT_FOUND");

    if (target.role === "SACCO_ADMIN" && status !== "ACTIVE" && membership.status === "ACTIVE") {
      const otherAdmins = await prisma.membership.count({
        where: { saccoId, status: "ACTIVE", userId: { not: userId }, user: { role: "SACCO_ADMIN" } }
      });
      if (otherAdmins === 0) {
        throw new HttpError(409, "This is the last active SACCO administrator. Appoint another admin first.", "STAFF_LAST_ADMIN");
      }
    }

    let driverId: string | null = null;
    if (status === "REMOVED") {
      const driver = await prisma.driver.findUnique({ where: { userId }, select: { id: true } });
      if (driver) {
        driverId = driver.id;
        const activeTrips = await prisma.trip.count({
          where: { saccoId, driverId: driver.id, status: { in: [...ACTIVE_TRIP_STATUSES] } }
        });
        if (activeTrips > 0) {
          throw new HttpError(409, "This driver is assigned to scheduled or active trips. Reassign or complete those trips first.", "STAFF_DRIVER_BUSY", { activeTrips });
        }
      }
    }

    await prisma.$transaction(async (tx) => {
      if (driverId) {
        await tx.vehicleDriver.deleteMany({ where: { driverId, vehicle: { saccoId } } });
      }
      await tx.membership.update({ where: { id: membership.id }, data: { status } });
      if (status !== "ACTIVE") {
        await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
      }
      await recordAudit({
        actorId: req.auth!.userId,
        action: "STAFF_STATUS_CHANGED",
        entity: "Membership",
        entityId: membership.id,
        metadata: { saccoId, status, sessionsRevoked: status !== "ACTIVE" }
      }, tx);
    });

    res.json({ data: { userId, status } });
  } catch (error) {
    next(error);
  }
});
