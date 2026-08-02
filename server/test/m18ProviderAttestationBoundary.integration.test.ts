import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { evaluateProviderReadiness, providerConfigurationFingerprint } from '../lib/integrationReadiness';

const CLUSTER_DISPOSABLE_ACK = 'DESTROY_CLUSTER_AFTER_PROVIDER_ATTESTATION_TEST';
const enabled = process.env.PROVIDER_ATTESTATION_DISPOSABLE_DB === 'true'
  && process.env.PROVIDER_ATTESTATION_CLUSTER_DISPOSABLE_ACK === CLUSTER_DISPOSABLE_ACK;
const ownerUrl = process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL;
const suite = enabled && ownerUrl ? describe : describe.skip;

function sqlState(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

suite('M18 provider attestation trust boundary', () => {
  const owner = new Pool({ connectionString: ownerUrl });
  const runtime = new Pool({ connectionString: ownerUrl });
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const actorA = randomUUID();
  const actorB = randomUUID();
  const branchA = randomUUID();
  const branchB = randomUUID();
  const probePassword = `probe-${randomUUID()}`;
  const appPassword = `app-${randomUUID()}`;
  const fingerprintSecret = `v1:${Buffer.from(Array.from({ length: 32 }, (_, index) => index + 17)).toString('base64url')}`;
  let probe!: Pool;
  let directApp!: Pool;

  function directPool(role: string, password: string): Pool {
    const parsed = new URL(ownerUrl!);
    return new Pool({
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : 5432,
      database: parsed.pathname.slice(1),
      user: role,
      password,
      ssl: parsed.searchParams.get('sslmode') === 'require' ? { rejectUnauthorized: false } : undefined,
    });
  }

  async function appTransaction<T>(
    context: { tenantId: string; actorId: string } | null,
    action: (client: PoolClient) => Promise<T>,
    commit = false,
  ): Promise<T> {
    const client = await directApp.connect();
    let committed = false;
    try {
      await client.query('BEGIN');
      if (context) {
        await client.query(
          `SELECT set_config('app.current_tenant_id',$1,true),
                  set_config('app.current_actor_id',$2,true),
                  set_config('app.current_actor_role','OWNER',true),
                  set_config('app.current_context_source','request',true)`,
          [context.tenantId, context.actorId],
        );
      }
      const role = await client.query<{ current_user: string; session_user: string }>(
        'SELECT current_user, session_user',
      );
      expect(role.rows[0]).toEqual({ current_user: 'app_rls', session_user: 'app_rls' });
      const result = await action(client);
      if (commit) {
        await client.query('COMMIT');
        committed = true;
      }
      return result;
    } finally {
      if (!committed) await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }

  async function record(input: {
    tenantId?: string;
    branchId?: string | null;
    status: 'pending' | 'success' | 'error';
    pendingAttestationId?: string | null;
    providerContacted: boolean;
    verified: boolean;
    fingerprint: string;
  }): Promise<string> {
    const result = await probe.query<{ id: string }>(
      `SELECT app_record_provider_probe_attestation(
        $1::uuid,$2::uuid,'stripe','sandbox',$3,$4::uuid,$5,$6,$7
      ) AS id`,
      [input.tenantId ?? tenantA, input.branchId === undefined ? branchA : input.branchId,
        input.status, input.pendingAttestationId ?? null, input.providerContacted, input.verified, input.fingerprint],
    );
    return result.rows[0]!.id;
  }

  beforeAll(async () => {
    // Passwords are test-only, random, and removed in afterAll. Production
    // provisioning remains external to migrations.
    const passwordPosture = await owner.query<{ role: string; can_login: boolean; password_is_null: boolean }>(
      `SELECT rolname AS role,rolcanlogin AS can_login,rolpassword IS NULL AS password_is_null FROM pg_authid
       WHERE rolname IN ('app_provider_probe','app_rls') ORDER BY rolname`,
    );
    expect(passwordPosture.rows).toEqual([
      { role: 'app_provider_probe', can_login: false, password_is_null: true },
      { role: 'app_rls', can_login: true, password_is_null: true },
    ]);
    await owner.query(`ALTER ROLE app_provider_probe LOGIN PASSWORD '${probePassword}'`);
    await owner.query(`ALTER ROLE app_rls PASSWORD '${appPassword}'`);
    probe = directPool('app_provider_probe', probePassword);
    directApp = directPool('app_rls', appPassword);
    await owner.query(
      `INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES
         ($1,'Attestation A',$2,statement_timestamp()),
         ($3,'Attestation B',$4,statement_timestamp())`,
      [tenantA, `attestation-a-${tenantA}`, tenantB, `attestation-b-${tenantB}`],
    );
    await owner.query(
      `INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES
         ($1,$2,'Main A','Test',statement_timestamp()),
         ($3,$4,'Main B','Test',statement_timestamp())`,
      [branchA, tenantA, branchB, tenantB],
    );
    await owner.query(
      `INSERT INTO "User" (id,"tenantId",email,"displayName",role,active,"updatedAt") VALUES
         ($1,$2,$3,'Actor A','OWNER',true,statement_timestamp()),
         ($4,$5,$6,'Actor B','OWNER',true,statement_timestamp())`,
      [actorA, tenantA, `actor-a-${tenantA}@example.test`, actorB, tenantB, `actor-b-${tenantB}@example.test`],
    );
  });

  afterAll(async () => {
    await owner.query('DELETE FROM "IntegrationVerificationAttestation" WHERE "tenantId" = ANY($1::uuid[])', [[tenantA, tenantB]]).catch(() => undefined);
    await owner.query('DELETE FROM "Tenant" WHERE id = ANY($1::uuid[])', [[tenantA, tenantB]]).catch(() => undefined);
    await owner.query('ALTER ROLE app_provider_probe NOLOGIN PASSWORD NULL').catch(() => undefined);
    await owner.query('ALTER ROLE app_rls PASSWORD NULL').catch(() => undefined);
    await probe?.end().catch(() => undefined);
    await directApp?.end().catch(() => undefined);
    await runtime.end();
    await owner.end();
  });

  it('forces RLS and exposes only the exact minimum privileges and role topology', async () => {
    const catalog = await owner.query<{
      relrowsecurity: boolean; relforcerowsecurity: boolean; probe_edges: string;
      app_insert: boolean; app_update: boolean; app_delete: boolean; app_execute: boolean;
      probe_insert: boolean; probe_update: boolean; probe_delete: boolean; probe_log_dml: boolean; probe_execute: boolean;
      owns_database: string; owns_public_schema: string; owns_public_relations: string; owns_public_routines: string;
      probe_schema_create: boolean; public_schema_create: boolean;
    }>(`SELECT c.relrowsecurity,c.relforcerowsecurity,
        (SELECT count(*)::text FROM pg_auth_members m JOIN pg_roles r ON r.oid=c.relowner
          WHERE m.roleid=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe')
             OR m.member=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe')) AS probe_edges,
        has_table_privilege('app_rls','public."IntegrationVerificationAttestation"','INSERT') AS app_insert,
        has_table_privilege('app_rls','public."IntegrationVerificationAttestation"','UPDATE') AS app_update,
        has_table_privilege('app_rls','public."IntegrationVerificationAttestation"','DELETE') AS app_delete,
        has_function_privilege('app_rls','public.app_record_provider_probe_attestation(uuid,uuid,text,text,text,uuid,boolean,boolean,text)','EXECUTE') AS app_execute,
        has_table_privilege('app_provider_probe','public."IntegrationVerificationAttestation"','INSERT') AS probe_insert,
        has_table_privilege('app_provider_probe','public."IntegrationVerificationAttestation"','UPDATE') AS probe_update,
        has_table_privilege('app_provider_probe','public."IntegrationVerificationAttestation"','DELETE') AS probe_delete,
        (has_table_privilege('app_provider_probe','public."IntegrationRunLog"','INSERT')
          OR has_table_privilege('app_provider_probe','public."IntegrationRunLog"','UPDATE')
          OR has_table_privilege('app_provider_probe','public."IntegrationRunLog"','DELETE')) AS probe_log_dml,
        has_function_privilege('app_provider_probe','public.app_record_provider_probe_attestation(uuid,uuid,text,text,text,uuid,boolean,boolean,text)','EXECUTE') AS probe_execute,
        (SELECT count(*)::text FROM pg_database d WHERE d.datname=current_database()
          AND d.datdba=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe')) AS owns_database,
        (SELECT count(*)::text FROM pg_namespace n WHERE n.nspname='public'
          AND n.nspowner=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe')) AS owns_public_schema,
        (SELECT count(*)::text FROM pg_class owned JOIN pg_namespace n ON n.oid=owned.relnamespace
          WHERE n.nspname='public' AND owned.relowner=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe')) AS owns_public_relations,
        (SELECT count(*)::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='public' AND p.proowner=(SELECT oid FROM pg_roles WHERE rolname='app_provider_probe')) AS owns_public_routines,
        has_schema_privilege('app_provider_probe','public','CREATE') AS probe_schema_create,
        EXISTS (SELECT 1 FROM pg_namespace n,
          LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) acl
          WHERE n.nspname='public' AND acl.grantee=0 AND acl.privilege_type='CREATE') AS public_schema_create
      FROM pg_class c WHERE c.oid='public."IntegrationVerificationAttestation"'::regclass`);
    expect(catalog.rows[0]).toEqual({
      relrowsecurity: true, relforcerowsecurity: true, probe_edges: '0',
      app_insert: false, app_update: false, app_delete: false, app_execute: false,
      probe_insert: false, probe_update: false, probe_delete: false, probe_log_dml: false, probe_execute: true,
      owns_database: '0', owns_public_schema: '0', owns_public_relations: '0', owns_public_routines: '0',
      probe_schema_create: false, public_schema_create: false,
    });

    const index = await owner.query<{ indexdef: string }>(
      `SELECT pg_get_indexdef(indexrelid) AS indexdef FROM pg_index
       WHERE indexrelid='public."IntegrationVerificationAttestation_lookup_idx"'::regclass`,
    );
    expect(index.rows[0]?.indexdef).toContain(
      '("tenantId", provider, "providerMode", operation, sequence DESC)',
    );
    const explainClient = await owner.connect();
    try {
      await explainClient.query('BEGIN');
      await explainClient.query('SET LOCAL enable_seqscan=off');
      const plan = await explainClient.query(
        `EXPLAIN (FORMAT JSON, COSTS OFF)
         SELECT id FROM "IntegrationVerificationAttestation"
         WHERE "tenantId"=$1 AND provider='stripe' AND "providerMode"='sandbox' AND operation='test-connection'
         ORDER BY sequence DESC LIMIT 1`,
        [tenantA],
      );
      expect(JSON.stringify(plan.rows)).toContain('IntegrationVerificationAttestation_lookup_idx');
      await explainClient.query('ROLLBACK');
    } finally {
      explainClient.release();
    }

    const role = await probe.query<{
      current_user: string; session_user: string; rolsuper: boolean; rolbypassrls: boolean;
      rolcreatedb: boolean; rolcreaterole: boolean; rolreplication: boolean; rolinherit: boolean;
    }>('SELECT current_user,session_user,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolreplication,rolinherit FROM pg_roles WHERE rolname=current_user');
    expect(role.rows[0]).toEqual({
      current_user: 'app_provider_probe', session_user: 'app_provider_probe', rolsuper: false,
      rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolinherit: false,
    });
  });

  it('proves copied-fingerprint generic telemetry cannot create readiness', async () => {
    const fingerprint = providerConfigurationFingerprint(fingerprintSecret, {
      tenantId: tenantA, provider: 'stripe', mode: 'sandbox', implementation: 'stripe-api',
      credentialMaterial: ['sk_test_synthetic', 'whsec_synthetic'],
    })!;
    await appTransaction({ tenantId: tenantA, actorId: actorA }, async client => {
      await client.query(
        `INSERT INTO "IntegrationRunLog"
          (id,"tenantId","branchId",provider,"providerMode",operation,status,"responseSummary","configurationFingerprint")
         VALUES ($1,$2,$3,'stripe','sandbox','test-connection','success',$4::jsonb,$5)`,
        [randomUUID(), tenantA, branchA, JSON.stringify({ providerContacted: true, verified: true }), fingerprint],
      );
    }, true);
    const forged = await appTransaction({ tenantId: tenantA, actorId: actorA }, client => client.query<{
      status: string; createdAt: Date; responseSummary: unknown; configurationFingerprint: string;
    }>(`SELECT status,("createdAt" AT TIME ZONE 'UTC') AS "createdAt","responseSummary","configurationFingerprint" FROM "IntegrationRunLog"
        WHERE "tenantId"=$1 AND provider='stripe' ORDER BY "createdAt" DESC LIMIT 1`, [tenantA]));
    const base = {
      tenantId: tenantA, provider: 'stripe', mode: 'sandbox', implementation: 'stripe-api', selected: true,
      credentialMaterial: ['sk_test_synthetic', 'whsec_synthetic'], requiredCredentialCount: 2,
      fingerprintSecret,
    };
    const forgedReadiness = evaluateProviderReadiness({
      ...base,
      // @ts-expect-error Generic logs intentionally lack authoritative attestation flags.
      latestRun: forged.rows[0],
    });
    expect(forgedReadiness.operational).toBe(false);
    const trusted = await appTransaction({ tenantId: tenantA, actorId: actorA }, client => client.query(
      `SELECT status FROM "IntegrationVerificationAttestation" WHERE "tenantId"=$1 ORDER BY sequence DESC LIMIT 1`, [tenantA],
    ));
    expect(trusted.rowCount).toBe(0);
    expect(evaluateProviderReadiness({ ...base, latestRun: undefined }).operational).toBe(false);
  });

  it('denies app-role forgery with own, cross-tenant, absent, or forged context and denies role escalation', async () => {
    const fingerprint = 'v1:' + 'a'.repeat(64);
    for (const context of [{ tenantId: tenantA, actorId: actorA }, { tenantId: tenantB, actorId: actorB }, null]) {
      await expect(appTransaction(context, client => client.query(
        `INSERT INTO "IntegrationVerificationAttestation"
          ("tenantId","branchId",provider,"providerMode",operation,status,"providerContacted",verified,"configurationFingerprint")
         VALUES ($1,$2,'stripe','sandbox','test-connection','success',true,true,$3)`,
        [tenantA, branchA, fingerprint],
      ))).rejects.toSatisfy((error: unknown) => sqlState(error) === '42501');
    }
    await expect(appTransaction({ tenantId: tenantA, actorId: actorA }, client => client.query(
      `SELECT app_record_provider_probe_attestation($1,$2,'stripe','sandbox','success',NULL,true,true,$3)`,
      [tenantA, branchA, fingerprint],
    ))).rejects.toSatisfy((error: unknown) => sqlState(error) === '42501');
    await expect(appTransaction({ tenantId: tenantA, actorId: actorA }, client => client.query('SET LOCAL ROLE app_provider_probe')))
      .rejects.toSatisfy((error: unknown) => sqlState(error) === '42501');
  });

  it('allows only the direct probe function to append and keeps reads tenant-scoped', async () => {
    const fingerprint = 'v1:' + 'b'.repeat(64);
    const pendingId = await record({ status: 'pending', providerContacted: false, verified: false, fingerprint });
    const id = await record({ status: 'success', pendingAttestationId: pendingId, providerContacted: true, verified: true, fingerprint });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    await expect(probe.query(
      `INSERT INTO "IntegrationVerificationAttestation"
        ("tenantId",provider,"providerMode",operation,status,"providerContacted",verified,"configurationFingerprint")
       VALUES ($1,'stripe','sandbox','test-connection','success',true,true,$2)`,
      [tenantA, fingerprint],
    )).rejects.toSatisfy((error: unknown) => sqlState(error) === '42501');

    const own = await appTransaction({ tenantId: tenantA, actorId: actorA }, client => client.query(
      'SELECT id FROM "IntegrationVerificationAttestation" WHERE id=$1', [id],
    ));
    const cross = await appTransaction({ tenantId: tenantB, actorId: actorB }, client => client.query(
      'SELECT id FROM "IntegrationVerificationAttestation" WHERE id=$1', [id],
    ));
    const none = await appTransaction(null, client => client.query(
      'SELECT id FROM "IntegrationVerificationAttestation" WHERE id=$1', [id],
    ));
    expect(own.rowCount).toBe(1);
    expect(cross.rowCount).toBe(0);
    expect(none.rowCount).toBe(0);
    await expect(appTransaction({ tenantId: tenantA, actorId: actorA }, client => client.query(
      'DELETE FROM "IntegrationVerificationAttestation" WHERE id=$1', [id],
    ))).rejects.toSatisfy((error: unknown) => sqlState(error) === '42501');
  });

  it('fails closed on role drift after the application posture check was cached', async () => {
    // The earlier successful append populated providerProbeDb's process cache.
    // The database primitive must independently catch later DBA drift.
    await owner.query('GRANT INSERT ON TABLE "IntegrationRunLog" TO app_provider_probe');
    try {
      await expect(record({
        status: 'pending', providerContacted: false, verified: false,
        fingerprint: 'v1:' + 'd'.repeat(64),
      })).rejects.toSatisfy((error: unknown) => sqlState(error) === '42501');
    } finally {
      await owner.query('REVOKE INSERT ON TABLE "IntegrationRunLog" FROM app_provider_probe');
    }
    await expect(record({
      status: 'pending', providerContacted: false, verified: false,
      fingerprint: 'v1:' + 'd'.repeat(64),
    })).resolves.toMatch(/^[0-9a-f-]{36}$/);
  });

  it('rejects an older terminal after a newer overlapping attempt has completed', async () => {
    const credentialMaterial = ['causal-synthetic-credential'];
    const fingerprint = providerConfigurationFingerprint(fingerprintSecret, {
      tenantId: tenantA, provider: 'stripe', mode: 'sandbox', implementation: 'stripe-api', credentialMaterial,
    })!;
    const pendingIds = await Promise.all([
      record({ status: 'pending', providerContacted: false, verified: false, fingerprint }),
      record({ status: 'pending', providerContacted: false, verified: false, fingerprint }),
    ]);
    const pendingOrder = await owner.query<{ id: string }>(
      `SELECT id FROM "IntegrationVerificationAttestation"
       WHERE "tenantId"=$1 AND "configurationFingerprint"=$2 ORDER BY sequence ASC`, [tenantA, fingerprint],
    );
    const olderPending = pendingOrder.rows[0]!.id;
    const currentPending = pendingOrder.rows[1]!.id;
    expect(new Set(pendingIds)).toEqual(new Set([olderPending, currentPending]));
    const currentTerminal = await record({
      status: 'error', pendingAttestationId: currentPending, providerContacted: true, verified: false, fingerprint,
    });
    await expect(record({
      status: 'success', pendingAttestationId: olderPending, providerContacted: true, verified: true, fingerprint,
    })).rejects.toSatisfy((error: unknown) => sqlState(error) === '40001');
    const outcomes = await owner.query<{
      sequence: string; status: string; providerContacted: boolean; verified: boolean; createdAt: Date; configurationFingerprint: string;
    }>(`SELECT sequence::text,status,"providerContacted",verified,("createdAt" AT TIME ZONE 'UTC') AS "createdAt","configurationFingerprint"
        FROM "IntegrationVerificationAttestation" WHERE "tenantId"=$1 AND "configurationFingerprint"=$2
        ORDER BY sequence ASC`, [tenantA, fingerprint]);
    expect(outcomes.rows.map(row => row.status)).toEqual(['pending', 'pending', 'error']);
    expect(BigInt(outcomes.rows[2]!.sequence)).toBeGreaterThan(BigInt(outcomes.rows[1]!.sequence));
    expect(outcomes.rows[2]!.createdAt.getTime()).toBeGreaterThanOrEqual(outcomes.rows[1]!.createdAt.getTime());
    const latest = outcomes.rows[2]!;
    expect((await owner.query('SELECT id FROM "IntegrationVerificationAttestation" WHERE id=$1', [currentTerminal])).rowCount).toBe(1);
    const readiness = evaluateProviderReadiness({
      tenantId: tenantA, provider: 'stripe', mode: 'sandbox', implementation: 'stripe-api', selected: true,
      credentialMaterial, fingerprintSecret,
      latestRun: latest,
    });
    expect(readiness.operational).toBe(false);
  });

  it('rejects an inheriting member because the SECDEF boundary requires the exact session user', async () => {
    const memberRole = `app_probe_member_${randomUUID().replaceAll('-', '')}`;
    const memberPassword = `member-${randomUUID()}`;
    let member: Pool | undefined;
    try {
      await owner.query(`CREATE ROLE "${memberRole}" LOGIN INHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${memberPassword}'`);
      await owner.query(`GRANT app_provider_probe TO "${memberRole}"`);
      member = directPool(memberRole, memberPassword);
      await expect(member.query(
        `SELECT app_record_provider_probe_attestation(
          $1::uuid,$2::uuid,'stripe','sandbox','pending',NULL,false,false,$3
        )`,
        [tenantA, branchA, 'v1:' + 'e'.repeat(64)],
      )).rejects.toSatisfy((error: unknown) => sqlState(error) === '42501');
    } finally {
      await member?.end().catch(() => undefined);
      await owner.query(`REVOKE app_provider_probe FROM "${memberRole}"`).catch(() => undefined);
      await owner.query(`DROP ROLE IF EXISTS "${memberRole}"`).catch(() => undefined);
    }
  });

  it('disconnects idempotently before and after lazy probe-pool initialization', async () => {
    const parsed = new URL(ownerUrl!);
    parsed.username = 'app_provider_probe';
    parsed.password = probePassword;
    process.env.PROVIDER_PROBE_DATABASE_URL = parsed.toString();
    process.env.JWT_SECRET ??= 'provider-attestation-test-jwt-secret-32-bytes';
    process.env.JWT_REFRESH_SECRET ??= 'provider-attestation-test-refresh-secret-32-bytes';
    const providerDb = await import('../lib/providerProbeDb');
    await expect(providerDb.disconnectProviderProbeDb()).resolves.toBeUndefined();
    await expect(providerDb.assertProviderProbeDatabaseRole()).resolves.toBeUndefined();
    await expect(Promise.all([
      providerDb.disconnectProviderProbeDb(),
      providerDb.disconnectProviderProbeDb(),
    ])).resolves.toHaveLength(2);
  });

  it('sets branch evidence to null and requires explicit owner evidence deletion before tenant deletion', async () => {
    const tenant = randomUUID();
    const branch = randomUUID();
    await owner.query(
      `INSERT INTO "Tenant" (id,name,slug,"updatedAt") VALUES ($1,'Lifecycle',$2,statement_timestamp())`,
      [tenant, `attestation-lifecycle-${tenant}`],
    );
    await owner.query(
      `INSERT INTO "Branch" (id,"tenantId",name,location,"updatedAt") VALUES ($1,$2,'Lifecycle','Test',statement_timestamp())`,
      [branch, tenant],
    );
    const evidenceId = await record({
      tenantId: tenant, branchId: branch, status: 'pending', providerContacted: false, verified: false,
      fingerprint: 'v1:' + 'd'.repeat(64),
    });
    await record({
      tenantId: tenant, branchId: branch, status: 'error', pendingAttestationId: evidenceId,
      providerContacted: false, verified: false, fingerprint: 'v1:' + 'd'.repeat(64),
    });
    await owner.query('DELETE FROM "Branch" WHERE id=$1', [branch]);
    const evidence = await owner.query<{ branchId: string | null }>(
      'SELECT "branchId" FROM "IntegrationVerificationAttestation" WHERE id=$1', [evidenceId],
    );
    expect(evidence.rows[0]?.branchId).toBeNull();
    await expect(owner.query('DELETE FROM "Tenant" WHERE id=$1', [tenant]))
      .rejects.toSatisfy((error: unknown) => ['23001', '23503'].includes(sqlState(error) ?? ''));
    expect((await owner.query('DELETE FROM "IntegrationVerificationAttestation" WHERE "tenantId"=$1', [tenant])).rowCount).toBe(2);
    expect((await owner.query('DELETE FROM "Tenant" WHERE id=$1', [tenant])).rowCount).toBe(1);
  });
});
