ALTER TABLE "AdminAccessRequest"
  ADD COLUMN IF NOT EXISTS "userId" TEXT;

DO $$
BEGIN
  ALTER TABLE "AdminAccessRequest"
    DROP CONSTRAINT IF EXISTS "AdminAccessRequest_userId_fkey";
  ALTER TABLE "AdminAccessRequest"
    ADD CONSTRAINT "AdminAccessRequest_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'AdminAccessRequest_activationInviteId_fkey'
      AND conrelid = '"AdminAccessRequest"'::regclass
  ) THEN
    ALTER TABLE "AdminAccessRequest"
      ADD CONSTRAINT "AdminAccessRequest_activationInviteId_fkey"
      FOREIGN KEY ("activationInviteId") REFERENCES "StaffInvite"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END
$$;
