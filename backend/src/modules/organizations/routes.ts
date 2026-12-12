import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam, validate } from "../../http/validation.js";
import { recordAudit } from "../audit/audit.js";
import { authenticate, requireRoles, requireSaccoMembership, type AuthenticatedRequest } from "../auth/middleware.js";
import { requireSaccoFeature } from "../auth/entitlements.js";
import { requireStepUp } from "../auth/mfa/stepUp.js";
import { blindIndexPhone } from "../../security/fieldCrypto.js";
import { createStaffInvite, inviteSummary, normalizeStaffPhone } from "./staffInvites.js";
import { createHash } from "node:crypto";

export const organizationsRouter: Router = Router();
// The newest request-state audit event determines whether a signup is pending.
const adminSignupActions = ["ADMIN_SIGNUP_REQUESTED", "ADMIN_SIGNUP_APPROVED", "ADMIN_SIGNUP_REJECTED"];
const adminSignupReviewMarkerTtlMs = 24 * 60 * 60 * 1000;
const adminSignupDetailsSchema = z.object({
  saccoName: z.string().trim().min(2).max(120),
  registration: z.string().trim().min(2).max(40).transform((value) => value.toUpperCase())
});

const createSaccoSchema = z.object({
  name: z.string().trim().min(2).max(120),
  registration: z.string().trim().min(2).max(40).transform((value) => value.toUpperCase()),
  plan: z.enum(["BASIC", "PREMIUM"]).default("BASIC"),
  admin: z.object({
    phone: z.string().trim().min(9).max(20),
    displayName: z.string().trim().min(2).max(80)
  })
});

organizationsRouter.get("/admin-signup-requests", authenticate, requireRoles("CREATOR"), async (_req: AuthenticatedRequest, res, next) => {
  try {
    const events = await prisma.auditEvent.findMany({
      where: { entity: "User", action: { in: adminSignupActions }, entityId: { not: null } },
      orderBy: { createdAt: "desc" },
      take: 2000,
      select: { action: true, entityId: true, metadata: true, createdAt: true }
    });
    const latestByUser = new Map<string, (typeof events)[number]>();
    for (const event of events) {
      if (event.entityId && !latestByUser.has(event.entityId)) latestByUser.set(event.entityId, event);
    }

    const pendingEvents = Array.from(latestByUser.values()).filter((event) => event.action === "ADMIN_SIGNUP_REQUESTED");
    const users = await prisma.user.findMany({
      where: {
        id: { in: pendingEvents.map((event) => event.entityId!).filter(Boolean) },
        role: "SACCO_ADMIN"
      },
      select: {
        id: true,
        phone: true,
        displayName: true,
        createdAt: true,
        memberships: { select: { status: true } }
      }
    });
    const usersById = new Map(users.map((user) => [user.id, user]));
    const requests = pendingEvents.flatMap((event) => {
      const user = event.entityId ? usersById.get(event.entityId) : undefined;
      if (!user || user.memberships.some((membership) => membership.status === "ACTIVE")) return [];
      const details = adminSignupDetailsSchema.parse(event.metadata);
      return [{
        id: user.id,
        displayName: user.displayName,
        phone: user.phone,
        saccoName: details.saccoName,
        registration: details.registration,
        submittedAt: event.createdAt.toISOString()
      }];
    });

    res.setHeader("Cache-Control", "no-store");
    res.json({ data: { requests } });
  } catch (error) {
    next(error);
  }
});

