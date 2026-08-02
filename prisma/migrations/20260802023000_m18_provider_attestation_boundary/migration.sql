-- Provider verification evidence is intentionally separate from generic
-- IntegrationRunLog telemetry. Tenant runtime writers may log ordinary runs,
-- but cannot manufacture readiness attestations.
DO $role$
BEGIN
  -- PostgreSQL roles and their credentials are cluster-global. Reusing an
  -- otherwise safe-looking role could activate a password, certificate, or
  -- existing session owned by another database as soon as EXECUTE is granted.
  -- Never mutate that shared principal implicitly: abort before this migration
  -- creates any object or grants any privilege in the target database.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_provider_probe') THEN
    RAISE EXCEPTION 'preexisting cluster-global app_provider_probe role requires explicit DBA cleanup before migration'
      USING ERRCODE='55000',
            HINT='Verify the role is unused in every database and authentication rule, then remove it explicitly; the migration will recreate it passwordless.';
  END IF;
  -- Keep the newly owned role unable to authenticate for the entire migration.
  -- LOGIN is enabled only after every object privilege is finalized below;
  -- activation still requires the separate acknowledged rotation workflow.
  CREATE ROLE app_provider_probe NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD NULL;
  IF EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname='app_provider_probe'
      AND (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication OR rolinherit)
  ) THEN RAISE EXCEPTION 'app_provider_probe has an unsafe role posture'; END IF;
  IF EXISTS (SELECT 1 FROM pg_database WHERE datname=current_database() AND datdba=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe'))
     OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='public' AND nspowner=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe'))
     OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                WHERE n.nspname='public' AND c.relowner=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe'))
     OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
                WHERE n.nspname='public' AND p.proowner=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe'))
  THEN RAISE EXCEPTION 'app_provider_probe must not own database or public-schema objects'; END IF;
  IF has_schema_privilege('app_provider_probe','public','CREATE')
     OR EXISTS (
       SELECT 1 FROM pg_namespace n, LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) acl
       WHERE n.nspname='public' AND acl.grantee=0 AND acl.privilege_type='CREATE'
     )
  THEN RAISE EXCEPTION 'PUBLIC and app_provider_probe must not CREATE in public schema'; END IF;
END
$role$;

GRANT USAGE ON SCHEMA public TO app_provider_probe;
REVOKE app_provider_probe FROM app_rls;
REVOKE app_provider_probe FROM app_platform;
REVOKE app_rls FROM app_provider_probe;
REVOKE app_platform FROM app_provider_probe;
DO $membership$
DECLARE probe_oid oid := (SELECT oid FROM pg_roles WHERE rolname='app_provider_probe');
BEGIN
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid=probe_oid OR member=probe_oid) THEN
    RAISE EXCEPTION 'app_provider_probe must have no inbound or outbound role memberships';
  END IF;
END
$membership$;

CREATE TABLE "IntegrationVerificationAttestation" (
  id UUID NOT NULL,
  sequence BIGSERIAL NOT NULL,
  "tenantId" UUID NOT NULL,
  "branchId" UUID,
  provider TEXT NOT NULL,
  "providerMode" TEXT NOT NULL,
  operation TEXT NOT NULL,
  status TEXT NOT NULL,
  "pendingAttestationId" UUID,
  "providerContacted" BOOLEAN NOT NULL,
  verified BOOLEAN NOT NULL,
  "configurationFingerprint" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "IntegrationVerificationAttestation_pkey" PRIMARY KEY (id),
  CONSTRAINT "IntegrationVerificationAttestation_sequence_key" UNIQUE (sequence),
  CONSTRAINT "IntegrationVerificationAttestation_provider_valid" CHECK (provider=ANY(ARRAY['stripe','stedi','square','authorize_net','twilio','retell','sendgrid','whatsapp_business','google_business_profile','meta','ollama','openai','claude'])),
  CONSTRAINT "IntegrationVerificationAttestation_mode_valid" CHECK ("providerMode" IN ('sandbox','live')),
  CONSTRAINT "IntegrationVerificationAttestation_operation_valid" CHECK (operation='test-connection'),
  CONSTRAINT "IntegrationVerificationAttestation_status_valid" CHECK (status IN ('pending','success','error')),
  CONSTRAINT "IntegrationVerificationAttestation_evidence_valid" CHECK (
    (status='pending' AND "pendingAttestationId" IS NULL AND NOT "providerContacted" AND NOT verified)
    OR (status='success' AND "pendingAttestationId" IS NOT NULL AND "providerContacted" AND verified)
    OR (status='error' AND "pendingAttestationId" IS NOT NULL AND NOT verified)
  ),
  CONSTRAINT "IntegrationVerificationAttestation_fingerprint_valid" CHECK ("configurationFingerprint" ~ '^v[1-9][0-9]{0,5}:[0-9a-f]{64}$')
);

