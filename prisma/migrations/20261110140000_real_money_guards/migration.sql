-- AlterTable
ALTER TABLE "Payout" ADD COLUMN     "approvalRequired" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "approvedById" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "FinancialLedgerEntry_paymentId_accountType_key" ON "FinancialLedgerEntry"("paymentId", "accountType");

-- AddForeignKey
ALTER TABLE "Payout" ADD CONSTRAINT "Payout_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- At most one live M-Pesa attempt may be pending per booking. The API closes
-- attempts older than five minutes before allowing a retry, and a late success
-- for a closed attempt is recorded for reconciliation.
CREATE UNIQUE INDEX "Payment_one_pending_mpesa_per_booking" ON "Payment"("bookingId")
WHERE "provider" = 'MPESA' AND "status" = 'PENDING';