organizationsRouter.post("/:userId/admin-signup-approval", authenticate, requireRoles("CREATOR"), requireStepUp("platform.provision"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const userId = routeParam(req, "userId");
    if (!userId) throw new HttpError(400, "User ID is required.", "ADMIN_SIGNUP_INVALID");

    const sacco = await prisma.$transaction(async (tx) => {
      const latest = await tx.auditEvent.findFirst({
        where: { entity: "User", entityId: userId, action: { in: adminSignupActions } },
        orderBy: { createdAt: "desc" },
        select: { id: true, action: true, metadata: true }
      });
      if (!latest || latest.action !== "ADMIN_SIGNUP_REQUESTED") {
        throw new HttpError(409, "This sign-up request is no longer pending.", "ADMIN_SIGNUP_NOT_PENDING");
      }
      const details = adminSignupDetailsSchema.parse(latest.metadata);
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, role: true, phoneHash: true, memberships: { where: { status: "ACTIVE" }, select: { id: true } } }
      });
      if (!user || user.role !== "SACCO_ADMIN" || user.memberships.length) {
        throw new HttpError(409, "This administrator account is no longer awaiting approval.", "ADMIN_SIGNUP_NOT_PENDING");
      }
      if (!user.phoneHash) throw new HttpError(409, "This administrator account has no usable phone index.", "ADMIN_SIGNUP_PHONE_INVALID");
      await tx.rateLimitBucket.deleteMany({
        where: { scope: "admin-signup-pending", keyHash: user.phoneHash }
      });

      try {
        await tx.rateLimitBucket.create({
          data: {
            scope: "admin-signup-reviewed",
            keyHash: createHash("sha256").update(latest.id).digest("hex"),
            hits: 1,
            resetAt: new Date(Date.now() + adminSignupReviewMarkerTtlMs),
            updatedAt: new Date()
          }
        });
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
          throw new HttpError(409, "This sign-up request has already been processed.", "ADMIN_SIGNUP_NOT_PENDING");
        }
        throw error;
      }

      const existingSacco = await tx.sacco.findUnique({ where: { registration: details.registration }, select: { id: true } });
      if (existingSacco) throw new HttpError(409, "A SACCO with that registration already exists.", "SACCO_EXISTS");

      const createdSacco = await tx.sacco.create({
        data: { name: details.saccoName, registration: details.registration, plan: "BASIC" }
      });
      await tx.membership.create({
        data: { userId: user.id, saccoId: createdSacco.id, status: "ACTIVE" }
      });
      await recordAudit({
        actorId: req.auth!.userId,
        action: "ADMIN_SIGNUP_APPROVED",
        entity: "User",
        entityId: user.id,
        metadata: { saccoId: createdSacco.id, registration: createdSacco.registration }
      }, tx);
      return createdSacco;
    });

    res.status(201).json({ data: { sacco: { id: sacco.id, name: sacco.name, registration: sacco.registration, plan: sacco.plan } } });
  } catch (error) {
    next(error);
  }
});

organizationsRouter.post("/:userId/admin-signup-rejection", authenticate, requireRoles("CREATOR"), requireStepUp("platform.provision"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const userId = routeParam(req, "userId");
    if (!userId) throw new HttpError(400, "User ID is required.", "ADMIN_SIGNUP_INVALID");

    await prisma.$transaction(async (tx) => {
      const latest = await tx.auditEvent.findFirst({
        where: { entity: "User", entityId: userId, action: { in: adminSignupActions } },
        orderBy: { createdAt: "desc" },
        select: { id: true, action: true }
      });
      if (!latest || latest.action !== "ADMIN_SIGNUP_REQUESTED") {
        throw new HttpError(409, "This sign-up request is no longer pending.", "ADMIN_SIGNUP_NOT_PENDING");
      }
      const user = await tx.user.findUnique({ where: { id: userId }, select: { role: true, phoneHash: true } });
      if (!user || user.role !== "SACCO_ADMIN") {
        throw new HttpError(404, "Administrator account not found.", "ADMIN_SIGNUP_NOT_FOUND");
      }
      if (!user.phoneHash) throw new HttpError(404, "Administrator account has no usable phone index.", "ADMIN_SIGNUP_PHONE_INVALID");
      await tx.rateLimitBucket.deleteMany({
        where: { scope: "admin-signup-pending", keyHash: user.phoneHash }
      });
      try {
        await tx.rateLimitBucket.create({
          data: {
            scope: "admin-signup-reviewed",
            keyHash: createHash("sha256").update(latest.id).digest("hex"),
            hits: 1,
            resetAt: new Date(Date.now() + adminSignupReviewMarkerTtlMs),
            updatedAt: new Date()
          }
        });
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
          throw new HttpError(409, "This sign-up request has already been processed.", "ADMIN_SIGNUP_NOT_PENDING");
        }
        throw error;
      }
      await recordAudit({
        actorId: req.auth!.userId,
        action: "ADMIN_SIGNUP_REJECTED",
        entity: "User",
        entityId: userId
      }, tx);
    });

    res.json({ data: { status: "REJECTED" } });
  } catch (error) {
    next(error);
  }
});

