-- Add booking idempotency and lifecycle timestamps.
ALTER TABLE "Booking" ADD COLUMN "idempotencyKey" TEXT NOT NULL DEFAULT md5(random()::text || clock_timestamp()::text);
ALTER TABLE "Booking" ADD COLUMN "confirmedAt" TIMESTAMP(3);
ALTER TABLE "Booking" ADD COLUMN "cancelledAt" TIMESTAMP(3);
ALTER TABLE "Booking" ALTER COLUMN "idempotencyKey" DROP DEFAULT;
CREATE UNIQUE INDEX "Booking_idempotencyKey_key" ON "Booking"("idempotencyKey");
