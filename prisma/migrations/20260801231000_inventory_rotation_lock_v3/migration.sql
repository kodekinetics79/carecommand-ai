-- Secret-independent correlation for inventory-create serialization across a
-- rolling dedicated-HMAC rotation. The raw idempotency key is never stored.
ALTER TABLE "InventoryItem" ADD COLUMN IF NOT EXISTS "creationLockHash" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "InventoryItem_tenantId_branchId_creationLockHash_key"
  ON "InventoryItem"("tenantId", "branchId", "creationLockHash");
