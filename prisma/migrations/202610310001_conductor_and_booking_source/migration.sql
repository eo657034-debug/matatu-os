-- Add CONDUCTOR to UserRole and add BookingSource to Booking
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'CONDUCTOR';

CREATE TYPE "BookingSource" AS ENUM ('ONLINE_APP', 'WALK_IN_CASH', 'STAGE_DESK');

ALTER TABLE "Booking" ADD COLUMN "source" "BookingSource" NOT NULL DEFAULT 'ONLINE_APP';
