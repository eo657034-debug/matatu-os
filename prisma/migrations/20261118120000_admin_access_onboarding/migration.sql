CREATE TYPE "AdminAccessRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'ACTIVATED');

CREATE TABLE "PasswordResetToken" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PasswordResetToken_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AdminAccessRequest" (
  "id" TEXT NOT NULL,
  "applicantName" TEXT NOT NULL,
  "phoneEnc" TEXT NOT NULL,
  "phoneHash" TEXT NOT NULL,
  "saccoName" TEXT NOT NULL,
  "saccoRegistration" TEXT NOT NULL,
  "status" "AdminAccessRequestStatus" NOT NULL DEFAULT 'PENDING',
  "statusTokenHash" TEXT NOT NULL,
  "saccoId" TEXT,
  "activationInviteId" TEXT,
  "inviteExpiresAt" TIMESTAMP(3),
  "invitationClaimedAt" TIMESTAMP(3),
  "reviewMessage" TEXT,
  "reviewedById" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "activatedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AdminAccessRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PasswordResetToken_tokenHash_key" ON "PasswordResetToken"("tokenHash");
CREATE INDEX "PasswordResetToken_userId_usedAt_expiresAt_idx" ON "PasswordResetToken"("userId", "usedAt", "expiresAt");
CREATE UNIQUE INDEX "AdminAccessRequest_statusTokenHash_key" ON "AdminAccessRequest"("statusTokenHash");
CREATE UNIQUE INDEX "AdminAccessRequest_activationInviteId_key" ON "AdminAccessRequest"("activationInviteId");
CREATE INDEX "AdminAccessRequest_status_createdAt_idx" ON "AdminAccessRequest"("status", "createdAt");
CREATE INDEX "AdminAccessRequest_phoneHash_createdAt_idx" ON "AdminAccessRequest"("phoneHash", "createdAt");

ALTER TABLE "PasswordResetToken" ADD CONSTRAINT "PasswordResetToken_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AdminAccessRequest" ADD CONSTRAINT "AdminAccessRequest_saccoId_fkey"
  FOREIGN KEY ("saccoId") REFERENCES "Sacco"("id") ON DELETE SET NULL ON UPDATE CASCADE;
