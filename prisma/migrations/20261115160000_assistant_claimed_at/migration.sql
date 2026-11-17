-- Track when a confirmation claim was taken so an interrupted claim can be
-- recognised instead of blocking the card forever.

ALTER TABLE "AssistantAction" ADD COLUMN "claimedAt" TIMESTAMP(3);
