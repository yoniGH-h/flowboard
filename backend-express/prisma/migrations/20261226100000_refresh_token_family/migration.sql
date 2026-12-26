-- Tokens that came from the same sign-in share a familyId, so one stolen session can be ended.
ALTER TABLE "refresh_tokens" ADD COLUMN "familyId" TEXT;
UPDATE "refresh_tokens" SET "familyId" = "id";
ALTER TABLE "refresh_tokens" ALTER COLUMN "familyId" SET NOT NULL;
CREATE INDEX "refresh_tokens_familyId_idx" ON "refresh_tokens"("familyId");
