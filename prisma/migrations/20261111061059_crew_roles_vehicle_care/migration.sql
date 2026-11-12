-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "UserRole" ADD VALUE 'TURNBOY';
ALTER TYPE "UserRole" ADD VALUE 'INSPECTOR';
ALTER TYPE "UserRole" ADD VALUE 'RELIEF_DRIVER';

-- AlterTable
ALTER TABLE "Vehicle" ADD COLUMN     "lastServiceAt" TIMESTAMP(3),
ADD COLUMN     "odometerKm" INTEGER,
ADD COLUMN     "serviceDueAt" TIMESTAMP(3),
ADD COLUMN     "serviceDueKm" INTEGER;

-- CreateTable
CREATE TABLE "VehicleCheck" (
    "id" TEXT NOT NULL,
    "saccoId" TEXT NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "tripId" TEXT,
    "reporterId" TEXT NOT NULL,
    "odometerKm" INTEGER,
    "items" JSONB NOT NULL,
    "defects" TEXT,
    "severity" "IncidentSeverity",
    "incidentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VehicleCheck_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VehicleServiceRecord" (
    "id" TEXT NOT NULL,
    "saccoId" TEXT NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "costMinor" INTEGER,
    "currency" TEXT NOT NULL DEFAULT 'KES',
    "odometerKm" INTEGER,
    "servicedAt" TIMESTAMP(3) NOT NULL,
    "recordedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VehicleServiceRecord_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VehicleCheck_incidentId_key" ON "VehicleCheck"("incidentId");

-- CreateIndex
CREATE INDEX "VehicleCheck_saccoId_createdAt_idx" ON "VehicleCheck"("saccoId", "createdAt");

-- CreateIndex
CREATE INDEX "VehicleCheck_vehicleId_createdAt_idx" ON "VehicleCheck"("vehicleId", "createdAt");

-- CreateIndex
CREATE INDEX "VehicleServiceRecord_saccoId_servicedAt_idx" ON "VehicleServiceRecord"("saccoId", "servicedAt");

-- CreateIndex
CREATE INDEX "VehicleServiceRecord_vehicleId_servicedAt_idx" ON "VehicleServiceRecord"("vehicleId", "servicedAt");

-- AddForeignKey
ALTER TABLE "VehicleCheck" ADD CONSTRAINT "VehicleCheck_saccoId_fkey" FOREIGN KEY ("saccoId") REFERENCES "Sacco"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleCheck" ADD CONSTRAINT "VehicleCheck_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleCheck" ADD CONSTRAINT "VehicleCheck_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "Trip"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleCheck" ADD CONSTRAINT "VehicleCheck_reporterId_fkey" FOREIGN KEY ("reporterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleCheck" ADD CONSTRAINT "VehicleCheck_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "IncidentReport"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleServiceRecord" ADD CONSTRAINT "VehicleServiceRecord_saccoId_fkey" FOREIGN KEY ("saccoId") REFERENCES "Sacco"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleServiceRecord" ADD CONSTRAINT "VehicleServiceRecord_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleServiceRecord" ADD CONSTRAINT "VehicleServiceRecord_recordedById_fkey" FOREIGN KEY ("recordedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
