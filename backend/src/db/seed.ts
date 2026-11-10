import { UserRole, PrismaClient } from "@prisma/client";
import { env } from "../config/env.js";
import { prisma } from "./prisma.js";
import { withFieldSecurity } from "../security/fieldSecurity.js";

if (!process.env.DATABASE_URL) {
  // Root .env may not be auto-loaded when the seed runs via pnpm --filter.
  try {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const envPath = path.resolve(process.cwd(), "../../.env");
    if (fs.existsSync(envPath)) {
      for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
        const match = /^([A-Za-z0-9_]+)=(.*)$/.exec(line.trim());
        const key = match?.[1];
        const value = match?.[2];
        if (key && value !== undefined && !process.env[key]) process.env[key] = value;
      }
    }
  } catch {
    // ignore - env validation will report the missing variable
  }
}

const seedClient = process.env.DATABASE_URL ? withFieldSecurity(new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } })) : prisma;
import { hashPassword } from "../modules/auth/passwords.js";
import { blindIndexPhone } from "../security/fieldCrypto.js";

const demoAccounts = [
  { phone: "+254700000001", displayName: "Matatu Platform Creator", role: UserRole.CREATOR },
  { phone: "+254700000002", displayName: "Demo SACCO Admin", role: UserRole.SACCO_ADMIN },
  { phone: "+254700000003", displayName: "Demo Driver", role: UserRole.DRIVER },
  { phone: "+254700000004", displayName: "Demo Passenger", role: UserRole.PASSENGER }
] as const;

