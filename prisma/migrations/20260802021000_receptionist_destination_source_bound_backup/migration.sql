-- Source-bound destination recovery evidence. A recovery-owned binding is
-- included in an exact-target custom dump; the CLI restores and verifies that
-- dump before sealing the immutable backup-verification receipt.

DO $preflight$
DECLARE control_count integer; signature text[]; guard_hash text;
BEGIN
  SELECT (to_regclass('public."_carecommand_receptionist_destination_backup_binding"') IS NOT NULL)::integer
       + (to_regclass('public."_carecommand_receptionist_destination_backup_verification"') IS NOT NULL)::integer
       + (to_regclass('public."_carecommand_receptionist_destination_invalid_repair_authority"') IS NOT NULL)::integer
       + (to_regprocedure('public.app_guard_receptionist_destination_recovery_epoch()') IS NOT NULL)::integer
       + (EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='trg_receptionist_destination_recovery_epoch'
           AND tgrelid=to_regclass('public."ReceptionistClinic"')))::integer INTO control_count;
  IF control_count NOT IN (0,5) THEN RAISE EXCEPTION 'receptionist_destination_source_backup_objects_partial'; END IF;
  IF control_count=5 THEN
    IF EXISTS (SELECT 1 FROM pg_class WHERE oid IN (
      'public."_carecommand_receptionist_destination_reconciliation_run"'::regclass,
      'public."_carecommand_receptionist_destination_reconciliation_row"'::regclass,
      'public."_carecommand_receptionist_destination_backup_binding"'::regclass,
      'public."_carecommand_receptionist_destination_backup_verification"'::regclass,
      'public."_carecommand_receptionist_destination_invalid_repair_authority"'::regclass
    ) AND (relkind<>'r' OR relowner<>current_user::regrole)) THEN
      RAISE EXCEPTION 'receptionist_destination_source_backup_owner_or_kind_invalid';
    END IF;

    SELECT array_agg(attname||':'||format_type(atttypid,atttypmod)||':'||attnotnull::text||':'
      ||coalesce(pg_get_expr(d.adbin,d.adrelid),'') ORDER BY attnum) INTO signature
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE attrelid='public."_carecommand_receptionist_destination_backup_binding"'::regclass AND attnum>0 AND NOT attisdropped;
    IF signature<>ARRAY['planSha256:text:true:','bindingSha256:text:true:','nonceSha256:text:true:',
      'targetDatabaseSha256:text:true:','migrationAttemptSetSha256:text:true:','invalidFixesSha256:text:true:',
      'hazardAttemptCount:integer:true:','planRowCount:integer:true:','createdAt:timestamp with time zone:true:',
      'expiresAt:timestamp with time zone:true:'] THEN RAISE EXCEPTION 'receptionist_destination_source_backup_columns_invalid'; END IF;
    SELECT array_agg(attname||':'||format_type(atttypid,atttypmod)||':'||attnotnull::text||':'
      ||coalesce(pg_get_expr(d.adbin,d.adrelid),'') ORDER BY attnum) INTO signature
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE attrelid='public."_carecommand_receptionist_destination_backup_verification"'::regclass AND attnum>0 AND NOT attisdropped;
    IF signature<>ARRAY['planSha256:text:true:','bindingSha256:text:true:','artifactSha256:text:true:',
      'targetDatabaseSha256:text:true:','restoreDatabaseSha256:text:true:','migrationAttemptSetSha256:text:true:',
      'invalidFixesSha256:text:true:','hazardAttemptCount:integer:true:','planRowCount:integer:true:',
      'verifiedAt:timestamp with time zone:true:','expiresAt:timestamp with time zone:true:',
      'verificationReceiptSha256:text:true:'] THEN RAISE EXCEPTION 'receptionist_destination_source_backup_columns_invalid'; END IF;
    SELECT array_agg(attname||':'||format_type(atttypid,atttypmod)||':'||attnotnull::text||':'
      ||coalesce(pg_get_expr(d.adbin,d.adrelid),'') ORDER BY attnum) INTO signature
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE attrelid='public."_carecommand_receptionist_destination_invalid_repair_authority"'::regclass AND attnum>0 AND NOT attisdropped;
    IF signature<>ARRAY['bindingSha256:text:true:','clinicId:uuid:true:','tenantId:uuid:true:',
      'sourcePhoneHmac:text:true:','resultingPhoneHmac:text:true:','priorActive:boolean:true:',
      'resultingActive:boolean:true:','repairAuthorityHmac:text:true:'] THEN
      RAISE EXCEPTION 'receptionist_destination_source_backup_columns_invalid'; END IF;

    SELECT array_agg(conname||':'||contype::text||':'||regexp_replace(pg_get_constraintdef(oid,true),'\s+',' ','g') ORDER BY conname)
      INTO signature FROM pg_constraint WHERE contype <> 'n' AND conrelid IN (
        'public."_carecommand_receptionist_destination_backup_binding"'::regclass,
        'public."_carecommand_receptionist_destination_backup_verification"'::regclass,
        'public."_carecommand_receptionist_destination_invalid_repair_authority"'::regclass);
    IF signature<>ARRAY[
      'cc_rec_destination_backup_artifact_sha_check:c:CHECK ("artifactSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_backup_attempt_count_check:c:CHECK ("hazardAttemptCount" > 0)',
      'cc_rec_destination_backup_attempt_sha_check:c:CHECK ("migrationAttemptSetSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_backup_binding_fkey:f:FOREIGN KEY ("bindingSha256") REFERENCES _carecommand_receptionist_destination_backup_binding("bindingSha256") ON DELETE RESTRICT',
      'cc_rec_destination_backup_binding_sha_check:c:CHECK ("bindingSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_backup_fixes_sha_check:c:CHECK ("invalidFixesSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_backup_pkey:p:PRIMARY KEY ("bindingSha256")',
      'cc_rec_destination_backup_plan_sha_check:c:CHECK ("planSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_backup_receipt_sha_check:c:CHECK ("verificationReceiptSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_backup_restore_sha_check:c:CHECK ("restoreDatabaseSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_backup_row_count_check:c:CHECK ("planRowCount" > 0)',
      'cc_rec_destination_backup_target_sha_check:c:CHECK ("targetDatabaseSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_backup_time_check:c:CHECK ("verifiedAt" <= "expiresAt")',
      'cc_rec_destination_binding_attempt_count_check:c:CHECK ("hazardAttemptCount" > 0)',
      'cc_rec_destination_binding_attempt_sha_check:c:CHECK ("migrationAttemptSetSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_binding_database_sha_check:c:CHECK ("targetDatabaseSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_binding_fixes_sha_check:c:CHECK ("invalidFixesSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_binding_nonce_sha_check:c:CHECK ("nonceSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_binding_pkey:p:PRIMARY KEY ("bindingSha256")',
      'cc_rec_destination_binding_plan_sha_check:c:CHECK ("planSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_binding_receipt_sha_check:c:CHECK ("bindingSha256" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_binding_row_count_check:c:CHECK ("planRowCount" > 0)',
      'cc_rec_destination_binding_time_check:c:CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= ("createdAt" + ''02:00:00''::interval))',
      'cc_rec_destination_invalid_authority_hmac_check:c:CHECK ("repairAuthorityHmac" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_invalid_binding_fkey:f:FOREIGN KEY ("bindingSha256") REFERENCES _carecommand_receptionist_destination_backup_binding("bindingSha256") ON DELETE RESTRICT',
      'cc_rec_destination_invalid_inactive_check:c:CHECK (NOT "resultingActive")',
      'cc_rec_destination_invalid_pkey:p:PRIMARY KEY ("bindingSha256", "clinicId")',
      'cc_rec_destination_invalid_result_hmac_check:c:CHECK ("resultingPhoneHmac" ~ ''^[0-9a-f]{64}$''::text)',
      'cc_rec_destination_invalid_source_hmac_check:c:CHECK ("sourcePhoneHmac" ~ ''^[0-9a-f]{64}$''::text)'
    ] THEN RAISE EXCEPTION 'receptionist_destination_source_backup_constraints_invalid'; END IF;

    SELECT array_agg(c.relname||':'||t.tgname||':'||t.tgenabled::text||':'||p.proname||':'
      ||regexp_replace(pg_get_triggerdef(t.oid,true),'\s+',' ','g') ORDER BY c.relname) INTO signature
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE NOT t.tgisinternal AND c.oid IN (
      'public."_carecommand_receptionist_destination_backup_binding"'::regclass,
      'public."_carecommand_receptionist_destination_backup_verification"'::regclass,
      'public."_carecommand_receptionist_destination_invalid_repair_authority"'::regclass);
    IF signature<>ARRAY[
      '_carecommand_receptionist_destination_backup_binding:trg_receptionist_destination_binding_immutable:O:app_reject_receptionist_destination_receipt_mutation:CREATE TRIGGER trg_receptionist_destination_binding_immutable BEFORE DELETE OR UPDATE ON _carecommand_receptionist_destination_backup_binding FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()',
      '_carecommand_receptionist_destination_backup_verification:trg_receptionist_destination_backup_immutable:O:app_reject_receptionist_destination_receipt_mutation:CREATE TRIGGER trg_receptionist_destination_backup_immutable BEFORE DELETE OR UPDATE ON _carecommand_receptionist_destination_backup_verification FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()',
      '_carecommand_receptionist_destination_invalid_repair_authority:trg_receptionist_destination_invalid_authority_immutable:O:app_reject_receptionist_destination_receipt_mutation:CREATE TRIGGER trg_receptionist_destination_invalid_authority_immutable BEFORE DELETE OR UPDATE ON _carecommand_receptionist_destination_invalid_repair_authority FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation()'
    ] THEN RAISE EXCEPTION 'receptionist_destination_source_backup_triggers_invalid'; END IF;
    SELECT encode(digest(regexp_replace(p.prosrc,'\s+','','g'),'sha256'),'hex') INTO guard_hash FROM pg_proc p
      JOIN pg_language l ON l.oid=p.prolang WHERE p.oid='public.app_guard_receptionist_destination_recovery_epoch()'::regprocedure
        AND p.proowner=current_user::regrole AND l.lanname='plpgsql' AND NOT p.prosecdef
        AND p.proconfig=ARRAY['search_path=pg_catalog, public'];
    IF guard_hash IS DISTINCT FROM 'a711a949edcae52b3ed2efffe661aafebec7900f2faca15107ca4accc22ef21a' THEN
      RAISE EXCEPTION 'receptionist_destination_source_backup_guard_invalid'; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE t.tgrelid='public."ReceptionistClinic"'::regclass AND t.tgname='trg_receptionist_destination_recovery_epoch'
        AND t.tgenabled='O' AND p.proname='app_guard_receptionist_destination_recovery_epoch'
        AND regexp_replace(pg_get_triggerdef(t.oid,true),'\s+',' ','g')=
          'CREATE TRIGGER trg_receptionist_destination_recovery_epoch BEFORE INSERT OR DELETE OR UPDATE OF phone, active ON "ReceptionistClinic" FOR EACH ROW EXECUTE FUNCTION app_guard_receptionist_destination_recovery_epoch()') THEN
      RAISE EXCEPTION 'receptionist_destination_source_backup_epoch_trigger_invalid'; END IF;
    IF EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
      WHERE c.oid IN ('public."_carecommand_receptionist_destination_reconciliation_run"'::regclass,
        'public."_carecommand_receptionist_destination_reconciliation_row"'::regclass,
        'public."_carecommand_receptionist_destination_backup_binding"'::regclass,
        'public."_carecommand_receptionist_destination_backup_verification"'::regclass,
        'public."_carecommand_receptionist_destination_invalid_repair_authority"'::regclass) AND a.grantee<>c.relowner)
      OR EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        WHERE p.oid IN ('public.app_reject_receptionist_destination_receipt_mutation()'::regprocedure,
          'public.app_guard_receptionist_destination_recovery_epoch()'::regprocedure) AND a.grantee<>p.proowner)
      OR EXISTS (SELECT 1 FROM pg_roles r WHERE r.oid<>current_user::regrole
        AND pg_has_role(r.oid,current_user::regrole,'USAGE')) THEN
      RAISE EXCEPTION 'receptionist_destination_source_backup_acl_invalid'; END IF;
  END IF;
