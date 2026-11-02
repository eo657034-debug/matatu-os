-- Add a durable M-Pesa B2C payout lifecycle.
-- Payouts start PENDING for live provider submissions and settle only from
-- authenticated provider result/timeout callbacks (or explicit operator
-- reconciliation). Ledger settlement is linked one-to-one to the payout.

CREATE TYPE "PayoutStatus" AS ENUM ('PENDING', 'PAID', 'FAILED', 'RECONCILIATION_REQUIRED');
CREATE TYPE "PayoutMode" AS ENUM ('LIVE', 'SIMULATED');

ALTER TABLE "FinancialLedgerEntry" ADD COLUMN "payoutId" TEXT;

CREATE TABLE "Payout" (
    "id" TEXT NOT NULL,
    "saccoId" TEXT NOT NULL,
    "requestedById" TEXT,
    "provider" TEXT NOT NULL DEFAULT 'MPESA_B2C',
    "mode" "PayoutMode" NOT NULL,
    "accountType" "LedgerAccountType" NOT NULL,
    "phone" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'KES',
    "remarks" TEXT NOT NULL,
    "status" "PayoutStatus" NOT NULL DEFAULT 'PENDING',
    "idempotencyKey" TEXT NOT NULL,
    "conversationId" TEXT,
    "originatorConversationId" TEXT,
    "providerRef" TEXT,
    "resultCode" INTEGER,
    "resultDescription" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Payout_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Payout_idempotencyKey_key" ON "Payout"("idempotencyKey");
CREATE UNIQUE INDEX "Payout_conversationId_key" ON "Payout"("conversationId");
CREATE UNIQUE INDEX "Payout_originatorConversationId_key" ON "Payout"("originatorConversationId");
CREATE UNIQUE INDEX "Payout_providerRef_key" ON "Payout"("providerRef");
CREATE INDEX "Payout_saccoId_status_requestedAt_idx" ON "Payout"("saccoId", "status", "requestedAt");
CREATE UNIQUE INDEX "FinancialLedgerEntry_payoutId_key" ON "FinancialLedgerEntry"("payoutId");

ALTER TABLE "Payout" ADD CONSTRAINT "Payout_saccoId_fkey" FOREIGN KEY ("saccoId") REFERENCES "Sacco"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Payout" ADD CONSTRAINT "Payout_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "FinancialLedgerEntry" ADD CONSTRAINT "FinancialLedgerEntry_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "Payout"("id") ON DELETE SET NULL ON UPDATE CASCADE;
