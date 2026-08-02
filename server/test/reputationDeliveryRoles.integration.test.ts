import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

const runtimeUrl = process.env.DATABASE_URL;
const workerUrl = process.env.WORKER_DATABASE_URL;
const webhookUrl = process.env.WEBHOOK_DATABASE_URL;
const appMemberUrl = process.env.RLS_APP_MEMBER_DATABASE_URL;
const ownerUrl = process.env.SYNTHETIC_DATABASE_URL;
const enabled = Boolean(runtimeUrl && workerUrl && webhookUrl && appMemberUrl && ownerUrl && process.env.RLS_DISPOSABLE_DB);
const suite = enabled ? describe : describe.skip;

const runtime = enabled ? new Pool({ connectionString: runtimeUrl, max: 1 }) : null;
const worker = enabled ? new Pool({ connectionString: workerUrl, max: 1 }) : null;
const webhook = enabled ? new Pool({ connectionString: webhookUrl, max: 1 }) : null;
const appMember = enabled ? new Pool({ connectionString: appMemberUrl, max: 1 }) : null;
const owner = enabled ? new Pool({ connectionString: ownerUrl, max: 1 }) : null;

async function expectDenied(action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
    throw new Error('expected_database_denial');
  } catch (error) {
    expect((error as { code?: string }).code).toBe('42501');
  }
}