END
$preflight$;

CREATE TABLE IF NOT EXISTS "_carecommand_receptionist_destination_backup_binding" (
  "planSha256" text NOT NULL CONSTRAINT cc_rec_destination_binding_plan_sha_check CHECK ("planSha256" ~ '^[0-9a-f]{64}$'),
  "bindingSha256" text CONSTRAINT cc_rec_destination_binding_pkey PRIMARY KEY
    CONSTRAINT cc_rec_destination_binding_receipt_sha_check CHECK ("bindingSha256" ~ '^[0-9a-f]{64}$'),
  "nonceSha256" text NOT NULL CONSTRAINT cc_rec_destination_binding_nonce_sha_check CHECK ("nonceSha256" ~ '^[0-9a-f]{64}$'),
  "targetDatabaseSha256" text NOT NULL CONSTRAINT cc_rec_destination_binding_database_sha_check CHECK ("targetDatabaseSha256" ~ '^[0-9a-f]{64}$'),
  "migrationAttemptSetSha256" text NOT NULL CONSTRAINT cc_rec_destination_binding_attempt_sha_check CHECK ("migrationAttemptSetSha256" ~ '^[0-9a-f]{64}$'),
  "invalidFixesSha256" text NOT NULL CONSTRAINT cc_rec_destination_binding_fixes_sha_check CHECK ("invalidFixesSha256" ~ '^[0-9a-f]{64}$'),
  "hazardAttemptCount" integer NOT NULL CONSTRAINT cc_rec_destination_binding_attempt_count_check CHECK ("hazardAttemptCount" > 0),
  "planRowCount" integer NOT NULL CONSTRAINT cc_rec_destination_binding_row_count_check CHECK ("planRowCount" > 0),
  "createdAt" timestamptz NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  CONSTRAINT cc_rec_destination_binding_time_check CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '2 hours')
);

