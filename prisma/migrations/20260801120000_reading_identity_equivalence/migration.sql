ALTER TABLE "DeviceReading"
  ADD COLUMN "ingestIdentityKey" TEXT,
  ADD COLUMN "payloadFingerprint" TEXT;

-- Preserve existing provider identity claims. Legacy rows do not claim an
-- exact payload fingerprint; application equivalence checks compare their
-- canonical stored fields before treating a retry as identical.
UPDATE "DeviceReading"
SET "ingestIdentityKey" = "dedupeKey"
WHERE "dedupeKey" IS NOT NULL;

CREATE UNIQUE INDEX "DeviceReading_tenantId_ingestIdentityKey_key"
  ON "DeviceReading"("tenantId", "ingestIdentityKey");