ALTER TABLE "IntegrationVerificationAttestation" ADD CONSTRAINT "IntegrationVerificationAttestation_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"(id) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "IntegrationVerificationAttestation" ADD CONSTRAINT "IntegrationVerificationAttestation_tenantId_branchId_fkey"
  FOREIGN KEY ("tenantId","branchId") REFERENCES "Branch"("tenantId",id) ON DELETE SET NULL ("branchId") ON UPDATE RESTRICT;
ALTER TABLE "IntegrationVerificationAttestation" ADD CONSTRAINT "IntegrationVerificationAttestation_pendingAttestationId_fkey"
  FOREIGN KEY ("pendingAttestationId") REFERENCES "IntegrationVerificationAttestation"(id) ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "IntegrationVerificationAttestation_lookup_idx"
  ON "IntegrationVerificationAttestation"("tenantId",provider,"providerMode",operation,sequence DESC);
CREATE INDEX "IntegrationVerificationAttestation_pendingAttestationId_idx"
  ON "IntegrationVerificationAttestation"("pendingAttestationId");

CREATE FUNCTION app_provider_attestation_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- The composite branch FK deliberately preserves tenant evidence while a
  -- branch is retired. Permit only that referential branchId -> NULL update;
  -- every attested fact and timestamp must remain byte-for-byte unchanged.
  IF OLD."branchId" IS NOT NULL AND NEW."branchId" IS NULL
     AND (to_jsonb(NEW)-'branchId') = (to_jsonb(OLD)-'branchId')
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'provider verification attestations are immutable' USING ERRCODE='42501';
END $$;
CREATE TRIGGER integration_verification_attestation_immutable
  BEFORE UPDATE ON "IntegrationVerificationAttestation"
  FOR EACH ROW EXECUTE FUNCTION app_provider_attestation_immutable();

CREATE FUNCTION app_record_provider_probe_attestation(
  p_tenant_id uuid,
  p_branch_id uuid,
  p_provider text,
  p_provider_mode text,
  p_status text,
  p_pending_attestation_id uuid,
  p_provider_contacted boolean,
  p_verified boolean,
  p_configuration_fingerprint text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_id uuid := gen_random_uuid();
DECLARE v_latest_id uuid;
DECLARE v_latest_status text;
DECLARE v_latest_branch_id uuid;
DECLARE v_latest_fingerprint text;
BEGIN
  IF session_user <> 'app_provider_probe'
  THEN RAISE EXCEPTION 'direct app_provider_probe session required' USING ERRCODE='42501'; END IF;
  -- Revalidate role posture on every append. The application checks before
  -- opening its writer pool, but its cached check cannot defend against DBA
  -- drift after startup. Probes are rare, so bounded catalog checks are the
  -- correct tradeoff for continuous fail-closed behavior.
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
    WHERE r.rolname='app_provider_probe' AND r.rolcanlogin
      AND NOT r.rolsuper AND NOT r.rolbypassrls AND NOT r.rolcreatedb
      AND NOT r.rolcreaterole AND NOT r.rolreplication AND NOT r.rolinherit
  )
  OR EXISTS (
    SELECT 1 FROM pg_auth_members m
    WHERE m.roleid=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe')
       OR m.member=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe')
  )
  OR EXISTS (SELECT 1 FROM pg_database d WHERE d.datdba=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe'))
  OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspowner=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe'))
  OR EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe'))
  OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.proowner=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe'))
  OR has_schema_privilege('app_provider_probe','public','CREATE')
  OR EXISTS (
    SELECT 1 FROM pg_namespace n,
      LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) acl
    WHERE n.nspname='public' AND acl.grantee=0 AND acl.privilege_type='CREATE'
  )
  OR EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace,
      LATERAL aclexplode(COALESCE(c.relacl,acldefault(
        CASE WHEN c.relkind='S' THEN 's'::"char" ELSE 'r'::"char" END,c.relowner
      ))) acl
    WHERE n.nspname='public'
      AND c.relkind IN ('r','p','v','m','S','f')
      AND acl.grantee IN (0,(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe'))
  )
  THEN RAISE EXCEPTION 'app_provider_probe role posture drifted' USING ERRCODE='42501'; END IF;
  IF p_provider <> ALL(ARRAY['stripe','stedi','square','authorize_net','twilio','retell','sendgrid','whatsapp_business','google_business_profile','meta','ollama','openai','claude'])
     OR p_provider_mode NOT IN ('sandbox','live')
     OR p_status NOT IN ('pending','success','error')
     OR (p_status='pending' AND (p_pending_attestation_id IS NOT NULL OR p_provider_contacted OR p_verified))
     OR (p_status='success' AND (p_pending_attestation_id IS NULL OR NOT p_provider_contacted OR NOT p_verified))
     OR (p_status='error' AND (p_pending_attestation_id IS NULL OR p_verified))
     OR p_configuration_fingerprint !~ '^v[1-9][0-9]{0,5}:[0-9a-f]{64}$'
  THEN RAISE EXCEPTION 'invalid provider attestation' USING ERRCODE='22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM "Tenant" WHERE id=p_tenant_id AND status='active')
  THEN RAISE EXCEPTION 'active tenant required' USING ERRCODE='42501'; END IF;
  IF p_branch_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "Branch" WHERE id=p_branch_id AND "tenantId"=p_tenant_id AND active
  ) THEN RAISE EXCEPTION 'active tenant branch required' USING ERRCODE='42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'provider-attestation:' || p_tenant_id::text || ':' || p_provider || ':' || p_provider_mode, 0
  ));
  IF p_status <> 'pending' THEN
    SELECT id,status,"branchId","configurationFingerprint"
      INTO v_latest_id,v_latest_status,v_latest_branch_id,v_latest_fingerprint
    FROM "IntegrationVerificationAttestation"
    WHERE "tenantId"=p_tenant_id AND provider=p_provider
      AND "providerMode"=p_provider_mode AND operation='test-connection'
    ORDER BY sequence DESC LIMIT 1;
    IF v_latest_id IS DISTINCT FROM p_pending_attestation_id
       OR v_latest_status IS DISTINCT FROM 'pending'
       OR v_latest_branch_id IS DISTINCT FROM p_branch_id
       OR v_latest_fingerprint IS DISTINCT FROM p_configuration_fingerprint
    THEN RAISE EXCEPTION 'stale provider attestation attempt' USING ERRCODE='40001'; END IF;
  END IF;
  INSERT INTO "IntegrationVerificationAttestation" (
    id,"tenantId","branchId",provider,"providerMode",operation,status,"pendingAttestationId",
    "providerContacted",verified,"configurationFingerprint","createdAt"
  ) VALUES (
    v_id,p_tenant_id,p_branch_id,p_provider,p_provider_mode,'test-connection',p_status,p_pending_attestation_id,
    p_provider_contacted,p_verified,p_configuration_fingerprint,clock_timestamp()
  );
  RETURN v_id;
