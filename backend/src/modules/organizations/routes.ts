import { Router } from "express";
import { prisma } from "../../db/prisma.js";
import { routeParam } from "../../http/validation.js";
import { authenticate, requireSaccoMembership } from "../auth/middleware.js";

export const organizationsRouter: Router = Router();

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
        select: { id: true, name: true, registration: true, active: true, createdAt: true }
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
      select: { id: true, name: true, registration: true, active: true, createdAt: true }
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