organizationsRouter.post("/", authenticate, requireRoles("CREATOR"), requireStepUp("platform.provision"), validate(createSaccoSchema, "body"), async (req: AuthenticatedRequest, res, next) => {
  let createdSaccoId: string | undefined;
  try {
    const input = createSaccoSchema.parse(req.body);
    const phone = normalizeStaffPhone(input.admin.phone);

    const duplicate = await prisma.sacco.findUnique({ where: { registration: input.registration }, select: { id: true } });
    if (duplicate) throw new HttpError(409, "A SACCO with that registration already exists.", "SACCO_EXISTS");

    const existingUser = await prisma.user.findFirst({ where: { phoneHash: blindIndexPhone(phone) }, select: { role: true } });
    if (existingUser && existingUser.role !== "SACCO_ADMIN") {
      throw new HttpError(
        409,
        `This phone belongs to a ${existingUser.role.replace("_", " ").toLowerCase()} account. Use a number that will belong to the first SACCO administrator.`,
        "STAFF_ROLE_CONFLICT"
      );
    }

    const sacco = await prisma.sacco.create({
      data: { name: input.name, registration: input.registration, plan: input.plan }
    });
    createdSaccoId = sacco.id;

    await recordAudit({
      actorId: req.auth!.userId,
      action: "SACCO_CREATED",
      entity: "Sacco",
      entityId: sacco.id,
      metadata: { plan: sacco.plan }
    });

    const created = await createStaffInvite({
      saccoId: sacco.id,
      role: "SACCO_ADMIN",
      phone,
      displayName: input.admin.displayName,
      actorId: req.auth!.userId
    });

    res.status(201).json({
      data: {
        sacco: {
          id: sacco.id,
          name: sacco.name,
          registration: sacco.registration,
          active: sacco.active,
          plan: sacco.plan,
          createdAt: sacco.createdAt.toISOString()
        },
        invite: { ...inviteSummary(created.invite, null), token: created.token, smsQueued: created.smsQueued }
      }
    });
  } catch (error) {
    if (createdSaccoId) {
      await prisma.sacco.delete({ where: { id: createdSaccoId } }).catch(() => undefined);
    }
    next(error);
  }
});

// Platform-owner console: CREATOR only. Aggregates one authoritative row per SACCO from
// existing tables (no new fields). Revenue stays a per-tenant aggregate because Payment has
// no saccoId (it links via booking -> trip); every other KPI is a single grouped query.
organizationsRouter.get("/", authenticate, requireRoles("CREATOR"), async (_req: AuthenticatedRequest, res, next) => {
  try {
    const saccos = await prisma.sacco.findMany({
      select: { id: true, name: true, registration: true, active: true, plan: true, createdAt: true },
      orderBy: { name: "asc" }
    });

    const [vehicleGroups, routeGroups, tripGroups, liveTripGroups, ratingGroups] = await Promise.all([
      prisma.vehicle.groupBy({ by: ["saccoId"], where: { active: true }, _count: { _all: true } }),
      prisma.route.groupBy({ by: ["saccoId"], where: { active: true }, _count: { _all: true } }),
      prisma.trip.groupBy({ by: ["saccoId"], _count: { _all: true } }),
      prisma.trip.groupBy({ by: ["saccoId"], where: { status: { in: ["BOARDING", "IN_TRANSIT"] } }, _count: { _all: true } }),
      prisma.driverRating.groupBy({ by: ["saccoId"], _avg: { stars: true }, _count: { _all: true } })
    ]);

    const countBy = (rows: Array<{ saccoId: string; _count: { _all: number } }>) => {
      const map = new Map<string, number>();
      for (const row of rows) map.set(row.saccoId, row._count._all);
      return map;
    };
    const vehiclesMap = countBy(vehicleGroups);
    const routesMap = countBy(routeGroups);
    const tripsMap = countBy(tripGroups);
    const liveTripsMap = countBy(liveTripGroups);
    const qualityMap = new Map<string, { averageStars: number; ratingCount: number }>();
    for (const row of ratingGroups) qualityMap.set(row.saccoId, { averageStars: row._avg.stars ?? 0, ratingCount: row._count._all });

    const revenueRows = await Promise.all(
      saccos.map(async (sacco) => {
        const aggregate = await prisma.payment.aggregate({
          where: { status: "VERIFIED", booking: { trip: { saccoId: sacco.id } } },
          _sum: { amountMinor: true },
          _count: { id: true }
        });
        return { saccoId: sacco.id, verifiedMinor: aggregate._sum.amountMinor ?? 0, verifiedTransactions: aggregate._count.id };
      })
    );
    const revenueMap = new Map(revenueRows.map((row) => [row.saccoId, row]));

    const items = saccos.map((sacco) => {
      const quality = qualityMap.get(sacco.id);
      const revenue = revenueMap.get(sacco.id);
      return {
        id: sacco.id,
        name: sacco.name,
        registration: sacco.registration,
        active: sacco.active,
        plan: sacco.plan,
        createdAt: sacco.createdAt.toISOString(),
        counts: {
          activeVehicles: vehiclesMap.get(sacco.id) ?? 0,
          activeRoutes: routesMap.get(sacco.id) ?? 0,
          totalTrips: tripsMap.get(sacco.id) ?? 0,
          liveTrips: liveTripsMap.get(sacco.id) ?? 0
        },
        quality: { averageStars: quality?.averageStars ?? null, ratingCount: quality?.ratingCount ?? 0 },
        revenue: { verifiedMinor: revenue?.verifiedMinor ?? 0, verifiedTransactions: revenue?.verifiedTransactions ?? 0, currency: "KES" }
      };
    });

    const totals = items.reduce(
      (acc, item) => ({
        saccos: acc.saccos + 1,
        activeSaccos: acc.activeSaccos + (item.active ? 1 : 0),
        activeVehicles: acc.activeVehicles + item.counts.activeVehicles,
        activeRoutes: acc.activeRoutes + item.counts.activeRoutes,
        liveTrips: acc.liveTrips + item.counts.liveTrips,
        verifiedRevenueMinor: acc.verifiedRevenueMinor + item.revenue.verifiedMinor
      }),
      { saccos: 0, activeSaccos: 0, activeVehicles: 0, activeRoutes: 0, liveTrips: 0, verifiedRevenueMinor: 0 }
    );

    res.setHeader("Cache-Control", "no-store");
    res.json({ data: { generatedAt: new Date().toISOString(), currency: "KES", totals, saccos: items } });
  } catch (error) {
    next(error);
  }
});

