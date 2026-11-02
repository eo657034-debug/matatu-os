-- Add client event identity so offline retries cannot duplicate GPS points.
ALTER TABLE "TripLocation" ADD COLUMN "clientEventId" TEXT;

CREATE UNIQUE INDEX "TripLocation_clientEventId_key" ON "TripLocation"("clientEventId");

-- Existing rows are not expected before the initial deployment. This constraint
-- is enforced after the column is populated by the application for new rows.
ALTER TABLE "TripLocation" ALTER COLUMN "clientEventId" SET NOT NULL;
