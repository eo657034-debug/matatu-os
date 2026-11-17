-- CreateEnum
CREATE TYPE "VehicleSubscriptionStatus" AS ENUM ('PENDING_ACTIVATION', 'ACTIVE', 'GRACE', 'OVERDUE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "VehicleBillingAssignmentStatus" AS ENUM ('PENDING', 'ACTIVE', 'DECLINED', 'REVOKED');

-- CreateEnum
CREATE TYPE "VehicleBillingInvoiceKind" AS ENUM ('ACTIVATION', 'RENEWAL');

-- CreateEnum
CREATE TYPE "VehicleBillingInvoiceStatus" AS ENUM ('OPEN', 'PAID', 'OVERDUE', 'VOID', 'REFUNDED');

-- CreateEnum
CREATE TYPE "VehicleBillingPaymentStatus" AS ENUM ('PENDING', 'SUCCESS', 'FAILED', 'REVERSED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "VehicleBillingPayerMode" AS ENUM ('DRIVER_FUNDED', 'SACCO_CONSOLIDATED', 'BOTH');

-- AlterTable
ALTER TABLE "PaymentEvent" ADD COLUMN     "subscriptionPaymentId" TEXT;

-- CreateTable
CREATE TABLE "VehicleSubscription" (
    "id" TEXT NOT NULL,
    "saccoId" TEXT NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "status" "VehicleSubscriptionStatus" NOT NULL DEFAULT 'PENDING_ACTIVATION',
    "billingDriverId" TEXT,
    "amountMinor" INTEGER NOT NULL DEFAULT 200000,
    "currency" TEXT NOT NULL DEFAULT 'KES',
    "billingAnchorAt" TIMESTAMP(3),
    "currentPeriodStart" TIMESTAMP(3),
    "currentPeriodEnd" TIMESTAMP(3),
    "nextRenewalAt" TIMESTAMP(3),
    "graceEndsAt" TIMESTAMP(3),
    "activatedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VehicleSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VehicleBillingAssignment" (
    "id" TEXT NOT NULL,
    "saccoId" TEXT NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "status" "VehicleBillingAssignmentStatus" NOT NULL DEFAULT 'PENDING',
    "activeKey" TEXT,
    "pendingKey" TEXT,
    "proposedById" TEXT,
    "note" TEXT,
    "proposedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acceptedAt" TIMESTAMP(3),
    "declinedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "vehicleSubscriptionId" TEXT,

    CONSTRAINT "VehicleBillingAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VehicleSubscriptionInvoice" (
    "id" TEXT NOT NULL,
    "invoiceNumber" TEXT NOT NULL,
    "saccoId" TEXT NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "billingDriverId" TEXT,
    "kind" "VehicleBillingInvoiceKind" NOT NULL,
    "status" "VehicleBillingInvoiceStatus" NOT NULL DEFAULT 'OPEN',
    "periodKey" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "graceEndsAt" TIMESTAMP(3) NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'KES',
    "description" TEXT NOT NULL,
    "paidAt" TIMESTAMP(3),
    "voidedAt" TIMESTAMP(3),
    "refundedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VehicleSubscriptionInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VehicleSubscriptionPayment" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "saccoId" TEXT NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "payerUserId" TEXT,
    "payerRole" TEXT,
    "phone" TEXT,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'KES',
    "status" "VehicleBillingPaymentStatus" NOT NULL DEFAULT 'PENDING',
    "provider" TEXT NOT NULL DEFAULT 'MPESA',
    "checkoutRequestId" TEXT,
    "merchantRequestId" TEXT,
    "providerRef" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "resultCode" INTEGER,
    "failureReason" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "refundedAt" TIMESTAMP(3),
    "reversalRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VehicleSubscriptionPayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformBillingSettings" (
    "id" TEXT NOT NULL DEFAULT 'global',
    "priceMinor" INTEGER NOT NULL DEFAULT 200000,
    "currency" TEXT NOT NULL DEFAULT 'KES',
    "payerMode" "VehicleBillingPayerMode" NOT NULL DEFAULT 'BOTH',
    "graceDays" INTEGER NOT NULL DEFAULT 3,
    "reminderDaysBefore" INTEGER[] DEFAULT ARRAY[7, 3]::INTEGER[],
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "restrictOverdueFeatures" BOOLEAN NOT NULL DEFAULT false,
    "restrictableFeatures" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformBillingSettings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VehicleSubscription_vehicleId_key" ON "VehicleSubscription"("vehicleId");

-- CreateIndex
CREATE INDEX "VehicleSubscription_saccoId_status_idx" ON "VehicleSubscription"("saccoId", "status");

-- CreateIndex
CREATE INDEX "VehicleSubscription_status_nextRenewalAt_idx" ON "VehicleSubscription"("status", "nextRenewalAt");

-- CreateIndex
CREATE INDEX "VehicleSubscription_billingDriverId_status_idx" ON "VehicleSubscription"("billingDriverId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "VehicleBillingAssignment_activeKey_key" ON "VehicleBillingAssignment"("activeKey");

-- CreateIndex
CREATE UNIQUE INDEX "VehicleBillingAssignment_pendingKey_key" ON "VehicleBillingAssignment"("pendingKey");

-- CreateIndex
CREATE INDEX "VehicleBillingAssignment_vehicleId_status_idx" ON "VehicleBillingAssignment"("vehicleId", "status");

-- CreateIndex
CREATE INDEX "VehicleBillingAssignment_driverId_status_idx" ON "VehicleBillingAssignment"("driverId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "VehicleSubscriptionInvoice_invoiceNumber_key" ON "VehicleSubscriptionInvoice"("invoiceNumber");

-- CreateIndex
CREATE INDEX "VehicleSubscriptionInvoice_saccoId_status_dueAt_idx" ON "VehicleSubscriptionInvoice"("saccoId", "status", "dueAt");

-- CreateIndex
CREATE INDEX "VehicleSubscriptionInvoice_billingDriverId_status_idx" ON "VehicleSubscriptionInvoice"("billingDriverId", "status");

-- CreateIndex
CREATE INDEX "VehicleSubscriptionInvoice_status_dueAt_idx" ON "VehicleSubscriptionInvoice"("status", "dueAt");

-- CreateIndex
CREATE UNIQUE INDEX "VehicleSubscriptionInvoice_vehicleId_periodKey_key" ON "VehicleSubscriptionInvoice"("vehicleId", "periodKey");

-- CreateIndex
CREATE UNIQUE INDEX "VehicleSubscriptionPayment_checkoutRequestId_key" ON "VehicleSubscriptionPayment"("checkoutRequestId");

-- CreateIndex
CREATE UNIQUE INDEX "VehicleSubscriptionPayment_providerRef_key" ON "VehicleSubscriptionPayment"("providerRef");

-- CreateIndex
CREATE UNIQUE INDEX "VehicleSubscriptionPayment_idempotencyKey_key" ON "VehicleSubscriptionPayment"("idempotencyKey");

-- CreateIndex
CREATE INDEX "VehicleSubscriptionPayment_invoiceId_status_idx" ON "VehicleSubscriptionPayment"("invoiceId", "status");

-- CreateIndex
CREATE INDEX "VehicleSubscriptionPayment_saccoId_status_createdAt_idx" ON "VehicleSubscriptionPayment"("saccoId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "PaymentEvent_subscriptionPaymentId_receivedAt_idx" ON "PaymentEvent"("subscriptionPaymentId", "receivedAt");

-- AddForeignKey
ALTER TABLE "VehicleSubscription" ADD CONSTRAINT "VehicleSubscription_saccoId_fkey" FOREIGN KEY ("saccoId") REFERENCES "Sacco"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleSubscription" ADD CONSTRAINT "VehicleSubscription_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleSubscription" ADD CONSTRAINT "VehicleSubscription_billingDriverId_fkey" FOREIGN KEY ("billingDriverId") REFERENCES "Driver"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleBillingAssignment" ADD CONSTRAINT "VehicleBillingAssignment_saccoId_fkey" FOREIGN KEY ("saccoId") REFERENCES "Sacco"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleBillingAssignment" ADD CONSTRAINT "VehicleBillingAssignment_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleBillingAssignment" ADD CONSTRAINT "VehicleBillingAssignment_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "Driver"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleBillingAssignment" ADD CONSTRAINT "VehicleBillingAssignment_proposedById_fkey" FOREIGN KEY ("proposedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleBillingAssignment" ADD CONSTRAINT "VehicleBillingAssignment_vehicleSubscriptionId_fkey" FOREIGN KEY ("vehicleSubscriptionId") REFERENCES "VehicleSubscription"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleSubscriptionInvoice" ADD CONSTRAINT "VehicleSubscriptionInvoice_saccoId_fkey" FOREIGN KEY ("saccoId") REFERENCES "Sacco"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleSubscriptionInvoice" ADD CONSTRAINT "VehicleSubscriptionInvoice_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleSubscriptionInvoice" ADD CONSTRAINT "VehicleSubscriptionInvoice_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "VehicleSubscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleSubscriptionInvoice" ADD CONSTRAINT "VehicleSubscriptionInvoice_billingDriverId_fkey" FOREIGN KEY ("billingDriverId") REFERENCES "Driver"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleSubscriptionPayment" ADD CONSTRAINT "VehicleSubscriptionPayment_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "VehicleSubscriptionInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleSubscriptionPayment" ADD CONSTRAINT "VehicleSubscriptionPayment_saccoId_fkey" FOREIGN KEY ("saccoId") REFERENCES "Sacco"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleSubscriptionPayment" ADD CONSTRAINT "VehicleSubscriptionPayment_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehicleSubscriptionPayment" ADD CONSTRAINT "VehicleSubscriptionPayment_payerUserId_fkey" FOREIGN KEY ("payerUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentEvent" ADD CONSTRAINT "PaymentEvent_subscriptionPaymentId_fkey" FOREIGN KEY ("subscriptionPaymentId") REFERENCES "VehicleSubscriptionPayment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