organizationsRouter.get("/:saccoId/summary", authenticate, requireSaccoMembership, async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) {
      res.status(400).json({ error: { code: "SACCO_ID_REQUIRED", message: "SACCO ID is required" } });
      return;
    }

    const [sacco, vehiclesCount, routesCount, tripsCount, payments] = await Promise.all([
      prisma.sacco.findUnique({
        where: { id: saccoId },
        select: { id: true, name: true, registration: true, active: true, plan: true, createdAt: true }
      }),
      prisma.vehicle.count({ where: { saccoId, active: true } }),
      prisma.route.count({ where: { saccoId, active: true } }),
      prisma.trip.count({ where: { saccoId } }),
      prisma.payment.aggregate({
        where: {
          status: "VERIFIED",
          booking: { trip: { saccoId } }
        },
        _sum: { amountMinor: true },
        _count: { id: true }
      })
    ]);

    if (!sacco) {
      res.status(404).json({ error: { code: "SACCO_NOT_FOUND", message: "SACCO not found" } });
      return;
    }

    res.json({
      data: {
        sacco,
        counts: {
          activeVehicles: vehiclesCount,
          activeRoutes: routesCount,
          totalTrips: tripsCount,
          verifiedTransactions: payments._count.id
        },
        revenue: {
          totalVerifiedMinor: payments._sum.amountMinor ?? 0,
          currency: "KES"
        }
      }
    });
  } catch (error) {
    next(error);
  }
});

organizationsRouter.get("/:saccoId", authenticate, requireSaccoMembership, async (req, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) {
      res.status(400).json({ error: { code: "SACCO_ID_REQUIRED", message: "SACCO ID is required" } });
      return;
    }
    const sacco = await prisma.sacco.findUnique({
      where: { id: saccoId },
      select: { id: true, name: true, registration: true, active: true, plan: true, createdAt: true }
    });
    if (!sacco) {
      res.status(404).json({ error: { code: "SACCO_NOT_FOUND", message: "SACCO not found" } });
      return;
    }
    res.json({ data: sacco });
  } catch (error) {
    next(error);
  }
});