async function seed() {
  if (env.NODE_ENV !== "development") throw new Error("Development seed data can only be created in development mode.");
  const password = process.env.DEV_SEED_PASSWORD;
  if (!password || password.length < 16) throw new Error("Set DEV_SEED_PASSWORD to a local password of at least 16 characters.");
  if (seedClient === prisma) throw new Error("DATABASE_URL could not be loaded from the root .env file.");

  const users = await Promise.all(demoAccounts.map(async ({ phone, displayName, role }) => {
    const passwordHash = await hashPassword(password);
    return seedClient.user.upsert({
      where: { phoneHash: blindIndexPhone(phone) },
      create: { phone, displayName, role, passwordHash },
      update: { displayName, role, passwordHash }
    });
  }));
  const [creator, admin, driverUser, passenger] = users;
  if (!creator || !admin || !driverUser || !passenger) throw new Error("Development accounts could not be created.");

  const sacco = await seedClient.sacco.upsert({
    where: { registration: "MATATU-LOCAL-001" },
    create: { id: "local-demo-sacco", name: "Matatu Local Demo SACCO", registration: "MATATU-LOCAL-001", plan: "PREMIUM" },
    update: { name: "Matatu Local Demo SACCO", active: true, plan: "PREMIUM" }
  });

  // Second tenant on the free tier so the Creator portfolio demonstrates plan variety and that
  // oversight covers every business regardless of subscription. No staff memberships attached.
  await seedClient.sacco.upsert({
    where: { registration: "MATATU-LOCAL-002" },
    create: { id: "local-demo-sacco-basic", name: "Rift Valley Matatu SACCO", registration: "MATATU-LOCAL-002", plan: "BASIC" },
    update: { name: "Rift Valley Matatu SACCO", active: true, plan: "BASIC" }
  });

  await seedClient.membership.upsert({
    where: { userId_saccoId: { userId: admin.id, saccoId: sacco.id } },
    create: { userId: admin.id, saccoId: sacco.id, status: "ACTIVE" },
    update: { status: "ACTIVE" }
  });
  await seedClient.membership.upsert({
    where: { userId_saccoId: { userId: driverUser.id, saccoId: sacco.id } },
    create: { userId: driverUser.id, saccoId: sacco.id, status: "ACTIVE" },
    update: { status: "ACTIVE" }
  });

  const driver = await seedClient.driver.upsert({
    where: { userId: driverUser.id },
    create: { userId: driverUser.id, licenseNo: "LOCAL-DEMO-LICENSE-001", verifiedAt: new Date() },
    update: { licenseNo: "LOCAL-DEMO-LICENSE-001", verifiedAt: new Date() }
  });
  const vehicle = await seedClient.vehicle.upsert({
    where: { saccoId_fleetNumber: { saccoId: sacco.id, fleetNumber: "DEMO-01" } },
    create: { saccoId: sacco.id, fleetNumber: "DEMO-01", plateNumber: "KDA 001A", capacity: 14, vehicleClass: "FOURTEEN_SEATER", modelName: "Toyota HiAce" },
    update: { plateNumber: "KDA 001A", capacity: 14, vehicleClass: "FOURTEEN_SEATER", modelName: "Toyota HiAce", active: true }
  });

  const minibus = await seedClient.vehicle.upsert({
    where: { saccoId_fleetNumber: { saccoId: sacco.id, fleetNumber: "DEMO-02" } },
    create: { saccoId: sacco.id, fleetNumber: "DEMO-02", plateNumber: "KBZ 777B", capacity: 33, vehicleClass: "MINIBUS", modelName: "Isuzu FRR 33-Seater" },
    update: { plateNumber: "KBZ 777B", capacity: 33, vehicleClass: "MINIBUS", modelName: "Isuzu FRR 33-Seater", active: true }
  });

  const coachBus = await seedClient.vehicle.upsert({
    where: { saccoId_fleetNumber: { saccoId: sacco.id, fleetNumber: "DEMO-03" } },
    create: { saccoId: sacco.id, fleetNumber: "DEMO-03", plateNumber: "KDD 999C", capacity: 62, vehicleClass: "BUS", modelName: "Scania F310 Coach" },
    update: { plateNumber: "KDD 999C", capacity: 62, vehicleClass: "BUS", modelName: "Scania F310 Coach", active: true }
  });

  await seedClient.vehicleDriver.upsert({
    where: { vehicleId_driverId: { vehicleId: vehicle.id, driverId: driver.id } },
    create: { vehicleId: vehicle.id, driverId: driver.id },
    update: {}
  });

  await seedClient.vehicleDriver.upsert({
    where: { vehicleId_driverId: { vehicleId: minibus.id, driverId: driver.id } },
    create: { vehicleId: minibus.id, driverId: driver.id },
    update: {}
  });

  await seedClient.vehicleDriver.upsert({
    where: { vehicleId_driverId: { vehicleId: coachBus.id, driverId: driver.id } },
    create: { vehicleId: coachBus.id, driverId: driver.id },
    update: {}
  });

  const route = await seedClient.route.upsert({
    where: { id: "local-demo-route" },
    create: {
      id: "local-demo-route",
      saccoId: sacco.id,
      name: "Nairobi to Thika",
      origin: "Nairobi",
      destination: "Thika"
    },
    update: { name: "Nairobi to Thika", origin: "Nairobi", destination: "Thika", active: true }
  });
  const fromStage = await seedClient.stage.upsert({
    where: { routeId_sequence: { routeId: route.id, sequence: 1 } },
    create: { routeId: route.id, name: "Nairobi CBD", sequence: 1, latitude: -1.2921, longitude: 36.8219 },
    update: { name: "Nairobi CBD", latitude: -1.2921, longitude: 36.8219 }
  });
  const toStage = await seedClient.stage.upsert({
    where: { routeId_sequence: { routeId: route.id, sequence: 2 } },
    create: { routeId: route.id, name: "Thika Town", sequence: 2, latitude: -1.0333, longitude: 37.0693 },
    update: { name: "Thika Town", latitude: -1.0333, longitude: 37.0693 }
  });
  const fare = await seedClient.fareRule.findFirst({
    where: { routeId: route.id, fromStageId: fromStage.id, toStageId: toStage.id, active: true }
  });
  if (!fare) {
    await seedClient.fareRule.create({
      data: {
        routeId: route.id,
        fromStageId: fromStage.id,
        toStageId: toStage.id,
        amountMinor: 15000,
        currency: "KES",
        daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
        startMinute: 0,
        endMinute: 1439,
        effectiveFrom: new Date("2020-01-01T00:00:00.000Z")
      }
    });
  }

  const existingTrip = await seedClient.trip.findFirst({
    where: { saccoId: sacco.id, routeId: route.id, vehicleId: vehicle.id, driverId: driver.id, status: "SCHEDULED" }
  });
  if (!existingTrip) {
    await seedClient.trip.create({
      data: {
        saccoId: sacco.id,
        routeId: route.id,
        vehicleId: vehicle.id,
        driverId: driver.id,
        scheduledAt: new Date(Date.now() + 60 * 60 * 1000)
      }
    });
  }

  // A completed service with a confirmed passenger booking so the ratings
  // subsystem has real data to read; the rating itself is upserted on booking.
  const completedTrip = await seedClient.trip.upsert({
    where: { id: "local-demo-completed-trip" },
    create: {
      id: "local-demo-completed-trip",
      saccoId: sacco.id,
      routeId: route.id,
      vehicleId: vehicle.id,
      driverId: driver.id,
      status: "COMPLETED",
      scheduledAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
      startedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000 + 5 * 60 * 1000),
      completedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000 + 75 * 60 * 1000)
    },
    update: { status: "COMPLETED" }
  });

  const ratedBooking = await seedClient.booking.upsert({
    where: { reference: "MATATU-LOCAL-RATED-001" },
    create: {
      reference: "MATATU-LOCAL-RATED-001",
      passengerId: passenger.id,
      tripId: completedTrip.id,
      seats: 1,
      idempotencyKey: "local-demo-rated-booking",
      fromStageId: fromStage.id,
      toStageId: toStage.id,
      fareAmountMinor: 15000,
      currency: "KES",
      status: "CONFIRMED",
      confirmedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)
    },
    update: { status: "CONFIRMED", tripId: completedTrip.id, passengerId: passenger.id }
  });

  await seedClient.driverRating.upsert({
    where: { bookingId: ratedBooking.id },
    create: {
      saccoId: sacco.id,
      driverId: driver.id,
      tripId: completedTrip.id,
      bookingId: ratedBooking.id,
      passengerId: passenger.id,
      stars: 5,
      comment: "Safe, courteous and on time. Karibu!"
    },
    update: { stars: 5, comment: "Safe, courteous and on time. Karibu!" }
  });

  // A second completed service with an unrated confirmed booking so the
  // passenger app exposes the live rating form and the submit path is testable.
  const unratedTrip = await seedClient.trip.upsert({
    where: { id: "local-demo-completed-trip-2" },
    create: {
      id: "local-demo-completed-trip-2",
      saccoId: sacco.id,
      routeId: route.id,
      vehicleId: vehicle.id,
      driverId: driver.id,
      status: "COMPLETED",
      scheduledAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      startedAt: new Date(Date.now() - 24 * 60 * 60 * 1000 + 5 * 60 * 1000),
      completedAt: new Date(Date.now() - 24 * 60 * 60 * 1000 + 70 * 60 * 1000)
    },
    update: { status: "COMPLETED" }
  });

  await seedClient.booking.upsert({
    where: { reference: "MATATU-LOCAL-UNRATED-001" },
    create: {
      reference: "MATATU-LOCAL-UNRATED-001",
      passengerId: passenger.id,
      tripId: unratedTrip.id,
      seats: 1,
      idempotencyKey: "local-demo-unrated-booking",
      fromStageId: fromStage.id,
      toStageId: toStage.id,
      fareAmountMinor: 15000,
      currency: "KES",
      status: "CONFIRMED",
      confirmedAt: new Date(Date.now() - 24 * 60 * 60 * 1000)
    },
    update: { status: "CONFIRMED", tripId: unratedTrip.id, passengerId: passenger.id }
  });

  console.log(`Seeded demo SACCO ${sacco.id} and ${demoAccounts.length} local accounts.`);
  for (const account of demoAccounts) console.log(`${account.role}: ${account.phone}`);
  console.log("All demo accounts use DEV_SEED_PASSWORD.");
  console.log(`Passenger network ID: ${sacco.id}`);
}

seed()
  .catch((error: unknown) => {
    console.error("Development seed failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await seedClient.$disconnect();
  });