CREATE TABLE IF NOT EXISTS "_carecommand_receptionist_destination_backup_verification" (
  "planSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_plan_sha_check CHECK ("planSha256" ~ '^[0-9a-f]{64}$'),
  "bindingSha256" text CONSTRAINT cc_rec_destination_backup_pkey PRIMARY KEY
    CONSTRAINT cc_rec_destination_backup_binding_fkey REFERENCES "_carecommand_receptionist_destination_backup_binding"("bindingSha256") ON DELETE RESTRICT
    CONSTRAINT cc_rec_destination_backup_binding_sha_check CHECK ("bindingSha256" ~ '^[0-9a-f]{64}$'),
  "artifactSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_artifact_sha_check CHECK ("artifactSha256" ~ '^[0-9a-f]{64}$'),
  "targetDatabaseSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_target_sha_check CHECK ("targetDatabaseSha256" ~ '^[0-9a-f]{64}$'),
  "restoreDatabaseSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_restore_sha_check CHECK ("restoreDatabaseSha256" ~ '^[0-9a-f]{64}$'),
  "migrationAttemptSetSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_attempt_sha_check CHECK ("migrationAttemptSetSha256" ~ '^[0-9a-f]{64}$'),
  "invalidFixesSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_fixes_sha_check CHECK ("invalidFixesSha256" ~ '^[0-9a-f]{64}$'),
  "hazardAttemptCount" integer NOT NULL CONSTRAINT cc_rec_destination_backup_attempt_count_check CHECK ("hazardAttemptCount" > 0),
  "planRowCount" integer NOT NULL CONSTRAINT cc_rec_destination_backup_row_count_check CHECK ("planRowCount" > 0),
  "verifiedAt" timestamptz NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "verificationReceiptSha256" text NOT NULL CONSTRAINT cc_rec_destination_backup_receipt_sha_check CHECK ("verificationReceiptSha256" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT cc_rec_destination_backup_time_check CHECK ("verifiedAt" <= "expiresAt")
);

CREATE TABLE IF NOT EXISTS "_carecommand_receptionist_destination_invalid_repair_authority" (
  "bindingSha256" text NOT NULL CONSTRAINT cc_rec_destination_invalid_binding_fkey
    REFERENCES "_carecommand_receptionist_destination_backup_binding"("bindingSha256") ON DELETE RESTRICT,
  "clinicId" uuid NOT NULL,
  "tenantId" uuid NOT NULL,
  "sourcePhoneHmac" text NOT NULL CONSTRAINT cc_rec_destination_invalid_source_hmac_check CHECK ("sourcePhoneHmac" ~ '^[0-9a-f]{64}$'),
  "resultingPhoneHmac" text NOT NULL CONSTRAINT cc_rec_destination_invalid_result_hmac_check CHECK ("resultingPhoneHmac" ~ '^[0-9a-f]{64}$'),
  "priorActive" boolean NOT NULL,
  "resultingActive" boolean NOT NULL CONSTRAINT cc_rec_destination_invalid_inactive_check CHECK (NOT "resultingActive"),
  "repairAuthorityHmac" text NOT NULL CONSTRAINT cc_rec_destination_invalid_authority_hmac_check CHECK ("repairAuthorityHmac" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT cc_rec_destination_invalid_pkey PRIMARY KEY ("bindingSha256","clinicId")
);

DROP TRIGGER IF EXISTS trg_receptionist_destination_binding_immutable ON "_carecommand_receptionist_destination_backup_binding";
CREATE TRIGGER trg_receptionist_destination_binding_immutable
  BEFORE UPDATE OR DELETE ON "_carecommand_receptionist_destination_backup_binding"
  FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation();
DROP TRIGGER IF EXISTS trg_receptionist_destination_backup_immutable ON "_carecommand_receptionist_destination_backup_verification";
CREATE TRIGGER trg_receptionist_destination_backup_immutable
  BEFORE UPDATE OR DELETE ON "_carecommand_receptionist_destination_backup_verification"
  FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation();
DROP TRIGGER IF EXISTS trg_receptionist_destination_invalid_authority_immutable ON "_carecommand_receptionist_destination_invalid_repair_authority";
CREATE TRIGGER trg_receptionist_destination_invalid_authority_immutable
  BEFORE UPDATE OR DELETE ON "_carecommand_receptionist_destination_invalid_repair_authority"
  FOR EACH ROW EXECUTE FUNCTION app_reject_receptionist_destination_receipt_mutation();

-- A historical destination-preflight failure opens a global recovery epoch.
-- No destination/activation mutation is allowed until the protected migration
-- completes, except the exact evidence-bound deactivate-all apply primitive.
CREATE OR REPLACE FUNCTION app_guard_receptionist_destination_recovery_epoch()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $guard$
DECLARE binding text; evidence_key text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name='20260730143000_receptionist_configuration_integrity'
      AND (logs LIKE '%receptionist_destination_invalid_e164%' OR logs LIKE '%receptionist_destination_duplicate_active%')
  ) OR EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name='20260730143000_receptionist_configuration_integrity'
      AND finished_at IS NOT NULL AND rolled_back_at IS NULL
  ) THEN RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END; END IF;
  IF TG_OP='UPDATE' AND to_jsonb(NEW)-'phone'=to_jsonb(OLD)-'phone'
     AND NEW.phone='+'||regexp_replace(OLD.phone,'[^0-9]','','g')
     AND NEW.phone ~ '^\+[1-9][0-9]{7,14}$'
     AND EXISTS (SELECT 1 FROM "_prisma_migrations" WHERE migration_name='20260730143000_receptionist_configuration_integrity'
       AND finished_at IS NULL AND rolled_back_at IS NULL AND logs IS NULL)
     AND EXISTS (SELECT 1 FROM "_carecommand_receptionist_destination_reconciliation_run" r
       JOIN "_carecommand_receptionist_destination_backup_verification" b ON b."planSha256"=r."planSha256"
       WHERE b."verificationReceiptSha256"=r."backupMetadataSha256"
         AND b."artifactSha256"=r."backupArtifactSha256"
         AND b."hazardAttemptCount"=(SELECT count(*) FROM "_prisma_migrations"
           WHERE migration_name='20260730143000_receptionist_configuration_integrity'
             AND (logs LIKE '%receptionist_destination_invalid_e164%' OR logs LIKE '%receptionist_destination_duplicate_active%')))
  THEN RETURN NEW; END IF;
  binding := NULLIF(current_setting('app.receptionist_destination_recovery_binding',true),'');
  evidence_key := NULLIF(current_setting('app.receptionist_destination_recovery_evidence_key',true),'');
  IF TG_OP='UPDATE' AND OLD.active AND NOT NEW.active AND NEW.phone=OLD.phone
     AND to_jsonb(NEW)-'active'-'updatedAt'=to_jsonb(OLD)-'active'-'updatedAt'
     AND binding IS NOT NULL AND EXISTS (
       SELECT 1 FROM "_carecommand_receptionist_destination_backup_verification" b
       JOIN "_carecommand_receptionist_destination_backup_binding" x USING ("bindingSha256")
       WHERE b."bindingSha256"=binding AND b."planSha256"=x."planSha256"
         AND b."targetDatabaseSha256"=x."targetDatabaseSha256"
         AND b."migrationAttemptSetSha256"=x."migrationAttemptSetSha256"
         AND b."invalidFixesSha256"=x."invalidFixesSha256"
         AND b."hazardAttemptCount"=x."hazardAttemptCount" AND b."planRowCount"=x."planRowCount"
         AND b."expiresAt"=x."expiresAt" AND b."verifiedAt"<=clock_timestamp() AND b."expiresAt">=clock_timestamp()
         AND b."hazardAttemptCount"=(SELECT count(*) FROM "_prisma_migrations"
           WHERE migration_name='20260730143000_receptionist_configuration_integrity'
             AND (logs LIKE '%receptionist_destination_invalid_e164%' OR logs LIKE '%receptionist_destination_duplicate_active%'))
     ) THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND binding IS NOT NULL AND evidence_key IS NOT NULL
     AND octet_length(evidence_key)>=32 AND NOT NEW.active
     AND NEW.phone ~ '^\+[1-9][0-9]{7,14}$'
     AND to_jsonb(NEW)-'phone'-'active'-'updatedAt'=to_jsonb(OLD)-'phone'-'active'-'updatedAt'
     AND EXISTS (
       SELECT 1 FROM "_carecommand_receptionist_destination_invalid_repair_authority" a
       JOIN "_carecommand_receptionist_destination_backup_verification" b USING ("bindingSha256")
       JOIN "_carecommand_receptionist_destination_backup_binding" x USING ("bindingSha256")
       WHERE a."bindingSha256"=binding AND a."clinicId"=OLD.id AND a."tenantId"=OLD."tenantId"
         AND a."priorActive"=OLD.active AND NOT a."resultingActive"
         AND a."sourcePhoneHmac"=encode(hmac(convert_to('carecommand.receptionist-destination:phone:v1','UTF8')||decode('00','hex')||convert_to(OLD.phone,'UTF8'),convert_to(evidence_key,'UTF8'),'sha256'),'hex')
         AND a."resultingPhoneHmac"=encode(hmac(convert_to('carecommand.receptionist-destination:phone:v1','UTF8')||decode('00','hex')||convert_to(NEW.phone,'UTF8'),convert_to(evidence_key,'UTF8'),'sha256'),'hex')
         AND a."repairAuthorityHmac"=encode(hmac(convert_to('carecommand.receptionist-destination:invalid-authority:v1','UTF8')||decode('00','hex')
           ||convert_to(a."bindingSha256",'UTF8')||decode('00','hex')||convert_to(a."clinicId"::text,'UTF8')||decode('00','hex')
           ||convert_to(a."tenantId"::text,'UTF8')||decode('00','hex')||convert_to(a."sourcePhoneHmac",'UTF8')||decode('00','hex')
           ||convert_to(a."resultingPhoneHmac",'UTF8')||decode('00','hex')||convert_to(a."priorActive"::text,'UTF8')||decode('00','hex')
           ||convert_to(a."resultingActive"::text,'UTF8'),convert_to(evidence_key,'UTF8'),'sha256'),'hex')
         AND b."planSha256"=x."planSha256" AND b."targetDatabaseSha256"=x."targetDatabaseSha256"
         AND b."migrationAttemptSetSha256"=x."migrationAttemptSetSha256"
         AND b."invalidFixesSha256"=x."invalidFixesSha256"
         AND b."hazardAttemptCount"=x."hazardAttemptCount" AND b."planRowCount"=x."planRowCount"
         AND b."expiresAt"=x."expiresAt" AND b."verifiedAt"<=clock_timestamp() AND b."expiresAt">=clock_timestamp()
         AND b."hazardAttemptCount"=(SELECT count(*) FROM "_prisma_migrations"
           WHERE migration_name='20260730143000_receptionist_configuration_integrity'
             AND (logs LIKE '%receptionist_destination_invalid_e164%' OR logs LIKE '%receptionist_destination_duplicate_active%'))
     ) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'receptionist_destination_recovery_epoch_active' USING ERRCODE='55000';
