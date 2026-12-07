CREATE TYPE "AdminAccessInvitationChannel" AS ENUM ('EMAIL', 'SMS', 'CREATOR');

ALTER TABLE "AdminAccessRequest"
  ADD COLUMN "applicantEmailEnc" TEXT,
  ADD COLUMN "invitationChannel" "AdminAccessInvitationChannel";
