-- User authorization fields and clinic memberships are security authority, not
-- ordinary tenant CRUD. Runtime writes are restricted to audited DB primitives.

REVOKE INSERT, DELETE, UPDATE ON TABLE "User" FROM app_rls;
GRANT UPDATE (
  email,"displayName","passwordHash","refreshTokenHash","refreshTokenExpiresAt",
  "lastLoginAt","failedLoginCount","lockedUntil","passwordChangedAt",
  "mfaSecretEnc","mfaEnabled","mfaEnrolledAt","updatedAt"
) ON TABLE "User" TO app_rls;
REVOKE INSERT, UPDATE, DELETE ON TABLE "UserClinicAccess" FROM app_rls;

CREATE FUNCTION app_admin_authority_actor(p_tenant_id uuid,p_actor_user_id uuid)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog, public SET row_security=off
AS $actor$
DECLARE
  actual_role text;
BEGIN
  IF NULLIF(current_setting('app.current_tenant_id',true),'') IS DISTINCT FROM p_tenant_id::text
     OR NULLIF(current_setting('app.current_actor_id',true),'') IS DISTINCT FROM p_actor_user_id::text
     OR NULLIF(current_setting('app.current_context_source',true),'') IS DISTINCT FROM 'request'
     OR NOT app_rls_tenant_allowed(p_tenant_id) THEN
    RAISE EXCEPTION 'User authority mutation is not authorized' USING ERRCODE='42501';
  END IF;
  SELECT role::text INTO actual_role FROM "User"
  WHERE id=p_actor_user_id AND "tenantId"=p_tenant_id AND active FOR SHARE;
  IF actual_role NOT IN ('OWNER','ADMIN')
     OR actual_role IS DISTINCT FROM NULLIF(current_setting('app.current_actor_role',true),'') THEN
    RAISE EXCEPTION 'User authority mutation is not authorized' USING ERRCODE='42501';
  END IF;
  RETURN actual_role;
END
$actor$;
REVOKE ALL ON FUNCTION app_admin_authority_actor(uuid,uuid) FROM PUBLIC, app_rls;

