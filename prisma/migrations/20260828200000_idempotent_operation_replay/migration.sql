-- Idempotent operation replay.
--
-- IdempotencyKey has only ever been a claim guard: insert (scope,key), and let
-- the unique constraint tell a redelivery it lost. That is enough for a webhook
-- whose only question is "have I seen this event", but not for an HTTP operation
-- whose caller is owed the SAME ANSWER it was given the first time. resultId
-- holds one foreign id and cannot carry a status code, a body, a request
-- fingerprint or a lease, so the claim now carries the response it produced.
--
-- Additive and reversible. Every column is nullable with no default, so this is
-- a catalog-only change: no table rewrite, no backfill, and the existing writers
-- (server/lib/campaignDeliveryWebhook.ts, server/lib/receptionist/liveTools.ts)
-- keep inserting exactly the rows they insert today. The unique constraint is
-- deliberately untouched — renaming it would rename Prisma's `scope_key`
-- accessor and break every one of those call sites.
--
-- To reverse:
--   DROP INDEX "IdempotencyKey_expiresAt_idx";
--   ALTER TABLE "IdempotencyKey"
--     DROP COLUMN "requestFingerprint", DROP COLUMN "intentRecordedAt",
--     DROP COLUMN "inFlightUntil", DROP COLUMN "responseStatus",
--     DROP COLUMN "responseBody", DROP COLUMN "completedAt",
--     DROP COLUMN "expiresAt";
ALTER TABLE "IdempotencyKey"
  ADD COLUMN "requestFingerprint" TEXT,
  ADD COLUMN "intentRecordedAt" TIMESTAMP(3),
  ADD COLUMN "inFlightUntil" TIMESTAMP(3),
  ADD COLUMN "responseStatus" INTEGER,
  ADD COLUMN "responseBody" TEXT,
  ADD COLUMN "completedAt" TIMESTAMP(3),
  ADD COLUMN "expiresAt" TIMESTAMP(3);

-- Drives the idempotency-retention-sweep compliance job, which deletes claims
-- whose replay window has closed. Legacy rows keep expiresAt NULL and are left
-- alone: other subsystems rely on those claims for their own replay semantics,
-- and retro-expiring them is separate work.
CREATE INDEX "IdempotencyKey_expiresAt_idx" ON "IdempotencyKey"("expiresAt");

-- No GRANT and no policy work is needed. IdempotencyKey was enrolled in RLS by
-- the blanket loop in 20260730120000_complete_rls_isolation (every public table
-- carrying a tenantId attribute except PlatformAuditEvent), and app_rls already
-- holds SELECT/INSERT/UPDATE/DELETE on it. Adding columns preserves both.
