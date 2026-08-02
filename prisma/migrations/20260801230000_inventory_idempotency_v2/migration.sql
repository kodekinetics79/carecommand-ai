-- Stable, versioned inventory-create idempotency evidence. IF NOT EXISTS keeps
-- upgrades compatible with the earlier candidate migration that may already
-- have added this column/index in a deployed database.
ALTER TABLE "InventoryItem" ADD COLUMN IF NOT EXISTS "creationReferenceHash" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "InventoryItem_tenantId_branchId_creationReferenceHash_key"
  ON "InventoryItem"("tenantId", "branchId", "creationReferenceHash");
