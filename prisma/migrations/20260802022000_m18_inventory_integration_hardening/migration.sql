-- M18 inventory/integration hardening.
-- writerEpoch has deliberately NO DEFAULT: a d1d64ea binary omits this column
-- and is rejected by PostgreSQL after this migration, preventing split-brain
-- creation while old pods drain. Existing rows are explicitly marked epoch 1.
ALTER TABLE "InventoryItem" ADD COLUMN "writerEpoch" INTEGER;
ALTER TABLE "InventoryItem" ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
UPDATE "InventoryItem" SET "writerEpoch" = 1 WHERE "writerEpoch" IS NULL;
ALTER TABLE "InventoryItem" ALTER COLUMN "writerEpoch" SET NOT NULL;
ALTER TABLE "InventoryItem" ADD CONSTRAINT "InventoryItem_writer_epoch_valid" CHECK ("writerEpoch" IN (1, 2));
ALTER TABLE "InventoryItem" ADD CONSTRAINT "InventoryItem_version_positive" CHECK (version > 0);

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "InventoryItem" WHERE "expiryDate" IS NOT NULL AND "expiryDate"::time <> TIME '00:00:00') THEN
    RAISE EXCEPTION 'InventoryItem.expiryDate contains time-bearing legacy values; reconcile explicitly before M18 migration';
  END IF;
END $$;
ALTER TABLE "InventoryItem" ALTER COLUMN "expiryDate" TYPE DATE USING ("expiryDate"::date);
CREATE UNIQUE INDEX "InventoryItem_tenantId_branchId_id_key" ON "InventoryItem"("tenantId", "branchId", id);

CREATE TABLE "InventoryCreationReceipt" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "branchId" UUID NOT NULL,
  "inventoryItemId" UUID NOT NULL,
  "keyVersion" TEXT NOT NULL,
  "keyDigest" TEXT NOT NULL,
  "requestDigest" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InventoryCreationReceipt_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "InventoryCreationReceipt_digest_shape" CHECK (
    "keyVersion" ~ '^v[1-9][0-9]{0,5}$' AND
    "keyDigest" ~ '^[0-9a-f]{64}$' AND "requestDigest" ~ '^[0-9a-f]{64}$'
  )
);
CREATE UNIQUE INDEX "InventoryCreationReceipt_inventoryItemId_key" ON "InventoryCreationReceipt"("inventoryItemId");
CREATE UNIQUE INDEX "InventoryCreationReceipt_tenantId_branchId_inventoryItemId_key" ON "InventoryCreationReceipt"("tenantId", "branchId", "inventoryItemId");
CREATE UNIQUE INDEX "InventoryCreationReceipt_tenantId_branchId_keyDigest_key" ON "InventoryCreationReceipt"("tenantId", "branchId", "keyDigest");
CREATE INDEX "InventoryCreationReceipt_tenantId_branchId_createdAt_idx" ON "InventoryCreationReceipt"("tenantId", "branchId", "createdAt");
ALTER TABLE "InventoryCreationReceipt" ADD CONSTRAINT "InventoryCreationReceipt_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InventoryCreationReceipt" ADD CONSTRAINT "InventoryCreationReceipt_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InventoryCreationReceipt" ADD CONSTRAINT "InventoryCreationReceipt_tenantId_branchId_inventoryItemId_fkey"
  FOREIGN KEY ("tenantId", "branchId", "inventoryItemId")
  REFERENCES "InventoryItem"("tenantId", "branchId", id) ON DELETE CASCADE ON UPDATE RESTRICT;