suite('review delivery dedicated principal behavior', () => {
  afterAll(async () => {
    await Promise.all([runtime?.end(), worker?.end(), webhook?.end(), appMember?.end(), owner?.end()]);
  });

  it.each([
    ['worker', worker!, 'app_worker'],
    ['webhook', webhook!, 'app_webhook'],
  ])('%s LOGIN has exactly one safe outbound membership and no inbound members', async (_kind, pool, expected) => {
    const result = await pool.query<{
      currentPrincipal: string; sessionPrincipal: string; superuser: boolean; bypassRls: boolean;
      createDb: boolean; createRole: boolean; replication: boolean; outbound: number; expected: number;
      membershipInherit: boolean; membershipSet: boolean; inbound: number;
    }>(`SELECT current_user AS "currentPrincipal",session_user AS "sessionPrincipal",r.rolsuper AS superuser,
      r.rolbypassrls AS "bypassRls",r.rolcreatedb AS "createDb",r.rolcreaterole AS "createRole",r.rolreplication AS replication,
      (SELECT count(*)::int FROM pg_auth_members m WHERE m.member=r.oid) AS outbound,
      (SELECT count(*)::int FROM pg_auth_members m JOIN pg_roles p ON p.oid=m.roleid WHERE m.member=r.oid AND p.rolname=$1) AS expected,
      COALESCE((SELECT bool_and(m.inherit_option) FROM pg_auth_members m JOIN pg_roles p ON p.oid=m.roleid
        WHERE m.member=r.oid AND p.rolname=$1),false) AS "membershipInherit",
      COALESCE((SELECT bool_or(m.set_option) FROM pg_auth_members m JOIN pg_roles p ON p.oid=m.roleid
        WHERE m.member=r.oid AND p.rolname=$1),true) AS "membershipSet",
      (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid=r.oid) AS inbound
      FROM pg_roles r WHERE r.rolname=current_user`, [expected]);
    expect(result.rows[0]).toMatchObject({
      currentPrincipal: result.rows[0]?.sessionPrincipal,
      superuser: false, bypassRls: false, createDb: false, createRole: false, replication: false,
      outbound: 1, expected: 1, membershipInherit: true, membershipSet: false, inbound: 0,
    });
  });

  it('app_rls cannot invoke worker or webhook primitives after spoofing every accepted GUC', async () => {
    const tenantId = randomUUID();
    const intentId = randomUUID();
    const client = await runtime!.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id',$1,true),set_config('app.current_actor_id','worker:spoofed',true),
        set_config('app.current_actor_role','WORKER',true),set_config('app.current_context_source','worker',true)`, [tenantId]);
      await expectDenied(() => client.query('SELECT app_reconcile_stale_review_request_claims($1::uuid)', [tenantId]));
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id',$1,true),set_config('app.current_actor_id','webhook:spoofed',true),
        set_config('app.current_actor_role','WEBHOOK',true),set_config('app.current_context_source','webhook',true)`, [tenantId]);
      await expectDenied(() => client.query(`SELECT app_record_review_request_callback($1::uuid,$2::uuid,'twilio','AC1234567890123456',
        'SM1234567890123456:delivered','SM1234567890123456',$3,'delivered','request','127.0.0.1',NULL)`,
      [tenantId, intentId, 'a'.repeat(64)]));
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('dedicated principals deny no-context and cross-purpose primitive calls', async () => {
    const tenantId = randomUUID();
    await expectDenied(() => worker!.query('SELECT app_reconcile_stale_review_request_claims($1::uuid)', [tenantId]));
    await expectDenied(() => worker!.query(`SELECT app_record_review_request_callback($1::uuid,$2::uuid,'twilio','AC1234567890123456',
      'SM1234567890123456:delivered','SM1234567890123456',$3,'delivered','request','127.0.0.1',NULL)`,
    [tenantId, randomUUID(), 'a'.repeat(64)]));
    await expectDenied(() => webhook!.query('SELECT app_reconcile_stale_review_request_claims($1::uuid)', [tenantId]));
  });

  it('app_rls has no direct INSERT authority over cases or review requests', async () => {
    await expectDenied(() => runtime!.query('INSERT INTO "ReputationCase" DEFAULT VALUES'));
    await expectDenied(() => runtime!.query('INSERT INTO "ReviewRequest" DEFAULT VALUES'));
  });

  it('governed app primitives work while SET ROLE and inherited-member direct DML remain trigger-denied', async () => {
    const appRoleName = process.env.RLS_DISPOSABLE_APP_MEMBER_ROLE!;
    const workerRoleName = process.env.RLS_DISPOSABLE_WORKER_ROLE!;
    const webhookRoleName = process.env.RLS_DISPOSABLE_WEBHOOK_ROLE!;
    expect(appRoleName).toMatch(/^cc_rlsa_[a-f0-9]{12}$/);
    expect(workerRoleName).toMatch(/^cc_rlsw_[a-f0-9]{12}$/);
    expect(webhookRoleName).toMatch(/^cc_rlsh_[a-f0-9]{12}$/);
    const tenantId = randomUUID();
    const branchId = randomUUID();
    const actorId = randomUUID();
    await owner!.query(`INSERT INTO "Tenant"(id,name,slug,status,"updatedAt") VALUES($1,'Role guard test',$2,'active',now())`,
      [tenantId, `role-guard-${tenantId.slice(0, 8)}`]);
    await owner!.query(`INSERT INTO "Branch"(id,"tenantId",name,location,active,"updatedAt") VALUES($1,$2,'Main','Test',true,now())`, [branchId, tenantId]);
    await owner!.query(`INSERT INTO "User"(id,"tenantId","branchId",email,"displayName",role,active,"updatedAt")
      VALUES($1,$2,$3,$4,'Admin','ADMIN',true,now())`, [actorId, tenantId, branchId, `${actorId}@test.local`]);

    const governedNoop = async (pool: Pool) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_tenant_id',$1,true),set_config('app.current_actor_id',$2,true),
          set_config('app.current_actor_role','ADMIN',true),set_config('app.current_context_source','request',true)`, [tenantId, actorId]);
        const result = await client.query<{ id: string | null }>(`SELECT app_transition_reputation_case(
          $1,$2,$3,now()::timestamp,'acknowledged','verified test reason','role-guard','127.0.0.1','test') AS id`,
        [tenantId, actorId, randomUUID()]);
        expect(result.rows[0]?.id).toBeNull();
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally { client.release(); }
    };

    // Both production-shaped direct LOGIN membership and the owner test
    // harness's SET ROLE app_rls path must retain primitive access.
    await governedNoop(appMember!);
    await governedNoop(runtime!);

    const expectReviewInsertDenied = async (pool: Pool) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_tenant_id',$1,true),set_config('app.current_actor_id',$2,true),
          set_config('app.current_actor_role','ADMIN',true),set_config('app.current_context_source','request',true)`, [tenantId, actorId]);
        await expectDenied(() => client.query(`INSERT INTO "Review"(id,"tenantId","branchId",rating,text,platform,sentiment,
          responded,"responseStatus","updatedAt") VALUES($1,$2,$3,5,'forbidden external row','google','positive',false,'unresponded',now())`,
        [randomUUID(), tenantId, branchId]));
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    };
    await expectReviewInsertDenied(appMember!);
    await expectReviewInsertDenied(runtime!);

    await owner!.query(`GRANT INSERT, UPDATE, DELETE ON "ReputationCase", "ReviewRequest" TO app_rls`);
    await owner!.query(`GRANT INSERT, UPDATE, DELETE ON "ReputationCase", "ReviewRequest" TO "${workerRoleName}", "${webhookRoleName}"`);
    try {
      const privilege = await appMember!.query<{ insertCase: boolean; insertRequest: boolean }>(
        `SELECT has_table_privilege(current_user,'public."ReputationCase"','INSERT') AS "insertCase",
          has_table_privilege(current_user,'public."ReviewRequest"','INSERT') AS "insertRequest"`,
      );
      expect(privilege.rows[0]).toEqual({ insertCase: true, insertRequest: true });
      await expectDenied(() => appMember!.query('INSERT INTO "ReputationCase" DEFAULT VALUES'));
      await expectDenied(() => appMember!.query('INSERT INTO "ReviewRequest" DEFAULT VALUES'));
      await expectDenied(() => runtime!.query('INSERT INTO "ReputationCase" DEFAULT VALUES'));
      await expectDenied(() => runtime!.query('INSERT INTO "ReviewRequest" DEFAULT VALUES'));
      await expectDenied(() => worker!.query('INSERT INTO "ReputationCase" DEFAULT VALUES'));
      await expectDenied(() => webhook!.query('INSERT INTO "ReviewRequest" DEFAULT VALUES'));
    } finally {
      await owner!.query(`REVOKE INSERT, UPDATE, DELETE ON "ReputationCase", "ReviewRequest" FROM app_rls`);
      await owner!.query(`REVOKE INSERT, UPDATE, DELETE ON "ReputationCase", "ReviewRequest" FROM "${workerRoleName}", "${webhookRoleName}"`);
    }
  });
});
