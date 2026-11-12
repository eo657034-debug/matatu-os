-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('PENDING', 'ACTIVE', 'EXPIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "SubscriptionSource" AS ENUM ('MPESA', 'MANUAL');

-- CreateTable
CREATE TABLE "Subscription" (
    "id" TEXT NOT NULL,
    "saccoId" TEXT NOT NULL,
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'PENDING',
    "source" "SubscriptionSource" NOT NULL,
    "plan" "SaccoPlan" NOT NULL DEFAULT 'PREMIUM',
    "vehiclePeak" INTEGER NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'KES',
    "termDays" INTEGER NOT NULL DEFAULT 30,
    "phone" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "checkoutRequestId" TEXT,
    "merchantRequestId" TEXT,
    "providerRef" TEXT,
    "failureReason" TEXT,
    "startsAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "createdById" TEXT,
    "grantedById" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Subscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FleetSnapshot" (
    "id" TEXT NOT NULL,
    "saccoId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "activeVehicles" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FleetSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Subscription_idempotencyKey_key" ON "Subscription"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "Subscription_checkoutRequestId_key" ON "Subscription"("checkoutRequestId");

-- CreateIndex
CREATE UNIQUE INDEX "Subscription_providerRef_key" ON "Subscription"("providerRef");

-- CreateIndex
CREATE INDEX "Subscription_saccoId_status_idx" ON "Subscription"("saccoId", "status");

-- CreateIndex
CREATE INDEX "Subscription_status_expiresAt_idx" ON "Subscription"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "Subscription_saccoId_createdAt_idx" ON "Subscription"("saccoId", "createdAt");

-- CreateIndex
CREATE INDEX "FleetSnapshot_saccoId_day_idx" ON "FleetSnapshot"("saccoId", "day");

-- CreateIndex
CREATE UNIQUE INDEX "FleetSnapshot_saccoId_day_key" ON "FleetSnapshot"("saccoId", "day");

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_saccoId_fkey" FOREIGN KEY ("saccoId") REFERENCES "Sacco"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FleetSnapshot" ADD CONSTRAINT "FleetSnapshot_saccoId_fkey" FOREIGN KEY ("saccoId") REFERENCES "Sacco"("id") ON DELETE CASCADE ON UPDATE CASCADE;
