-- Standardize the migration-owner-only recovery receipts used when the
-- unchanged 20260730143000 receptionist destination migration fails closed on
-- legacy canonical-phone ambiguity. The recovery CLI may have created these
-- exact objects before the DBA resolves that failed attempt as rolled back.

DO $preflight$
DECLARE
  object_count integer;
  column_signature text[];
  constraint_signature text[];
  trigger_signature text[];
  function_signature text;
BEGIN
  SELECT (to_regclass('public."_carecommand_receptionist_destination_reconciliation_run"') IS NOT NULL)::integer
       + (to_regclass('public."_carecommand_receptionist_destination_reconciliation_row"') IS NOT NULL)::integer
       + (to_regprocedure('public.app_reject_receptionist_destination_receipt_mutation()') IS NOT NULL)::integer
    INTO object_count;
  IF object_count NOT IN (0,3) THEN
    RAISE EXCEPTION 'receptionist_destination_receipt_objects_partial_or_malformed';
  END IF;
  IF object_count = 3 THEN
    IF EXISTS (
      SELECT 1 FROM pg_class c WHERE c.oid IN (
        'public."_carecommand_receptionist_destination_reconciliation_run"'::regclass,
        'public."_carecommand_receptionist_destination_reconciliation_row"'::regclass
      ) AND (c.relkind <> 'r' OR c.relowner <> current_user::regrole)
    ) THEN RAISE EXCEPTION 'receptionist_destination_receipt_preexisting_owner_or_kind_invalid'; END IF;

    SELECT array_agg(a.attname || ':' || format_type(a.atttypid,a.atttypmod) || ':' || a.attnotnull::text
      || ':' || coalesce(pg_get_expr(d.adbin,d.adrelid),'') ORDER BY a.attnum)
    INTO column_signature FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid='public."_carecommand_receptionist_destination_reconciliation_run"'::regclass
      AND a.attnum>0 AND NOT a.attisdropped;
    IF column_signature <> ARRAY[
      'id:uuid:true:','planSha256:text:true:','backupMetadataSha256:text:true:',
      'backupArtifactSha256:text:true:','collisionGroupCount:integer:true:',
      'ambiguousRowCount:integer:true:','rowReceiptSetSha256:text:true:',
      'receiptSha256:text:true:','completedAt:timestamp with time zone:true:clock_timestamp()'
    ] THEN RAISE EXCEPTION 'receptionist_destination_preexisting_run_columns_invalid'; END IF;

    SELECT array_agg(a.attname || ':' || format_type(a.atttypid,a.atttypmod) || ':' || a.attnotnull::text
      || ':' || coalesce(pg_get_expr(d.adbin,d.adrelid),'') ORDER BY a.attnum)
    INTO column_signature FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid='public."_carecommand_receptionist_destination_reconciliation_row"'::regclass
      AND a.attnum>0 AND NOT a.attisdropped;
    IF column_signature <> ARRAY[
      'runId:uuid:true:','clinicId:uuid:true:','tenantId:uuid:true:',
      'canonicalPhoneSha256:text:true:','priorActive:boolean:true:',
      'resultingActive:boolean:true:','rowReceiptSha256:text:true:'
    ] THEN RAISE EXCEPTION 'receptionist_destination_preexisting_row_columns_invalid'; END IF;

    SELECT array_agg(conname || ':' || contype::text || ':'
      || regexp_replace(pg_get_constraintdef(oid,true),'\s+',' ','g') ORDER BY conname)
    INTO constraint_signature FROM pg_constraint WHERE contype <> 'n' AND conrelid IN (
      'public."_carecommand_receptionist_destination_reconciliation_run"'::regclass,
      'public."_carecommand_receptionist_destination_reconciliation_row"'::regclass
    );
    IF constraint_signature <> ARRAY[
      'cc_rec_destination_row_phone_sha_check:c:CHECK ("canonicalPhoneSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_row_pkey:p:PRIMARY KEY ("runId", "clinicId")',
      'cc_rec_destination_row_prior_check:c:CHECK ("priorActive")',
      'cc_rec_destination_row_receipt_sha_check:c:CHECK ("rowReceiptSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_row_result_check:c:CHECK (NOT "resultingActive")',
      'cc_rec_destination_row_run_fkey:f:FOREIGN KEY ("runId") REFERENCES _carecommand_receptionist_destination_reconciliation_run(id) ON DELETE RESTRICT',
      'cc_rec_destination_run_artifact_sha_check:c:CHECK ("backupArtifactSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_run_group_count_check:c:CHECK ("collisionGroupCount" >= 0)',
      'cc_rec_destination_run_metadata_sha_check:c:CHECK ("backupMetadataSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_run_pkey:p:PRIMARY KEY (id)',
      'cc_rec_destination_run_plan_key:u:UNIQUE ("planSha256")',
      'cc_rec_destination_run_plan_sha_check:c:CHECK ("planSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_run_receipt_sha_check:c:CHECK ("receiptSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_run_row_count_check:c:CHECK ("ambiguousRowCount" > 0)',
      'cc_rec_destination_run_set_sha_check:c:CHECK ("rowReceiptSetSha256" ~ ''^[0-9a-f]{64}$''::text)'
    ] THEN RAISE EXCEPTION 'receptionist_destination_preexisting_constraints_invalid'; END IF;

    SELECT array_agg(c.relname || ':' || t.tgname || ':' || t.tgenabled::text || ':' || p.proname || ':'
      || regexp_replace(pg_get_triggerdef(t.oid,true),'\s+',' ','g') ORDER BY c.relname)
    INTO trigger_signature FROM pg_trigger t
    JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE NOT t.tgisinternal AND c.oid IN (
      'public."_carecommand_receptionist_destination_reconciliation_run"'::regclass,
      'public."_carecommand_receptionist_destination_reconciliation_row"'::regclass
    );
    IF trigger_signature <> ARRAY[
      '_carecommand_receptionist_destination_reconciliation_row:trg_receptionist_destination_row_immutable:O:app_reject_receptionist_destination_receipt_mutation:CREATE TRIGGER trg_receptionist_destination_row_immutable BEFORE DELETE OR UPDATE ON _carecommand_receptionist_destination_reconciliation_row FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()',
      '_carecommand_receptionist_destination_reconciliation_run:trg_receptionist_destination_run_immutable:O:app_reject_receptionist_destination_receipt_mutation:CREATE TRIGGER trg_receptionist_destination_run_immutable BEFORE DELETE OR UPDATE ON _carecommand_receptionist_destination_reconciliation_run FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()'
    ] THEN RAISE EXCEPTION 'receptionist_destination_preexisting_triggers_invalid'; END IF;

    SELECT (p.proowner=current_user::regrole)::text || ':' || l.lanname || ':' || p.prosecdef::text || ':'
      || regexp_replace(p.prosrc,'\s+','','g') INTO function_signature
    FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
    WHERE p.oid='public.app_reject_receptionist_destination_receipt_mutation()'::regprocedure;
    IF function_signature <> 'true:plpgsql:false:BEGINRAISEEXCEPTION''receptionist_destination_reconciliation_receipt_is_immutable''USINGERRCODE=''55000'';END' THEN
      RAISE EXCEPTION 'receptionist_destination_preexisting_function_invalid';
    END IF;
  END IF;
