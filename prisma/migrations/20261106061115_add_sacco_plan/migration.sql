-- CreateEnum
CREATE TYPE "SaccoPlan" AS ENUM ('BASIC', 'PREMIUM');

-- AlterTable
ALTER TABLE "Sacco" ADD COLUMN     "plan" "SaccoPlan" NOT NULL DEFAULT 'BASIC';
