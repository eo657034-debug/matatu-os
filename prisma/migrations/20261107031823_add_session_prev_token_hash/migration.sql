-- AlterTable
ALTER TABLE "Session" ADD COLUMN     "prevTokenHash" TEXT;

-- CreateIndex
CREATE INDEX "Session_prevTokenHash_idx" ON "Session"("prevTokenHash");