END $$;

ALTER TABLE "IntegrationVerificationAttestation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "IntegrationVerificationAttestation" FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_verification_attestation_select
  ON "IntegrationVerificationAttestation" FOR SELECT TO app_rls
  USING (app_rls_tenant_allowed("tenantId"));

-- FORCE RLS also subjects the migration owner (and therefore the fixed-owner
-- SECURITY DEFINER function) to policy. Bind the minimum INSERT and explicit
-- lifecycle DELETE policies to that exact owner; never grant these to app roles.
DO $owner_policies$
DECLARE migration_owner name := current_user;
BEGIN
  EXECUTE format(
    'CREATE POLICY integration_verification_attestation_owner_insert ON %I FOR INSERT TO %I WITH CHECK (true)',
    'IntegrationVerificationAttestation', migration_owner
  );
  EXECUTE format(
    'CREATE POLICY integration_verification_attestation_owner_select ON %I FOR SELECT TO %I USING (true)',
    'IntegrationVerificationAttestation', migration_owner
  );
  EXECUTE format(
    'CREATE POLICY integration_verification_attestation_owner_delete ON %I FOR DELETE TO %I USING (true)',
    'IntegrationVerificationAttestation', migration_owner
  );
END
$owner_policies$;

REVOKE ALL ON TABLE "IntegrationVerificationAttestation" FROM PUBLIC, app_rls, app_platform, app_provider_probe;
GRANT SELECT ON TABLE "IntegrationVerificationAttestation" TO app_rls;
REVOKE ALL ON SEQUENCE "IntegrationVerificationAttestation_sequence_seq" FROM PUBLIC, app_rls, app_platform, app_provider_probe;
REVOKE ALL ON FUNCTION app_provider_attestation_immutable() FROM PUBLIC, app_rls, app_platform, app_provider_probe;
REVOKE ALL ON FUNCTION app_record_provider_probe_attestation(uuid,uuid,text,text,text,uuid,boolean,boolean,text) FROM PUBLIC, app_rls, app_platform;
GRANT EXECUTE ON FUNCTION app_record_provider_probe_attestation(uuid,uuid,text,text,text,uuid,boolean,boolean,text) TO app_provider_probe;
ALTER ROLE app_provider_probe LOGIN;
