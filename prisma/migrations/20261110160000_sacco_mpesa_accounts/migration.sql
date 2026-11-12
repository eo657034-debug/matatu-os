-- CreateTable
CREATE TABLE "SaccoMpesaAccount" (
    "id" TEXT NOT NULL,
    "saccoId" TEXT NOT NULL,
    "environment" TEXT NOT NULL DEFAULT 'sandbox',
    "shortCode" TEXT NOT NULL,
    "shortCodeType" TEXT NOT NULL DEFAULT 'PAYBILL',
    "consumerKeyEnc" TEXT NOT NULL,
    "consumerSecretEnc" TEXT NOT NULL,
    "passkeyEnc" TEXT,
    "initiatorName" TEXT,
    "securityCredentialEnc" TEXT,
    "callbackTokenEnc" TEXT NOT NULL,
    "callbackTokenHash" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'ACTIVE',
    "verifiedAt" TIMESTAMP(3),
    "verificationError" TEXT,
    "createdById" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SaccoMpesaAccount_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SaccoMpesaAccount_saccoId_key" ON "SaccoMpesaAccount"("saccoId");

-- CreateIndex
CREATE UNIQUE INDEX "SaccoMpesaAccount_shortCode_key" ON "SaccoMpesaAccount"("shortCode");

-- CreateIndex
CREATE INDEX "SaccoMpesaAccount_state_idx" ON "SaccoMpesaAccount"("state");

-- CreateIndex
CREATE INDEX "Payment_status_createdAt_idx" ON "Payment"("status", "createdAt");

-- CreateIndex
CREATE INDEX "PaymentEvent_provider_eventType_receivedAt_idx" ON "PaymentEvent"("provider", "eventType", "receivedAt");

-- AddForeignKey
ALTER TABLE "SaccoMpesaAccount" ADD CONSTRAINT "SaccoMpesaAccount_saccoId_fkey" FOREIGN KEY ("saccoId") REFERENCES "Sacco"("id") ON DELETE CASCADE ON UPDATE CASCADE;

