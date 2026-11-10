-- D7: PII field-level encryption at rest for User.phone.
-- The plaintext `phone` column becomes an authenticated AES-256-GCM envelope
-- (see security/fieldCrypto.ts). Equality lookups use a deterministic blind
-- index `phoneHash` (HMAC over the canonicalised phone), so `phone` no longer
-- needs (or carries) a uniqueness constraint.

-- AlterTable: drop plaintext uniqueness (a unique INDEX, not a constraint), add blind-index column.
DROP INDEX IF EXISTS "User_phone_key";
ALTER TABLE "User" ADD COLUMN "phoneHash" TEXT;

-- CreateIndex: blind index is unique per canonical phone number and indexes
-- the phone-based login lookup. NULLs are permitted until backfill completes.
CREATE UNIQUE INDEX "User_phoneHash_key" ON "User"("phoneHash");