END
$preflight$;

CREATE TABLE IF NOT EXISTS "_carecommand_receptionist_destination_reconciliation_run" (
  id uuid CONSTRAINT cc_rec_destination_run_pkey PRIMARY KEY,
  "planSha256" text NOT NULL CONSTRAINT cc_rec_destination_run_plan_key UNIQUE
    CONSTRAINT cc_rec_destination_run_plan_sha_check CHECK ("planSha256" ~ '^[0-9a-f]{64}$'),
  "backupMetadataSha256" text NOT NULL CONSTRAINT cc_rec_destination_run_metadata_sha_check CHECK ("backupMetadataSha256" ~ '^[0-9a-f]{64}$'),
  "backupArtifactSha256" text NOT NULL CONSTRAINT cc_rec_destination_run_artifact_sha_check CHECK ("backupArtifactSha256" ~ '^[0-9a-f]{64}$'),
  "collisionGroupCount" integer NOT NULL CONSTRAINT cc_rec_destination_run_group_count_check CHECK ("collisionGroupCount" >= 0),
  "ambiguousRowCount" integer NOT NULL CONSTRAINT cc_rec_destination_run_row_count_check CHECK ("ambiguousRowCount" > 0),
  "rowReceiptSetSha256" text NOT NULL CONSTRAINT cc_rec_destination_run_set_sha_check CHECK ("rowReceiptSetSha256" ~ '^[0-9a-f]{64}$'),
  "receiptSha256" text NOT NULL CONSTRAINT cc_rec_destination_run_receipt_sha_check CHECK ("receiptSha256" ~ '^[0-9a-f]{64}$'),
  "completedAt" timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS "_carecommand_receptionist_destination_reconciliation_row" (
  "runId" uuid NOT NULL CONSTRAINT cc_rec_destination_row_run_fkey
    REFERENCES "_carecommand_receptionist_destination_reconciliation_run"(id) ON DELETE RESTRICT,
  "clinicId" uuid NOT NULL,
  "tenantId" uuid NOT NULL,
  "canonicalPhoneSha256" text NOT NULL CONSTRAINT cc_rec_destination_row_phone_sha_check CHECK ("canonicalPhoneSha256" ~ '^[0-9a-f]{64}$'),
  "priorActive" boolean NOT NULL CONSTRAINT cc_rec_destination_row_prior_check CHECK ("priorActive"),
  "resultingActive" boolean NOT NULL CONSTRAINT cc_rec_destination_row_result_check CHECK (NOT "resultingActive"),
  "rowReceiptSha256" text NOT NULL CONSTRAINT cc_rec_destination_row_receipt_sha_check CHECK ("rowReceiptSha256" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT cc_rec_destination_row_pkey PRIMARY KEY ("runId","clinicId")
);

CREATE OR REPLACE FUNCTION app_reject_receptionist_destination_receipt_mutation()
RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  RAISE EXCEPTION 'receptionist_destination_reconciliation_receipt_is_immutable' USING ERRCODE='55000';
END
$body$;

DROP TRIGGER IF EXISTS trg_receptionist_destination_run_immutable
  ON "_carecommand_receptionist_destination_reconciliation_run";
CREATE TRIGGER trg_receptionist_destination_run_immutable
  BEFORE UPDATE OR DELETE ON "_carecommand_receptionist_destination_reconciliation_run"
  FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation();

DROP TRIGGER IF EXISTS trg_receptionist_destination_row_immutable
  ON "_carecommand_receptionist_destination_reconciliation_row";
CREATE TRIGGER trg_receptionist_destination_row_immutable
  BEFORE UPDATE OR DELETE ON "_carecommand_receptionist_destination_reconciliation_row"
  FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation();

REVOKE ALL ON TABLE "_carecommand_receptionist_destination_reconciliation_run" FROM PUBLIC;
REVOKE ALL ON TABLE "_carecommand_receptionist_destination_reconciliation_row" FROM PUBLIC;
REVOKE ALL ON FUNCTION app_reject_receptionist_destination_receipt_mutation() FROM PUBLIC;

DO $roles$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rls') THEN
    REVOKE ALL ON TABLE "_carecommand_receptionist_destination_reconciliation_run" FROM app_rls;
    REVOKE ALL ON TABLE "_carecommand_receptionist_destination_reconciliation_row" FROM app_rls;
    REVOKE ALL ON FUNCTION app_reject_receptionist_destination_receipt_mutation() FROM app_rls;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_platform') THEN
    REVOKE ALL ON TABLE "_carecommand_receptionist_destination_reconciliation_run" FROM app_platform;
    REVOKE ALL ON TABLE "_carecommand_receptionist_destination_reconciliation_row" FROM app_platform;
    REVOKE ALL ON FUNCTION app_reject_receptionist_destination_receipt_mutation() FROM app_platform;
  END IF;
END
$roles$;

DO $shape$
DECLARE
  column_signature text[];
  constraint_signature text[];
  trigger_signature text[];
  function_signature text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_class c
    WHERE c.oid IN (
      'public."_carecommand_receptionist_destination_reconciliation_run"'::regclass,
      'public."_carecommand_receptionist_destination_reconciliation_row"'::regclass
    ) AND (c.relkind <> 'r' OR c.relowner <> current_user::regrole)
  ) THEN
    RAISE EXCEPTION 'receptionist_destination_receipt_table_owner_or_kind_invalid';
  END IF;

  SELECT array_agg(a.attname || ':' || format_type(a.atttypid,a.atttypmod) || ':' || a.attnotnull::text
    || ':' || coalesce(pg_get_expr(d.adbin,d.adrelid),'') ORDER BY a.attnum)
  INTO column_signature
  FROM pg_attribute a
  LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
  WHERE a.attrelid='public."_carecommand_receptionist_destination_reconciliation_run"'::regclass
    AND a.attnum>0 AND NOT a.attisdropped;
  IF column_signature <> ARRAY[
    'id:uuid:true:','planSha256:text:true:','backupMetadataSha256:text:true:',
    'backupArtifactSha256:text:true:','collisionGroupCount:integer:true:',
    'ambiguousRowCount:integer:true:','rowReceiptSetSha256:text:true:',
    'receiptSha256:text:true:','completedAt:timestamp with time zone:true:clock_timestamp()'
  ] THEN RAISE EXCEPTION 'receptionist_destination_run_receipt_columns_invalid'; END IF;

  SELECT array_agg(a.attname || ':' || format_type(a.atttypid,a.atttypmod) || ':' || a.attnotnull::text
    || ':' || coalesce(pg_get_expr(d.adbin,d.adrelid),'') ORDER BY a.attnum)
  INTO column_signature
  FROM pg_attribute a
  LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
  WHERE a.attrelid='public."_carecommand_receptionist_destination_reconciliation_row"'::regclass
    AND a.attnum>0 AND NOT a.attisdropped;
  IF column_signature <> ARRAY[
    'runId:uuid:true:','clinicId:uuid:true:','tenantId:uuid:true:',
    'canonicalPhoneSha256:text:true:','priorActive:boolean:true:',
    'resultingActive:boolean:true:','rowReceiptSha256:text:true:'
  ] THEN RAISE EXCEPTION 'receptionist_destination_row_receipt_columns_invalid'; END IF;

  SELECT array_agg(conname || ':' || contype::text || ':'
    || regexp_replace(pg_get_constraintdef(oid,true),'\s+',' ','g') ORDER BY conname) INTO constraint_signature
  FROM pg_constraint WHERE contype <> 'n' AND conrelid IN (
    'public."_carecommand_receptionist_destination_reconciliation_run"'::regclass,
    'public."_carecommand_receptionist_destination_reconciliation_row"'::regclass
  );
  IF constraint_signature <> ARRAY[
    'cc_rec_destination_row_phone_sha_check:c:CHECK ("canonicalPhoneSha256" ~ ''^[0-9a-f]{64}$''::text)',
    'cc_rec_destination_row_pkey:p:PRIMARY KEY ("runId", "clinicId")',
    'cc_rec_destination_row_prior_check:c:CHECK ("priorActive")',
    'cc_rec_destination_row_receipt_sha_check:c:CHECK ("rowReceiptSha256" ~ ''^[0-9a-f]{64}$''::text)',
    'cc_rec_destination_row_result_check:c:CHECK (NOT "resultingActive")',
    'cc_rec_destination_row_run_fkey:f:FOREIGN KEY ("runId") REFERENCES _carecommand_receptionist_destination_reconciliation_run(id) ON DELETE RESTRICT',
    'cc_rec_destination_run_artifact_sha_check:c:CHECK ("backupArtifactSha256" ~ ''^[0-9a-f]{64}$''::text)',
    'cc_rec_destination_run_group_count_check:c:CHECK ("collisionGroupCount" >= 0)',
    'cc_rec_destination_run_metadata_sha_check:c:CHECK ("backupMetadataSha256" ~ ''^[0-9a-f]{64}$''::text)',
    'cc_rec_destination_run_pkey:p:PRIMARY KEY (id)',
    'cc_rec_destination_run_plan_key:u:UNIQUE ("planSha256")',
    'cc_rec_destination_run_plan_sha_check:c:CHECK ("planSha256" ~ ''^[0-9a-f]{64}$''::text)',
    'cc_rec_destination_run_receipt_sha_check:c:CHECK ("receiptSha256" ~ ''^[0-9a-f]{64}$''::text)',
    'cc_rec_destination_run_row_count_check:c:CHECK ("ambiguousRowCount" > 0)',
    'cc_rec_destination_run_set_sha_check:c:CHECK ("rowReceiptSetSha256" ~ ''^[0-9a-f]{64}$''::text)'
  ] THEN RAISE EXCEPTION 'receptionist_destination_receipt_constraints_invalid'; END IF;

  SELECT array_agg(c.relname || ':' || t.tgname || ':' || t.tgenabled::text || ':' || p.proname || ':'
    || regexp_replace(pg_get_triggerdef(t.oid,true),'\s+',' ','g') ORDER BY c.relname)
  INTO trigger_signature
  FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
  WHERE NOT t.tgisinternal AND c.oid IN (
    'public."_carecommand_receptionist_destination_reconciliation_run"'::regclass,
    'public."_carecommand_receptionist_destination_reconciliation_row"'::regclass
  );
  IF trigger_signature <> ARRAY[
    '_carecommand_receptionist_destination_reconciliation_row:trg_receptionist_destination_row_immutable:O:app_reject_receptionist_destination_receipt_mutation:CREATE TRIGGER trg_receptionist_destination_row_immutable BEFORE DELETE OR UPDATE ON _carecommand_receptionist_destination_reconciliation_row FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()',
    '_carecommand_receptionist_destination_reconciliation_run:trg_receptionist_destination_run_immutable:O:app_reject_receptionist_destination_receipt_mutation:CREATE TRIGGER trg_receptionist_destination_run_immutable BEFORE DELETE OR UPDATE ON _carecommand_receptionist_destination_reconciliation_run FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()'
  ] THEN RAISE EXCEPTION 'receptionist_destination_receipt_triggers_invalid'; END IF;

  SELECT (p.proowner=current_user::regrole)::text || ':' || l.lanname || ':' || p.prosecdef::text || ':'
    || regexp_replace(p.prosrc,'\s+','','g') INTO function_signature
  FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
  WHERE p.oid='public.app_reject_receptionist_destination_receipt_mutation()'::regprocedure;
  IF function_signature <> 'true:plpgsql:false:BEGINRAISEEXCEPTION''receptionist_destination_reconciliation_receipt_is_immutable''USINGERRCODE=''55000'';END' THEN
    RAISE EXCEPTION 'receptionist_destination_receipt_function_invalid';
  END IF;
END
$shape$;