CREATE FUNCTION app_admin_create_user(
  p_tenant_id uuid,p_actor_user_id uuid,p_email text,p_display_name text,p_role text,
  p_password_hash text,p_branch_ids uuid[],p_primary_branch_id uuid,
  p_request_id text,p_ip_address text,p_user_agent text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog, public SET row_security=off
AS $create$
DECLARE
  user_id uuid := gen_random_uuid();
  normalized_email text := lower(btrim(p_email));
  normalized_name text := btrim(p_display_name);
  branch_count integer := coalesce(cardinality(p_branch_ids),0);
BEGIN
  PERFORM app_admin_authority_actor(p_tenant_id,p_actor_user_id);
  PERFORM pg_advisory_xact_lock(hashtextextended('tenant.admin.guard:'||p_tenant_id::text,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('clinic-access:'||p_tenant_id::text,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('control-plane-user-email:'||p_tenant_id::text||':'||normalized_email,0));
  IF length(normalized_email) NOT BETWEEN 3 AND 320 OR length(normalized_name) NOT BETWEEN 1 AND 160
     OR p_role IS NULL OR p_role NOT IN ('OWNER','ADMIN','MANAGER','BILLING','PROVIDER','FRONT_DESK','ANALYST','COMPLIANCE_OFFICER','AUDITOR')
     OR p_password_hash IS NULL OR length(p_password_hash) NOT BETWEEN 20 AND 1024
     OR branch_count > 100 OR array_position(p_branch_ids,NULL) IS NOT NULL
     OR (SELECT count(DISTINCT branch_id) FROM unnest(coalesce(p_branch_ids,ARRAY[]::uuid[])) branch_id) <> branch_count
     OR (p_primary_branch_id IS NOT NULL AND NOT p_primary_branch_id=ANY(coalesce(p_branch_ids,ARRAY[]::uuid[])))
     OR (p_role NOT IN ('OWNER','ADMIN') AND branch_count=0)
     OR (SELECT count(*) FROM "Branch" WHERE "tenantId"=p_tenant_id AND active
           AND id=ANY(coalesce(p_branch_ids,ARRAY[]::uuid[]))) <> branch_count
     OR length(coalesce(p_request_id,'')) NOT BETWEEN 1 AND 200
     OR length(coalesce(p_ip_address,'')) NOT BETWEEN 1 AND 64
     OR (p_user_agent IS NOT NULL AND length(p_user_agent)>1024) THEN
    RAISE EXCEPTION 'User authority creation input is invalid' USING ERRCODE='23514';
  END IF;
  IF EXISTS (SELECT 1 FROM "User" WHERE "tenantId"=p_tenant_id AND lower(email)=normalized_email) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "User" (id,"tenantId",email,"displayName",role,"passwordHash","branchId",active,"updatedAt")
  VALUES (user_id,p_tenant_id,normalized_email,normalized_name,p_role::"UserRole",p_password_hash,p_primary_branch_id,true,statement_timestamp());
  INSERT INTO "UserClinicAccess" (id,"tenantId","userId","branchId","isPrimary","updatedAt")
  SELECT gen_random_uuid(),p_tenant_id,user_id,branch_id,branch_id=p_primary_branch_id,statement_timestamp()
  FROM unnest(coalesce(p_branch_ids,ARRAY[]::uuid[])) branch_id;
  INSERT INTO "AuditEvent" (id,"tenantId","actorUserId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
  VALUES (gen_random_uuid(),p_tenant_id,p_actor_user_id,'controlPlane.user.created','user',user_id::text,
    p_request_id,p_ip_address,p_user_agent,jsonb_build_object('role',p_role,'branchIds',coalesce(p_branch_ids,ARRAY[]::uuid[])),statement_timestamp());
  RETURN user_id;
END
$create$;

CREATE FUNCTION app_admin_set_user_role(
  p_tenant_id uuid,p_actor_user_id uuid,p_target_user_id uuid,p_expected_updated_at timestamp(3),
  p_role text,p_action text,p_request_id text,p_ip_address text,p_user_agent text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog, public SET row_security=off
AS $role$
DECLARE target "User"%ROWTYPE; remaining integer;
BEGIN
  PERFORM app_admin_authority_actor(p_tenant_id,p_actor_user_id);
  PERFORM pg_advisory_xact_lock(hashtextextended('tenant.admin.guard:'||p_tenant_id::text,0));
  SELECT * INTO target FROM "User" WHERE id=p_target_user_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF target."updatedAt" IS DISTINCT FROM p_expected_updated_at THEN RETURN 'stale'; END IF;
  IF p_role IS NULL OR p_role NOT IN ('OWNER','ADMIN','MANAGER','BILLING','PROVIDER','FRONT_DESK','ANALYST','COMPLIANCE_OFFICER','AUDITOR')
     OR p_action NOT IN ('admin.user.roleChanged','controlPlane.user.roleChanged')
     OR length(coalesce(p_request_id,'')) NOT BETWEEN 1 AND 200
     OR length(coalesce(p_ip_address,'')) NOT BETWEEN 1 AND 64
     OR (p_user_agent IS NOT NULL AND length(p_user_agent)>1024) THEN
    RAISE EXCEPTION 'User role mutation input is invalid' USING ERRCODE='23514';
  END IF;
  IF target.role::text IN ('OWNER','ADMIN') AND p_role NOT IN ('OWNER','ADMIN') THEN
    IF target.id=p_actor_user_id THEN
      INSERT INTO "AuditEvent" (id,"tenantId","actorUserId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
      VALUES (gen_random_uuid(),p_tenant_id,p_actor_user_id,'admin.roleSafety.blocked','user',target.id::text,p_request_id,p_ip_address,p_user_agent,
        jsonb_build_object('operation','roleChange','reason','self_demotion','fromRole',target.role::text,'attemptedRole',p_role),statement_timestamp());
      RETURN 'self_demotion';
    END IF;
    SELECT count(*) INTO remaining FROM "User" WHERE "tenantId"=p_tenant_id AND active
      AND role::text IN ('OWNER','ADMIN') AND id<>target.id;
    IF target.active AND remaining<1 THEN
      INSERT INTO "AuditEvent" (id,"tenantId","actorUserId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
      VALUES (gen_random_uuid(),p_tenant_id,p_actor_user_id,'admin.roleSafety.blocked','user',target.id::text,p_request_id,p_ip_address,p_user_agent,
        jsonb_build_object('operation','roleChange','reason','last_admin','fromRole',target.role::text,'attemptedRole',p_role),statement_timestamp());
      RETURN 'last_admin';
    END IF;
  END IF;
  UPDATE "User" SET role=p_role::"UserRole","updatedAt"=statement_timestamp() WHERE id=target.id;
  INSERT INTO "AuditEvent" (id,"tenantId","actorUserId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
  VALUES (gen_random_uuid(),p_tenant_id,p_actor_user_id,p_action,'user',target.id::text,p_request_id,p_ip_address,p_user_agent,
    jsonb_build_object('fromRole',target.role::text,'toRole',p_role),statement_timestamp());
  RETURN 'updated';
END
$role$;

CREATE FUNCTION app_admin_set_user_active(
  p_tenant_id uuid,p_actor_user_id uuid,p_target_user_id uuid,p_expected_updated_at timestamp(3),
  p_active boolean,p_action text,p_request_id text,p_ip_address text,p_user_agent text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog, public SET row_security=off
AS $active$
DECLARE target "User"%ROWTYPE; remaining integer; assigned integer; active_assigned integer;
BEGIN
  PERFORM app_admin_authority_actor(p_tenant_id,p_actor_user_id);
  PERFORM pg_advisory_xact_lock(hashtextextended('tenant.admin.guard:'||p_tenant_id::text,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('clinic-access:'||p_tenant_id::text,0));
  SELECT * INTO target FROM "User" WHERE id=p_target_user_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF target."updatedAt" IS DISTINCT FROM p_expected_updated_at THEN RETURN 'stale'; END IF;
  IF p_active IS NULL OR p_action NOT IN ('admin.user.activated','admin.user.deactivated','controlPlane.user.activated','controlPlane.user.deactivated')
     OR length(coalesce(p_request_id,'')) NOT BETWEEN 1 AND 200
     OR length(coalesce(p_ip_address,'')) NOT BETWEEN 1 AND 64
     OR (p_user_agent IS NOT NULL AND length(p_user_agent)>1024) THEN
    RAISE EXCEPTION 'User active mutation input is invalid' USING ERRCODE='23514';
  END IF;
  IF p_active AND NOT target.active THEN
    SELECT count(DISTINCT branch_id),count(DISTINCT branch_id) FILTER (WHERE branch_active)
    INTO assigned,active_assigned FROM (
      SELECT target."branchId" branch_id,branch.active branch_active FROM "Branch" branch WHERE branch.id=target."branchId" AND branch."tenantId"=p_tenant_id
      UNION ALL
      SELECT access."branchId",branch.active FROM "UserClinicAccess" access JOIN "Branch" branch ON branch.id=access."branchId" AND branch."tenantId"=p_tenant_id
      WHERE access."tenantId"=p_tenant_id AND access."userId"=target.id
    ) scopes;
    IF assigned<>active_assigned THEN RETURN 'inactive_branch'; END IF;
  END IF;
  IF NOT p_active AND target.active AND target.role::text IN ('OWNER','ADMIN') THEN
    SELECT count(*) INTO remaining FROM "User" WHERE "tenantId"=p_tenant_id AND active
      AND role::text IN ('OWNER','ADMIN') AND id<>target.id;
    IF remaining<1 THEN
      INSERT INTO "AuditEvent" (id,"tenantId","actorUserId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
      VALUES (gen_random_uuid(),p_tenant_id,p_actor_user_id,'admin.roleSafety.blocked','user',target.id::text,p_request_id,p_ip_address,p_user_agent,
        jsonb_build_object('operation','deactivate','reason','last_admin','role',target.role::text),statement_timestamp());
      RETURN 'last_admin';
    END IF;
  END IF;
  UPDATE "User" SET active=p_active,"refreshTokenHash"=CASE WHEN p_active THEN "refreshTokenHash" ELSE NULL END,
    "refreshTokenExpiresAt"=CASE WHEN p_active THEN "refreshTokenExpiresAt" ELSE NULL END,"updatedAt"=statement_timestamp()
  WHERE id=target.id;
  INSERT INTO "AuditEvent" (id,"tenantId","actorUserId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
  VALUES (gen_random_uuid(),p_tenant_id,p_actor_user_id,p_action,'user',target.id::text,p_request_id,p_ip_address,p_user_agent,
    jsonb_build_object('active',p_active),statement_timestamp());
  RETURN 'updated';
END
$active$;

CREATE FUNCTION app_admin_replace_user_clinic_access(
  p_tenant_id uuid,p_actor_user_id uuid,p_target_user_id uuid,p_expected_updated_at timestamp(3),
  p_branch_ids uuid[],p_primary_branch_id uuid,p_action text,
  p_request_id text,p_ip_address text,p_user_agent text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog, public SET row_security=off
AS $access$
DECLARE target "User"%ROWTYPE; branch_count integer:=coalesce(cardinality(p_branch_ids),0);
BEGIN
  PERFORM app_admin_authority_actor(p_tenant_id,p_actor_user_id);
  PERFORM pg_advisory_xact_lock(hashtextextended('clinic-access:'||p_tenant_id::text,0));
  SELECT * INTO target FROM "User" WHERE id=p_target_user_id AND "tenantId"=p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF target."updatedAt" IS DISTINCT FROM p_expected_updated_at THEN RETURN 'stale'; END IF;
  IF branch_count>100 OR array_position(p_branch_ids,NULL) IS NOT NULL
     OR (SELECT count(DISTINCT branch_id) FROM unnest(coalesce(p_branch_ids,ARRAY[]::uuid[])) branch_id)<>branch_count
     OR (p_primary_branch_id IS NOT NULL AND NOT p_primary_branch_id=ANY(coalesce(p_branch_ids,ARRAY[]::uuid[])))
     OR (target.role::text NOT IN ('OWNER','ADMIN') AND branch_count=0)
     OR (SELECT count(*) FROM "Branch" WHERE "tenantId"=p_tenant_id AND active AND id=ANY(coalesce(p_branch_ids,ARRAY[]::uuid[])))<>branch_count
     OR p_action NOT IN ('admin.user.clinicAccessUpdated','controlPlane.user.clinicAccessUpdated')
     OR length(coalesce(p_request_id,'')) NOT BETWEEN 1 AND 200
     OR length(coalesce(p_ip_address,'')) NOT BETWEEN 1 AND 64
     OR (p_user_agent IS NOT NULL AND length(p_user_agent)>1024) THEN
    RAISE EXCEPTION 'User clinic authority input is invalid' USING ERRCODE='23514';
  END IF;
  DELETE FROM "UserClinicAccess" WHERE "tenantId"=p_tenant_id AND "userId"=target.id;
  INSERT INTO "UserClinicAccess" (id,"tenantId","userId","branchId","isPrimary","updatedAt")
  SELECT gen_random_uuid(),p_tenant_id,target.id,branch_id,branch_id=p_primary_branch_id,statement_timestamp()
  FROM unnest(coalesce(p_branch_ids,ARRAY[]::uuid[])) branch_id;
  UPDATE "User" SET "branchId"=p_primary_branch_id,"updatedAt"=statement_timestamp() WHERE id=target.id;
  INSERT INTO "AuditEvent" (id,"tenantId","actorUserId",action,resource,"resourceId","requestId","ipAddress","userAgent",metadata,"occurredAt")
  VALUES (gen_random_uuid(),p_tenant_id,p_actor_user_id,p_action,'user',target.id::text,p_request_id,p_ip_address,p_user_agent,
    jsonb_build_object('branchIds',coalesce(p_branch_ids,ARRAY[]::uuid[]),'primaryBranchId',p_primary_branch_id),statement_timestamp());
  RETURN 'updated';
END
$access$;

REVOKE ALL ON FUNCTION app_admin_create_user(uuid,uuid,text,text,text,text,uuid[],uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_admin_set_user_role(uuid,uuid,uuid,timestamp,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_admin_set_user_active(uuid,uuid,uuid,timestamp,boolean,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_admin_replace_user_clinic_access(uuid,uuid,uuid,timestamp,uuid[],uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_admin_create_user(uuid,uuid,text,text,text,text,uuid[],uuid,text,text,text) TO app_rls;
GRANT EXECUTE ON FUNCTION app_admin_set_user_role(uuid,uuid,uuid,timestamp,text,text,text,text,text) TO app_rls;
GRANT EXECUTE ON FUNCTION app_admin_set_user_active(uuid,uuid,uuid,timestamp,boolean,text,text,text,text) TO app_rls;
GRANT EXECUTE ON FUNCTION app_admin_replace_user_clinic_access(uuid,uuid,uuid,timestamp,uuid[],uuid,text,text,text,text) TO app_rls;

REVOKE ALL ON TABLE "_carecommand_partner_report_preflight_run" FROM PUBLIC, app_rls;
REVOKE ALL ON TABLE "_carecommand_partner_report_legacy_capture" FROM PUBLIC, app_rls;
REVOKE ALL ON TABLE "_carecommand_partner_report_preflight_run_v2" FROM PUBLIC, app_rls;
REVOKE ALL ON TABLE "_carecommand_partner_report_legacy_capture_v2" FROM PUBLIC, app_rls;