organizationsRouter.get("/:saccoId/passengers", authenticate, requireSaccoMembership, requireSaccoFeature("incidents_crm"), requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");

    const rows = await prisma.booking.findMany({
      where: { trip: { saccoId }, passenger: { role: "PASSENGER" } },
      orderBy: { createdAt: "desc" },
      take: 2000,
      select: {
        status: true,
        fareAmountMinor: true,
        currency: true,
        tripId: true,
        passenger: { select: { id: true, displayName: true, phone: true, createdAt: true } },
        trip: { select: { status: true, scheduledAt: true } },
        payments: { where: { status: "VERIFIED" }, select: { amountMinor: true } }
      }
    });

    type Bucket = { id: string; displayName: string; phone: string; registeredAt: Date; tripIds: Set<string>; completedTripIds: Set<string>; activeBookings: number; paidMinor: number; currency: string; lastTripAt: Date | null };
    const buckets = new Map<string, Bucket>();
    for (const row of rows) {
      const p = row.passenger;
      const bucket = buckets.get(p.id) ?? {
        id: p.id, displayName: p.displayName, phone: p.phone, registeredAt: p.createdAt,
        tripIds: new Set<string>(), completedTripIds: new Set<string>(), activeBookings: 0, paidMinor: 0, currency: "KES", lastTripAt: null as Date | null
      };
      bucket.tripIds.add(row.tripId);
      if (row.trip.status === "COMPLETED") bucket.completedTripIds.add(row.tripId);
      if (row.status === "HELD" || row.status === "CONFIRMED") bucket.activeBookings += 1;
      const verifiedMinor = row.payments[0]?.amountMinor ?? 0;
      bucket.paidMinor += verifiedMinor;
      if (verifiedMinor > 0 && row.currency) bucket.currency = row.currency;
      const scheduledAt = row.trip.scheduledAt;
      if (!bucket.lastTripAt || scheduledAt > bucket.lastTripAt) bucket.lastTripAt = scheduledAt;
      buckets.set(p.id, bucket);
    }

    const passengers = [...buckets.values()]
      .map((bucket) => ({
        id: bucket.id,
        displayName: bucket.displayName,
        phone: bucket.phone,
        registeredAt: bucket.registeredAt.toISOString(),
        totalTrips: bucket.tripIds.size,
        completedTrips: bucket.completedTripIds.size,
        activeBookings: bucket.activeBookings,
        totalPaidMinor: bucket.paidMinor,
        currency: bucket.currency,
        lastTripAt: bucket.lastTripAt ? bucket.lastTripAt.toISOString() : null
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));

    res.setHeader("Cache-Control", "no-store");
    res.json({ data: { generatedAt: new Date().toISOString(), total: passengers.length, passengers } });
  } catch (error) {
    next(error);
  }
});

organizationsRouter.get("/:saccoId/drivers", authenticate, requireSaccoMembership, requireSaccoFeature("incidents_crm"), requireRoles("CREATOR", "SACCO_ADMIN", "DISPATCHER"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId) throw new HttpError(400, "SACCO ID is required", "SACCO_ID_REQUIRED");

    const drivers = await prisma.driver.findMany({
      where: { user: { memberships: { some: { saccoId } } } },
      orderBy: { user: { displayName: "asc" } },
      select: {
        id: true,
        licenseNo: true,
        verifiedAt: true,
        user: { select: { id: true, displayName: true, phone: true, memberships: { where: { saccoId }, select: { status: true } } } },
        assignments: {
          select: {
            vehicle: {
              select: {
                id: true,
                fleetNumber: true,
                plateNumber: true,
                trips: { where: { saccoId, status: { in: ["SCHEDULED", "BOARDING", "IN_TRANSIT"] } }, orderBy: { scheduledAt: "desc" }, take: 5, select: { route: { select: { name: true } } } }
              }
            }
          }
        }
      }
    });

    const rows = drivers.map((driver) => {
      const assignedVehicles = driver.assignments.map((assignment) => ({
        id: assignment.vehicle.id,
        fleetNumber: assignment.vehicle.fleetNumber,
        plateNumber: assignment.vehicle.plateNumber
      }));
      const routeNames = new Set<string>();
      for (const assignment of driver.assignments) {
        for (const trip of assignment.vehicle.trips) {
          if (trip.route?.name) routeNames.add(trip.route.name);
        }
      }
      return {
        id: driver.id,
        userId: driver.user.id,
        displayName: driver.user.displayName,
        phone: driver.user.phone,
        licenseNo: driver.licenseNo,
        verifiedAt: driver.verifiedAt ? driver.verifiedAt.toISOString() : null,
        membershipStatus: (driver.user.memberships[0]?.status ?? "INVITED") as "INVITED" | "ACTIVE" | "SUSPENDED" | "REMOVED",
        assignedVehicles,
        assignedRoutes: [...routeNames]
      };
    });

    res.setHeader("Cache-Control", "no-store");
    res.json({ data: { generatedAt: new Date().toISOString(), total: rows.length, drivers: rows } });
  } catch (error) {
    next(error);
  }
});
