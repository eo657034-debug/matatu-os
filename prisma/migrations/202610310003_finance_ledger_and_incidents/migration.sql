-- Create incident severity & status enums
CREATE TYPE "IncidentSeverity" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL');
CREATE TYPE "IncidentStatus" AS ENUM ('REPORTED', 'INVESTIGATING', 'RESOLVED', 'DISMISSED');
CREATE TYPE "LedgerAccountType" AS ENUM ('SACCO_REVENUE_SHARE', 'VEHICLE_OWNER_PAYOUT', 'DRIVER_DAILY_ALLOWANCE', 'PLATFORM_FEE');

-- Create VehicleOwner table
CREATE TABLE "VehicleOwner" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL UNIQUE REFERENCES "User"("id") ON DELETE CASCADE,
    "nationalId" TEXT NOT NULL UNIQUE,
    "bankAccount" TEXT,
    "mpesaNumber" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Add ownerId to Vehicle
ALTER TABLE "Vehicle" ADD COLUMN "ownerId" TEXT REFERENCES "VehicleOwner"("id") ON DELETE SET NULL;

-- Create RevenueSplitRule table
CREATE TABLE "RevenueSplitRule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "saccoId" TEXT NOT NULL REFERENCES "Sacco"("id"),
    "saccoFeePercent" DOUBLE PRECISION NOT NULL DEFAULT 10.0,
    "platformFeePercent" DOUBLE PRECISION NOT NULL DEFAULT 2.5,
    "ownerSharePercent" DOUBLE PRECISION NOT NULL DEFAULT 87.5,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "RevenueSplitRule_saccoId_active_key" ON "RevenueSplitRule"("saccoId", "active");

-- Create FinancialLedgerEntry table
CREATE TABLE "FinancialLedgerEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "saccoId" TEXT NOT NULL REFERENCES "Sacco"("id"),
    "tripId" TEXT,
    "paymentId" TEXT REFERENCES "Payment"("id") ON DELETE SET NULL,
    "accountType" "LedgerAccountType" NOT NULL,
    "beneficiaryId" TEXT,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'KES',
    "reference" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "FinancialLedgerEntry_saccoId_accountType_createdAt_idx" ON "FinancialLedgerEntry"("saccoId", "accountType", "createdAt");

-- Create IncidentReport table
CREATE TABLE "IncidentReport" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "saccoId" TEXT NOT NULL REFERENCES "Sacco"("id"),
    "tripId" TEXT REFERENCES "Trip"("id") ON DELETE SET NULL,
    "vehicleId" TEXT REFERENCES "Vehicle"("id") ON DELETE SET NULL,
    "reporterId" TEXT REFERENCES "User"("id") ON DELETE SET NULL,
    "category" TEXT NOT NULL,
    "severity" "IncidentSeverity" NOT NULL DEFAULT 'MEDIUM',
    "status" "IncidentStatus" NOT NULL DEFAULT 'REPORTED',
    "description" TEXT NOT NULL,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "resolvedAt" TIMESTAMP(3),
    "resolution" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "IncidentReport_saccoId_status_severity_idx" ON "IncidentReport"("saccoId", "status", "severity");
