-- Lock the approved fare on a booking and record payment-provider events.
ALTER TABLE "Booking" ADD COLUMN "fromStageId" TEXT;
ALTER TABLE "Booking" ADD COLUMN "toStageId" TEXT;
ALTER TABLE "Booking" ADD COLUMN "fareAmountMinor" INTEGER;
ALTER TABLE "Booking" ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'KES';
CREATE INDEX "Booking_tripId_fromStageId_toStageId_idx" ON "Booking"("tripId", "fromStageId", "toStageId");

ALTER TABLE "Payment" ADD COLUMN "idempotencyKey" TEXT NOT NULL DEFAULT md5(random()::text || clock_timestamp()::text);
ALTER TABLE "Payment" ADD COLUMN "checkoutRequestId" TEXT;
ALTER TABLE "Payment" ADD COLUMN "merchantRequestId" TEXT;
ALTER TABLE "Payment" ADD COLUMN "phone" TEXT;
ALTER TABLE "Payment" ADD COLUMN "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "Payment" ADD COLUMN "refundedAt" TIMESTAMP(3);
ALTER TABLE "Payment" ALTER COLUMN "idempotencyKey" DROP DEFAULT;
CREATE UNIQUE INDEX "Payment_idempotencyKey_key" ON "Payment"("idempotencyKey");
CREATE UNIQUE INDEX "Payment_checkoutRequestId_key" ON "Payment"("checkoutRequestId");

CREATE TABLE "PaymentEvent" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT,
    "provider" TEXT NOT NULL,
    "providerEventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PaymentEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PaymentEvent_providerEventId_key" ON "PaymentEvent"("providerEventId");
CREATE INDEX "PaymentEvent_paymentId_receivedAt_idx" ON "PaymentEvent"("paymentId", "receivedAt");
ALTER TABLE "PaymentEvent" ADD CONSTRAINT "PaymentEvent_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