END
$guard$;
DROP TRIGGER IF EXISTS trg_receptionist_destination_recovery_epoch ON "ReceptionistClinic";
CREATE TRIGGER trg_receptionist_destination_recovery_epoch
  BEFORE INSERT OR UPDATE OF phone,active OR DELETE ON "ReceptionistClinic"
  FOR EACH ROW EXECUTE FUNCTION app_guard_receptionist_destination_recovery_epoch();

REVOKE ALL ON TABLE "_carecommand_receptionist_destination_backup_binding" FROM PUBLIC;
REVOKE ALL ON TABLE "_carecommand_receptionist_destination_backup_verification" FROM PUBLIC;
REVOKE ALL ON TABLE "_carecommand_receptionist_destination_invalid_repair_authority" FROM PUBLIC;
REVOKE ALL ON FUNCTION app_guard_receptionist_destination_recovery_epoch() FROM PUBLIC;
DO $roles$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rls') THEN
    REVOKE ALL ON TABLE "_carecommand_receptionist_destination_backup_binding" FROM app_rls;
    REVOKE ALL ON TABLE "_carecommand_receptionist_destination_backup_verification" FROM app_rls;
    REVOKE ALL ON TABLE "_carecommand_receptionist_destination_invalid_repair_authority" FROM app_rls;
    REVOKE ALL ON FUNCTION app_guard_receptionist_destination_recovery_epoch() FROM app_rls;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_platform') THEN
    REVOKE ALL ON TABLE "_carecommand_receptionist_destination_backup_binding" FROM app_platform;
    REVOKE ALL ON TABLE "_carecommand_receptionist_destination_backup_verification" FROM app_platform;
    REVOKE ALL ON TABLE "_carecommand_receptionist_destination_invalid_repair_authority" FROM app_platform;
    REVOKE ALL ON FUNCTION app_guard_receptionist_destination_recovery_epoch() FROM app_platform;
  END IF;
END $roles$;
