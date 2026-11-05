import { Router } from "express";
import { prisma } from "../../db/prisma.js";
import { HttpError } from "../../http/errors.js";
import { routeParam } from "../../http/validation.js";
import { authenticate, requireRoles, type AuthenticatedRequest } from "../auth/middleware.js";
import { bookingDetailInclude, toBookingDetail } from "./view.js";

export const bookingAccountRouter: Router = Router({ mergeParams: true });

bookingAccountRouter.get("/mine", authenticate, requireRoles("PASSENGER"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const saccoId = routeParam(req, "saccoId");
    if (!saccoId || !req.auth) throw new HttpError(400, "SACCO ID and authentication are required", "SACCO_ID_REQUIRED");
    res.setHeader("Cache-Control", "no-store");
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const statuses = status ? status.split(",").filter((value) => ["HELD", "CONFIRMED", "CANCELLED", "EXPIRED"].includes(value)) : ["HELD", "CONFIRMED"];
    const bookings = await prisma.booking.findMany({
      where: { passengerId: req.auth.userId, status: { in: statuses as any }, trip: { saccoId } },
      include: bookingDetailInclude,
      orderBy: { createdAt: "desc" },
      take: 30
    });
    res.json({ data: bookings.map(toBookingDetail) });
  } catch (error) {
    next(error);
  }
});