CREATE TABLE "InventoryCutoverState" (
  id UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "branchId" UUID NOT NULL,
  state TEXT NOT NULL,
  "legacyAmbiguity" BOOLEAN NOT NULL DEFAULT true,
  "activatedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "InventoryCutoverState_pkey" PRIMARY KEY (id),
  CONSTRAINT "InventoryCutoverState_state_valid" CHECK (state IN ('RECONCILIATION_REQUIRED', 'ACTIVE_WITH_LEGACY_AMBIGUITY'))
);
CREATE UNIQUE INDEX "InventoryCutoverState_tenantId_branchId_key" ON "InventoryCutoverState"("tenantId", "branchId");
CREATE INDEX "InventoryCutoverState_tenantId_state_idx" ON "InventoryCutoverState"("tenantId", state);
ALTER TABLE "InventoryCutoverState" ADD CONSTRAINT "InventoryCutoverState_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"(id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InventoryCutoverState" ADD CONSTRAINT "InventoryCutoverState_tenantId_branchId_fkey" FOREIGN KEY ("tenantId", "branchId") REFERENCES "Branch"("tenantId", id) ON DELETE CASCADE ON UPDATE RESTRICT;
INSERT INTO "InventoryCutoverState" (id, "tenantId", "branchId", state, "legacyAmbiguity", "updatedAt")
SELECT gen_random_uuid(), "tenantId", "branchId", 'RECONCILIATION_REQUIRED', true, CURRENT_TIMESTAMP
FROM "InventoryItem" WHERE "writerEpoch" = 1 GROUP BY "tenantId", "branchId";

CREATE FUNCTION app_inventory_receipt_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'InventoryCreationReceipt is immutable' USING ERRCODE = '55000';
END $$;
CREATE TRIGGER inventory_creation_receipt_immutable
  BEFORE UPDATE OR DELETE ON "InventoryCreationReceipt"
  FOR EACH ROW EXECUTE FUNCTION app_inventory_receipt_immutable();

CREATE FUNCTION app_inventory_permission_allowed(p_tenant_id uuid,p_permission text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_actor uuid; v_role text; v_context_role text; v_permissions jsonb; v_override boolean := false; v_request_id text; v_tenant_text text;
BEGIN
  v_tenant_text := NULLIF(current_setting('app.current_tenant_id',true),'');
  IF current_setting('app.current_context_source',true) <> 'request'
     OR v_tenant_text IS NULL
     OR v_tenant_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR v_tenant_text IS DISTINCT FROM p_tenant_id::text
     OR p_permission NOT IN ('inventory:write','inventory:manage')
  THEN RETURN false; END IF;
  BEGIN
    IF NULLIF(current_setting('app.current_actor_id', true), '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RETURN false; END IF;
    v_actor := NULLIF(current_setting('app.current_actor_id', true), '')::uuid;
  EXCEPTION WHEN others THEN RETURN false; END;
  v_context_role := NULLIF(current_setting('app.current_actor_role',true),'');
  v_request_id := NULLIF(current_setting('app.current_request_id',true),'');
  IF v_request_id IS NULL OR length(v_request_id)>120 OR v_request_id !~ '^[A-Za-z0-9._:-]+$' THEN RETURN false; END IF;
  SELECT role::text INTO v_role FROM "User" WHERE id = v_actor AND "tenantId" = p_tenant_id AND active;
  IF v_role IS NULL OR v_role IS DISTINCT FROM v_context_role OR NOT app_rls_tenant_allowed(p_tenant_id) THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('role-permissions:'||p_tenant_id::text||':'||v_role,0));
  SELECT permissions, true INTO v_permissions, v_override FROM "RoleDefinition"
    WHERE "tenantId" = p_tenant_id AND "roleKey"::text = v_role;
  IF v_override AND v_permissions IS NOT NULL THEN
    RETURN jsonb_typeof(v_permissions) = 'array' AND v_permissions ? p_permission;
  END IF;
  RETURN CASE WHEN p_permission='inventory:manage' THEN v_role IN ('OWNER','ADMIN','MANAGER')
              ELSE v_role IN ('OWNER','ADMIN','MANAGER','FRONT_DESK') END;
END $$;

CREATE FUNCTION app_inventory_branch_permission_allowed(p_tenant_id uuid,p_branch_id uuid,p_permission text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_actor uuid; v_role text; v_primary_branch uuid;
BEGIN
  IF NOT app_inventory_permission_allowed(p_tenant_id,p_permission) THEN RETURN false; END IF;
  BEGIN v_actor := NULLIF(current_setting('app.current_actor_id',true),'')::uuid;
  EXCEPTION WHEN others THEN RETURN false; END;
  SELECT role::text,"branchId" INTO v_role,v_primary_branch
  FROM "User" WHERE id=v_actor AND "tenantId"=p_tenant_id AND active;
  IF v_role IS NULL OR NOT EXISTS (
    SELECT 1 FROM "Branch" WHERE id=p_branch_id AND "tenantId"=p_tenant_id AND active
  ) THEN RETURN false; END IF;
  RETURN v_primary_branch=p_branch_id
    OR EXISTS (SELECT 1 FROM "UserClinicAccess" WHERE "tenantId"=p_tenant_id AND "userId"=v_actor AND "branchId"=p_branch_id)
    OR (v_primary_branch IS NULL AND v_role IN ('OWNER','ADMIN'));
END $$;

CREATE FUNCTION app_inventory_manage_allowed(p_tenant_id uuid,p_branch_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT app_inventory_branch_permission_allowed(p_tenant_id,p_branch_id,'inventory:manage')
$$;

CREATE FUNCTION app_guard_inventory_item_runtime_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'app_rls' THEN
    RAISE EXCEPTION 'Inventory mutations require governed primitive' USING ERRCODE='42501';
  ELSIF NULLIF(current_setting('app.inventory_governed_epoch_mutation',true),'') IS DISTINCT FROM 'v2-function'
  AND ROW(
    NEW.id,NEW."tenantId",NEW."branchId",NEW.name,NEW.category,NEW.unit,NEW."expiryDate",
    NEW."unitCost",NEW."usagePerWeek",NEW.supplier,NEW."createdAt",NEW."writerEpoch"
  ) IS DISTINCT FROM ROW(
    OLD.id,OLD."tenantId",OLD."branchId",OLD.name,OLD.category,OLD.unit,OLD."expiryDate",
    OLD."unitCost",OLD."usagePerWeek",OLD.supplier,OLD."createdAt",OLD."writerEpoch"
  ) THEN RAISE EXCEPTION 'Inventory immutable fields and writerEpoch require governed primitive' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER inventory_item_runtime_mutation_guard BEFORE UPDATE ON "InventoryItem"
  FOR EACH ROW EXECUTE FUNCTION app_guard_inventory_item_runtime_mutation();

CREATE FUNCTION app_create_inventory_epoch2(
  p_tenant_id uuid,p_branch_id uuid,p_name text,p_category text,p_current_stock integer,p_unit text,
  p_reorder_level integer,p_expiry_date date,p_unit_cost numeric,p_usage_per_week integer,p_supplier text,
  p_key_version text,p_key_digest text,p_request_digest text,p_explicit_new boolean
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_id uuid := gen_random_uuid(); v_state text; v_ambiguity boolean; v_actor uuid;
BEGIN
  IF NOT app_inventory_manage_allowed(p_tenant_id,p_branch_id) THEN RAISE EXCEPTION 'inventory manage authority required' USING ERRCODE='42501'; END IF;
  IF p_name IS NULL OR p_category IS NULL OR p_unit IS NULL OR p_supplier IS NULL OR p_current_stock IS NULL
     OR p_reorder_level IS NULL OR p_usage_per_week IS NULL OR p_unit_cost IS NULL
     OR p_name IS DISTINCT FROM btrim(p_name) OR p_category IS DISTINCT FROM btrim(p_category)
     OR p_unit IS DISTINCT FROM btrim(p_unit) OR p_supplier IS DISTINCT FROM btrim(p_supplier)
     OR length(p_name) NOT BETWEEN 2 AND 160 OR length(p_category) NOT BETWEEN 2 AND 100 OR length(p_unit) NOT BETWEEN 1 AND 40
     OR length(p_supplier) NOT BETWEEN 2 AND 160 OR p_current_stock NOT BETWEEN 0 AND 100000000
     OR p_reorder_level NOT BETWEEN 0 AND 100000000 OR p_usage_per_week NOT BETWEEN 0 AND 100000000
     OR p_unit_cost < 0 OR p_unit_cost > 1000000000 THEN RAISE EXCEPTION 'invalid bounded inventory creation input' USING ERRCODE='22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM "Branch" WHERE id=p_branch_id AND "tenantId"=p_tenant_id AND active) THEN RAISE EXCEPTION 'branch unavailable' USING ERRCODE='42501'; END IF;
  SELECT state,"legacyAmbiguity" INTO v_state,v_ambiguity FROM "InventoryCutoverState" WHERE "tenantId"=p_tenant_id AND "branchId"=p_branch_id FOR UPDATE;
  IF v_state='RECONCILIATION_REQUIRED' THEN RAISE EXCEPTION 'inventory cutover reconciliation required' USING ERRCODE='55000'; END IF;
  IF COALESCE(v_ambiguity,false) AND NOT p_explicit_new THEN RAISE EXCEPTION 'explicit new intent required' USING ERRCODE='55000'; END IF;
  IF p_key_version !~ '^v[1-9][0-9]{0,5}$' OR p_key_digest !~ '^[0-9a-f]{64}$' OR p_request_digest !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'invalid keyed receipt'; END IF;
  INSERT INTO "InventoryItem" (id,"tenantId","branchId",name,category,"currentStock",unit,"reorderLevel","expiryDate","unitCost","usagePerWeek",supplier,"writerEpoch","updatedAt")
    VALUES(v_id,p_tenant_id,p_branch_id,p_name,p_category,p_current_stock,p_unit,p_reorder_level,p_expiry_date,p_unit_cost,p_usage_per_week,p_supplier,2,CURRENT_TIMESTAMP);
  INSERT INTO "InventoryCreationReceipt" (id,"tenantId","branchId","inventoryItemId","keyVersion","keyDigest","requestDigest")
    VALUES(gen_random_uuid(),p_tenant_id,p_branch_id,v_id,p_key_version,p_key_digest,p_request_digest);
  v_actor := NULLIF(current_setting('app.current_actor_id',true),'')::uuid;
  INSERT INTO "AuditEvent" (id,"tenantId","actorUserId",action,resource,"resourceId","requestId",metadata)
    VALUES(gen_random_uuid(),p_tenant_id,v_actor,'inventory.created','inventoryItem',v_id::text,NULLIF(current_setting('app.current_request_id',true),''),jsonb_build_object('writerEpoch',2));
  RETURN v_id;
END $$;

CREATE FUNCTION app_update_inventory_stock(
  p_tenant_id uuid,p_branch_id uuid,p_item_id uuid,p_expected_version integer,
  p_absolute_stock integer,p_restock_by integer,p_reorder_level integer
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_item "InventoryItem"%ROWTYPE; v_actor uuid; v_manage boolean; v_next integer;
BEGIN
  IF p_expected_version IS NULL OR p_expected_version < 1
     OR (p_absolute_stock IS NOT NULL AND p_restock_by IS NOT NULL)
     OR (p_absolute_stock IS NULL AND p_restock_by IS NULL AND p_reorder_level IS NULL)
     OR COALESCE(p_absolute_stock,0)<0 OR COALESCE(p_restock_by,1)<=0 OR COALESCE(p_reorder_level,0)<0
     OR COALESCE(p_absolute_stock,0)>100000000 OR COALESCE(p_restock_by,0)>100000000 OR COALESCE(p_reorder_level,0)>100000000
  THEN RAISE EXCEPTION 'invalid bounded stock mutation' USING ERRCODE='22023'; END IF;
  v_manage := p_absolute_stock IS NOT NULL OR p_reorder_level IS NOT NULL;
  IF NOT app_inventory_branch_permission_allowed(p_tenant_id,p_branch_id,CASE WHEN v_manage THEN 'inventory:manage' ELSE 'inventory:write' END)
  THEN RAISE EXCEPTION 'inventory mutation authority required' USING ERRCODE='42501'; END IF;
  SELECT * INTO v_item FROM "InventoryItem" WHERE id=p_item_id AND "tenantId"=p_tenant_id AND "branchId"=p_branch_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'inventory item not found' USING ERRCODE='P0002'; END IF;
  IF v_item.version<>p_expected_version THEN RAISE EXCEPTION 'inventory version conflict' USING ERRCODE='40001'; END IF;
  v_next := COALESCE(p_absolute_stock,v_item."currentStock"+COALESCE(p_restock_by,0));
  IF v_next NOT BETWEEN 0 AND 100000000 THEN RAISE EXCEPTION 'resulting stock is outside bounds' USING ERRCODE='22023'; END IF;
  UPDATE "InventoryItem" SET "currentStock"=v_next,"reorderLevel"=COALESCE(p_reorder_level,v_item."reorderLevel"),version=version+1,"updatedAt"=CURRENT_TIMESTAMP WHERE id=p_item_id;
  v_actor := NULLIF(current_setting('app.current_actor_id',true),'')::uuid;
  INSERT INTO "AuditEvent" (id,"tenantId","actorUserId",action,resource,"resourceId","requestId",metadata)
    VALUES(gen_random_uuid(),p_tenant_id,v_actor,CASE WHEN p_restock_by IS NOT NULL THEN 'inventory.restocked' ELSE 'inventory.stockPolicyUpdated' END,
      'inventoryItem',p_item_id::text,NULLIF(current_setting('app.current_request_id',true),''),jsonb_build_object('fromStock',v_item."currentStock",'toStock',v_next,'fromVersion',v_item.version,'toVersion',v_item.version+1));
  RETURN p_item_id;
END $$;

CREATE FUNCTION app_bind_legacy_inventory_receipt(
  p_tenant_id uuid,p_branch_id uuid,p_item_id uuid,p_name text,p_category text,p_unit text,p_reorder_level integer,
  p_expiry_date date,p_unit_cost numeric,p_usage_per_week integer,p_supplier text,p_key_version text,p_key_digest text,
  p_request_digest text,p_stock_history_reviewed boolean,p_evidence_digest text,p_confirmation text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_item "InventoryItem"%ROWTYPE; v_actor uuid;
BEGIN
  IF NOT app_inventory_manage_allowed(p_tenant_id,p_branch_id) THEN RAISE EXCEPTION 'inventory manage authority required' USING ERRCODE='42501'; END IF;
  IF p_confirmation IS DISTINCT FROM 'BIND_REVIEWED_LEGACY_ITEM_TO_THIS_KEY' OR p_stock_history_reviewed IS DISTINCT FROM true
     OR p_evidence_digest IS NULL OR p_evidence_digest !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'keyed legacy reconciliation evidence required' USING ERRCODE='22023'; END IF;
  IF p_name IS NULL OR p_category IS NULL OR p_unit IS NULL OR p_supplier IS NULL
     OR p_name IS DISTINCT FROM btrim(p_name) OR p_category IS DISTINCT FROM btrim(p_category)
     OR p_unit IS DISTINCT FROM btrim(p_unit) OR p_supplier IS DISTINCT FROM btrim(p_supplier)
     OR length(p_name) NOT BETWEEN 2 AND 160 OR length(p_category) NOT BETWEEN 2 AND 100
     OR length(p_unit) NOT BETWEEN 1 AND 40 OR length(p_supplier) NOT BETWEEN 2 AND 160
     OR p_reorder_level IS NULL OR p_reorder_level NOT BETWEEN 0 AND 100000000
     OR p_usage_per_week IS NULL OR p_usage_per_week NOT BETWEEN 0 AND 100000000
     OR p_unit_cost IS NULL OR p_unit_cost < 0 OR p_unit_cost > 1000000000
  THEN RAISE EXCEPTION 'invalid bounded legacy creation input' USING ERRCODE='22023'; END IF;
  IF p_key_version !~ '^v[1-9][0-9]{0,5}$' OR p_key_digest !~ '^[0-9a-f]{64}$' OR p_request_digest !~ '^[0-9a-f]{64}$'
  THEN RAISE EXCEPTION 'invalid keyed receipt' USING ERRCODE='22023'; END IF;
  SELECT * INTO v_item FROM "InventoryItem" WHERE id=p_item_id AND "tenantId"=p_tenant_id AND "branchId"=p_branch_id FOR UPDATE;
  IF NOT FOUND OR v_item."writerEpoch"<>1 THEN RAISE EXCEPTION 'legacy epoch-1 item required' USING ERRCODE='55000'; END IF;
  IF ROW(v_item.name,v_item.category,v_item.unit,v_item."reorderLevel",v_item."expiryDate",v_item."unitCost",v_item."usagePerWeek",v_item.supplier)
     IS DISTINCT FROM ROW(p_name,p_category,p_unit,p_reorder_level,p_expiry_date,p_unit_cost,p_usage_per_week,p_supplier)
  THEN RAISE EXCEPTION 'claimed legacy creation fields do not match the stored item' USING ERRCODE='22023'; END IF;
  INSERT INTO "InventoryCreationReceipt" (id,"tenantId","branchId","inventoryItemId","keyVersion","keyDigest","requestDigest")
    VALUES(gen_random_uuid(),p_tenant_id,p_branch_id,p_item_id,p_key_version,p_key_digest,p_request_digest);
  PERFORM set_config('app.inventory_governed_epoch_mutation','v2-function',true);
  UPDATE "InventoryItem" SET "writerEpoch"=2,"updatedAt"=CURRENT_TIMESTAMP WHERE id=p_item_id;
  PERFORM set_config('app.inventory_governed_epoch_mutation','',true);
  v_actor := NULLIF(current_setting('app.current_actor_id',true),'')::uuid;
  INSERT INTO "AuditEvent" (id,"tenantId","actorUserId",action,resource,"resourceId","requestId",metadata)
    VALUES(gen_random_uuid(),p_tenant_id,v_actor,'inventory.legacyReceiptBound','inventoryItem',p_item_id::text,NULLIF(current_setting('app.current_request_id',true),''),
      jsonb_build_object('evidenceDigest',p_evidence_digest,'stockHistoryReviewed',true,'mutableStockAmbiguity','explicitly_reviewed'));
  RETURN p_item_id;
END $$;

CREATE FUNCTION app_activate_inventory_epoch2(p_tenant_id uuid,p_branch_id uuid,p_confirmation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_count integer; v_actor uuid;
BEGIN
  IF NOT app_inventory_manage_allowed(p_tenant_id,p_branch_id) THEN RAISE EXCEPTION 'inventory manage authority required' USING ERRCODE='42501'; END IF;
  IF p_confirmation IS DISTINCT FROM 'OLD_WRITERS_DRAINED_AND_LEGACY_RETRIES_REQUIRE_EXPLICIT_BINDING' THEN RAISE EXCEPTION 'exact activation confirmation required' USING ERRCODE='22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM "InventoryCutoverState" WHERE "tenantId"=p_tenant_id AND "branchId"=p_branch_id AND state='RECONCILIATION_REQUIRED' FOR UPDATE)
  THEN RAISE EXCEPTION 'cutover state is not reconcilable' USING ERRCODE='55000'; END IF;
  PERFORM set_config('app.inventory_governed_epoch_mutation','v2-function',true);
  UPDATE "InventoryItem" SET "writerEpoch"=2,"updatedAt"=CURRENT_TIMESTAMP WHERE "tenantId"=p_tenant_id AND "branchId"=p_branch_id AND "writerEpoch"=1;
  PERFORM set_config('app.inventory_governed_epoch_mutation','',true);
  GET DIAGNOSTICS v_count=ROW_COUNT;
  v_actor := NULLIF(current_setting('app.current_actor_id',true),'')::uuid;
  UPDATE "InventoryCutoverState" SET state='ACTIVE_WITH_LEGACY_AMBIGUITY',"legacyAmbiguity"=true,"activatedAt"=CURRENT_TIMESTAMP,"updatedAt"=CURRENT_TIMESTAMP
    WHERE "tenantId"=p_tenant_id AND "branchId"=p_branch_id;
  INSERT INTO "AuditEvent" (id,"tenantId","actorUserId",action,resource,"resourceId","requestId",metadata)
    VALUES(gen_random_uuid(),p_tenant_id,v_actor,'inventory.cutoverActivated','branch',p_branch_id::text,NULLIF(current_setting('app.current_request_id',true),''),jsonb_build_object('reconciledRows',v_count,'legacyAmbiguity',true));
  RETURN v_count;
END $$;

-- Minimize both historical and future integration evidence. Only bounded,
-- non-PHI scalar evidence survives. This DB seam also covers transaction
-- clients and any legacy writer that bypasses the TypeScript helper.
ALTER TABLE "IntegrationRunLog" ADD COLUMN "configurationFingerprint" TEXT;
ALTER TABLE "IntegrationRunLog" ADD COLUMN "correlationDigest" TEXT;
ALTER TABLE "IntegrationRunLog" ADD CONSTRAINT "IntegrationRunLog_fingerprint_shape"
  CHECK ("configurationFingerprint" IS NULL OR "configurationFingerprint" ~ '^v[1-9][0-9]{0,5}:[0-9a-f]{64}$');
ALTER TABLE "IntegrationRunLog" ADD CONSTRAINT "IntegrationRunLog_correlation_shape"
  CHECK ("correlationDigest" IS NULL OR "correlationDigest" ~ '^v1:[0-9a-f]{64}$');
CREATE INDEX "IntegrationRunLog_tenantId_operation_correlationDigest_idx"
  ON "IntegrationRunLog"("tenantId", operation, "correlationDigest");

CREATE FUNCTION app_minimize_integration_summary(summary jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN summary IS NULL THEN NULL ELSE
    jsonb_build_object('schemaVersion', 1) || COALESCE((
      SELECT jsonb_object_agg(key,
        CASE WHEN jsonb_typeof(value) = 'string' THEN to_jsonb(CASE
          WHEN key='status' AND (value #>> '{}')=ANY(ARRAY['success','error','failed','pending','not_configured','configured','simulated','blocked_non_mutating','reconciliation_required','superseded']) THEN value #>> '{}'
          WHEN key='mode' AND (value #>> '{}')=ANY(ARRAY['mock','sandbox','live','unconfigured','manual']) THEN value #>> '{}'
          WHEN key='health' AND (value #>> '{}')=ANY(ARRAY['healthy','degraded','unverified','not_configured','disconnected']) THEN value #>> '{}'
          WHEN key='channel' AND (value #>> '{}')=ANY(ARRAY['SMS','EMAIL','WHATSAPP','CALL','PUSH','VIDEO','sms','email','whatsapp']) THEN value #>> '{}'
          WHEN key='settlementDisposition' AND (value #>> '{}')=ANY(ARRAY['exact','partial','overpayment','quarantined']) THEN value #>> '{}'
          WHEN key IN ('eventType','type') AND (value #>> '{}') ~ '^(payment_intent|checkout\.session|charge|refund|customer|invoice)\.[a-z_]{2,60}$' THEN value #>> '{}'
          WHEN key IN ('reasonCode','resultCode') AND (value #>> '{}') ~ '^[A-Z][A-Z0-9_]{0,79}$' THEN value #>> '{}'
          ELSE 'REDACTED' END)
        ELSE value END)
      FROM jsonb_each(CASE WHEN jsonb_typeof(summary)='object' THEN summary ELSE '{}'::jsonb END)
      WHERE (jsonb_typeof(value)='string' AND key=ANY(ARRAY[
          'provider','category','eventType','type','status','mode','health','channel',
          'campaignType','model','settlementDisposition','reasonCode','resultCode'
        ]))
        OR (jsonb_typeof(value)='boolean' AND key=ANY(ARRAY[
          'configured','verified','providerContacted','networkProbe','patientTransaction','delivered','quarantined'
        ]))
        OR (jsonb_typeof(value)='number' AND key='attempt'
          AND (value #>> '{}')::numeric=trunc((value #>> '{}')::numeric)
          AND (value #>> '{}')::numeric BETWEEN 0 AND 1000)
    ), '{}'::jsonb) END
$$;

CREATE FUNCTION app_guard_integration_run_log() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NEW.provider <> ALL(ARRAY['stripe','internal-workflow','stedi','mock','availity','pverify','optum','square','authorize_net','clover','paypal','twilio','twilio_sms','retell','openai','ollama','claude','whatsapp','whatsapp-business','whatsapp_business','sendgrid','sendgrid_smtp','google_business_profile','meta','facebook_meta']) THEN NEW.provider := 'redacted'; END IF;
  IF NEW."providerMode" <> ALL(ARRAY['mock','sandbox','live','unconfigured','manual']) THEN NEW."providerMode" := 'unconfigured'; END IF;
  IF NEW.operation <> ALL(ARRAY['campaign.ai_draft','checkout.session.expire','configuration-check','connection.test','eligibility.check','payment.link','payment.request','payment.success.workflow_fanout','refund.create','test-connection','test-payment-link','webhook.dispute','webhook.late_settlement','webhook.payment','webhook.refund','webhook.refund_lifecycle']) THEN NEW.operation := 'configuration-check'; END IF;
  IF NEW.status <> ALL(ARRAY['success','error','failed','pending','not_configured','configured','simulated','blocked_non_mutating','reconciliation_required','superseded']) THEN NEW.status := 'error'; END IF;
  NEW."requestSummary" := app_minimize_integration_summary(NEW."requestSummary");
  NEW."responseSummary" := app_minimize_integration_summary(NEW."responseSummary");
  IF NEW."errorMessage" IS NOT NULL THEN
    IF NEW."errorMessage" !~ '^[A-Z][A-Z0-9_]{0,79}$' THEN NEW."errorMessage" := 'INTEGRATION_ERROR'; END IF;
  END IF;
  RETURN NEW;
END $$;

UPDATE "IntegrationRunLog" SET status = 'failed', "errorMessage" = 'LEGACY_CORRELATION_REDACTED'
WHERE operation = 'payment.success.workflow_fanout' AND status = 'pending';

UPDATE "IntegrationRunLog" SET
  provider = CASE WHEN provider=ANY(ARRAY['stripe','internal-workflow','stedi','mock','availity','pverify','optum','square','authorize_net','clover','paypal','twilio','twilio_sms','retell','openai','ollama','claude','whatsapp','whatsapp-business','whatsapp_business','sendgrid','sendgrid_smtp','google_business_profile','meta','facebook_meta']) THEN provider ELSE 'redacted' END,
  "providerMode" = CASE WHEN "providerMode"=ANY(ARRAY['mock','sandbox','live','unconfigured','manual']) THEN "providerMode" ELSE 'unconfigured' END,
  operation = CASE WHEN operation=ANY(ARRAY['campaign.ai_draft','checkout.session.expire','configuration-check','connection.test','eligibility.check','payment.link','payment.request','payment.success.workflow_fanout','refund.create','test-connection','test-payment-link','webhook.dispute','webhook.late_settlement','webhook.payment','webhook.refund','webhook.refund_lifecycle']) THEN operation ELSE 'configuration-check' END,
  status = CASE WHEN status=ANY(ARRAY['success','error','failed','pending','not_configured','configured','simulated','blocked_non_mutating','reconciliation_required','superseded']) THEN status ELSE 'error' END,
  "requestSummary" = app_minimize_integration_summary("requestSummary"),
  "responseSummary" = app_minimize_integration_summary("responseSummary"),
  "errorMessage" = CASE WHEN "errorMessage" IS NULL THEN NULL ELSE 'LEGACY_INTEGRATION_ERROR_REDACTED' END;

CREATE TRIGGER integration_run_log_minimized
  BEFORE INSERT OR UPDATE
  ON "IntegrationRunLog" FOR EACH ROW EXECUTE FUNCTION app_guard_integration_run_log();

ALTER TABLE "InventoryItem" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "InventoryItem" FORCE ROW LEVEL SECURITY;

ALTER TABLE "InventoryCreationReceipt" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "InventoryCreationReceipt" FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_c7c40a62db32_select ON "InventoryCreationReceipt" FOR SELECT TO app_rls
  USING (app_rls_tenant_allowed("tenantId"));

ALTER TABLE "InventoryCutoverState" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "InventoryCutoverState" FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_798b2dae2058_select ON "InventoryCutoverState" FOR SELECT TO app_rls USING (app_rls_tenant_allowed("tenantId"));

ALTER TABLE "IntegrationRunLog" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "IntegrationRunLog" FORCE ROW LEVEL SECURITY;

-- Default privileges do not retroactively cover this migration's new table.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rls') THEN
    GRANT SELECT ON "InventoryCreationReceipt", "InventoryCutoverState" TO app_rls;
    REVOKE INSERT, UPDATE, DELETE ON "InventoryCreationReceipt", "InventoryCutoverState" FROM app_rls;
    REVOKE INSERT, UPDATE, DELETE ON "InventoryItem" FROM app_rls;
  END IF;
END $$;

REVOKE ALL ON FUNCTION app_inventory_receipt_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_minimize_integration_summary(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_guard_integration_run_log() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_inventory_manage_allowed(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_inventory_branch_permission_allowed(uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_inventory_permission_allowed(uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_guard_inventory_item_runtime_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_create_inventory_epoch2(uuid,uuid,text,text,integer,text,integer,date,numeric,integer,text,text,text,text,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_update_inventory_stock(uuid,uuid,uuid,integer,integer,integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_bind_legacy_inventory_receipt(uuid,uuid,uuid,text,text,text,integer,date,numeric,integer,text,text,text,text,boolean,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_activate_inventory_epoch2(uuid,uuid,text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rls') THEN
    GRANT EXECUTE ON FUNCTION app_create_inventory_epoch2(uuid,uuid,text,text,integer,text,integer,date,numeric,integer,text,text,text,text,boolean) TO app_rls;
    GRANT EXECUTE ON FUNCTION app_update_inventory_stock(uuid,uuid,uuid,integer,integer,integer,integer) TO app_rls;
    GRANT EXECUTE ON FUNCTION app_bind_legacy_inventory_receipt(uuid,uuid,uuid,text,text,text,integer,date,numeric,integer,text,text,text,text,boolean,text,text) TO app_rls;
    GRANT EXECUTE ON FUNCTION app_activate_inventory_epoch2(uuid,uuid,text) TO app_rls;
  END IF;
END $$;
