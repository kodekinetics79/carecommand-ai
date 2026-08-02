import { randomBytes } from 'node:crypto';
import { Client, Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { provisionReviewDeliveryRoles } from '../scripts/provisionReviewDeliveryRoles';

const ownerUrl = process.env.SYNTHETIC_DATABASE_URL;
const suite = ownerUrl && process.env.RLS_DISPOSABLE_DB ? describe.sequential : describe.skip;

function directUrl(base: string, login: string, secret: string): string {
  const url = new URL(base);
  url.username = login;
  url.password = secret;
  url.searchParams.delete('options');
  return url.toString();
}

suite('review delivery production role provisioning and rotation', () => {
  it('terminates the materialized old session set, rejects old secrets, and accepts new least-privilege sessions', async () => {
    const suffix = randomBytes(6).toString('hex');
    const worker = `cc_provw_${suffix}`;
    const webhook = `cc_provh_${suffix}`;
    const oldWorkerSecret = `old-worker-${randomBytes(24).toString('hex')}`;
    const oldWebhookSecret = `old-webhook-${randomBytes(24).toString('hex')}`;
    const newWorkerSecret = `new-worker-${randomBytes(24).toString('hex')}`;
    const newWebhookSecret = `new-webhook-${randomBytes(24).toString('hex')}`;
    const admin = new Pool({ connectionString: ownerUrl, max: 1 });
    const oldWorker = new Client({ connectionString: directUrl(ownerUrl!, worker, oldWorkerSecret) });
    const oldWebhook = new Client({ connectionString: directUrl(ownerUrl!, webhook, oldWebhookSecret) });
    const newWorker = new Client({ connectionString: directUrl(ownerUrl!, worker, newWorkerSecret) });
    const newWebhook = new Client({ connectionString: directUrl(ownerUrl!, webhook, newWebhookSecret) });
    // pg emits a connection-level error after the in-flight query receives the
    // administrative 57P01. The query assertions below prove the termination;
    // consume the companion connection event so it is not an unhandled error.
    oldWorker.on('error', () => undefined);
    oldWebhook.on('error', () => undefined);
    try {
      await expect(provisionReviewDeliveryRoles({
        acknowledgement: 'I_ACKNOWLEDGE_CLUSTER_ROLE_DDL', adminUrl: ownerUrl!,
        workerLogin: worker, workerPassword: oldWorkerSecret,
        webhookLogin: webhook, webhookPassword: oldWebhookSecret,
      })).resolves.toEqual({ terminatedSessions: 0 });
      await Promise.all([oldWorker.connect(), oldWebhook.connect()]);
      await expect(oldWorker.query('SELECT current_user')).resolves.toMatchObject({ rows: [{ current_user: worker }] });
      await expect(oldWebhook.query('SELECT current_user')).resolves.toMatchObject({ rows: [{ current_user: webhook }] });
      const workerTermination = expect(oldWorker.query('SELECT pg_sleep(30)')).rejects.toMatchObject({ code: '57P01' });
      const webhookTermination = expect(oldWebhook.query('SELECT pg_sleep(30)')).rejects.toMatchObject({ code: '57P01' });

      await expect(provisionReviewDeliveryRoles({
        acknowledgement: 'I_ACKNOWLEDGE_CLUSTER_ROLE_DDL', adminUrl: ownerUrl!,
        workerLogin: worker, workerPassword: newWorkerSecret,
        webhookLogin: webhook, webhookPassword: newWebhookSecret,
      })).resolves.toEqual({ terminatedSessions: 2 });
      await Promise.all([workerTermination, webhookTermination]);

      for (const [login, secret] of [[worker, oldWorkerSecret], [webhook, oldWebhookSecret]]) {
        const stale = new Client({ connectionString: directUrl(ownerUrl!, login, secret) });
        await expect(stale.connect()).rejects.toMatchObject({ code: '28P01' });
        await stale.end().catch(() => undefined);
      }

      await Promise.all([newWorker.connect(), newWebhook.connect()]);
      for (const [client, login, group] of [[newWorker, worker, 'app_worker'], [newWebhook, webhook, 'app_webhook']] as const) {
        const posture = await client.query(`SELECT current_user AS current,session_user AS session,r.rolcanlogin AS login,
          r.rolsuper AS superuser,r.rolbypassrls AS "bypassRls",r.rolcreatedb AS "createDb",
          r.rolcreaterole AS "createRole",r.rolreplication AS replication,
          shobj_description(r.oid,'pg_authid') AS marker,
          (SELECT jsonb_agg(jsonb_build_object('role',p.rolname,'inherit',m.inherit_option,'set',m.set_option,'admin',m.admin_option))
            FROM pg_auth_members m JOIN pg_roles p ON p.oid=m.roleid WHERE m.member=r.oid) AS memberships
          FROM pg_roles r WHERE r.rolname=current_user`);
        expect(posture.rows[0]).toMatchObject({
          current: login, session: login, login: true, superuser: false, bypassRls: false,
          createDb: false, createRole: false, replication: false,
          marker: expect.stringContaining(`carecommand:review-delivery-login:v1:database-oid=`),
          memberships: [{ role: group, inherit: true, set: false, admin: false }],
        });
      }
    } finally {
      await Promise.all([oldWorker.end().catch(() => undefined), oldWebhook.end().catch(() => undefined),
        newWorker.end().catch(() => undefined), newWebhook.end().catch(() => undefined)]);
      await admin.query(`REVOKE app_worker FROM "${worker}"`).catch(() => undefined);
      await admin.query(`REVOKE app_webhook FROM "${webhook}"`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${worker}"`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${webhook}"`).catch(() => undefined);
      await admin.end();
    }
  });

  it('quarantines both logins and terminates exact sessions after a forced post-commit termination failure', async () => {
    const suffix = randomBytes(6).toString('hex');
    const worker = `cc_failw_${suffix}`;
    const webhook = `cc_failh_${suffix}`;
    const oldWorkerSecret = `old-worker-${randomBytes(24).toString('hex')}`;
    const oldWebhookSecret = `old-webhook-${randomBytes(24).toString('hex')}`;
    const newWorkerSecret = `new-worker-${randomBytes(24).toString('hex')}`;
    const newWebhookSecret = `new-webhook-${randomBytes(24).toString('hex')}`;
    const recoveryWorkerSecret = `recovery-worker-${randomBytes(24).toString('hex')}`;
    const recoveryWebhookSecret = `recovery-webhook-${randomBytes(24).toString('hex')}`;
    const admin = new Pool({ connectionString: ownerUrl, max: 1 });
    const oldWorker = new Client({ connectionString: directUrl(ownerUrl!, worker, oldWorkerSecret) });
    const oldWebhook = new Client({ connectionString: directUrl(ownerUrl!, webhook, oldWebhookSecret) });
    const recoveredWorker = new Client({ connectionString: directUrl(ownerUrl!, worker, recoveryWorkerSecret) });
    const recoveredWebhook = new Client({ connectionString: directUrl(ownerUrl!, webhook, recoveryWebhookSecret) });
    oldWorker.on('error', () => undefined);
    oldWebhook.on('error', () => undefined);
    try {
      await provisionReviewDeliveryRoles({
        acknowledgement: 'I_ACKNOWLEDGE_CLUSTER_ROLE_DDL', adminUrl: ownerUrl!,
        workerLogin: worker, workerPassword: oldWorkerSecret,
        webhookLogin: webhook, webhookPassword: oldWebhookSecret,
      });
      await Promise.all([oldWorker.connect(), oldWebhook.connect()]);
      const workerTermination = expect(oldWorker.query('SELECT pg_sleep(30)')).rejects.toMatchObject({ code: '57P01' });
      const webhookTermination = expect(oldWebhook.query('SELECT pg_sleep(30)')).rejects.toMatchObject({ code: '57P01' });
      await expect(provisionReviewDeliveryRoles({
        acknowledgement: 'I_ACKNOWLEDGE_CLUSTER_ROLE_DDL', adminUrl: ownerUrl!,
        workerLogin: worker, workerPassword: newWorkerSecret,
        webhookLogin: webhook, webhookPassword: newWebhookSecret,
      }, { forcePrimaryTerminationFailure: true })).rejects.toThrow(
        'both review-delivery roles were quarantined NOLOGIN with NULL passwords and exact sessions terminated',
      );
      await Promise.all([workerTermination, webhookTermination]);
      const quarantine = await admin.query(`SELECT rolname,rolcanlogin,rolpassword IS NULL AS "passwordNull"
        FROM pg_authid WHERE rolname=ANY($1::text[]) ORDER BY rolname`, [[worker, webhook]]);
      expect(quarantine.rows).toEqual([
        { rolname: webhook, rolcanlogin: false, passwordNull: true },
        { rolname: worker, rolcanlogin: false, passwordNull: true },
      ].sort((left, right) => left.rolname.localeCompare(right.rolname)));
      for (const [login, secret] of [
        [worker, oldWorkerSecret], [worker, newWorkerSecret],
        [webhook, oldWebhookSecret], [webhook, newWebhookSecret],
      ]) {
        const denied = new Client({ connectionString: directUrl(ownerUrl!, login, secret) });
        try {
          await denied.connect();
          throw new Error('quarantined role unexpectedly authenticated');
        } catch (error) {
          expect(['28000', '28P01']).toContain((error as { code?: string }).code);
        }
        await denied.end().catch(() => undefined);
      }

      await expect(provisionReviewDeliveryRoles({
        acknowledgement: 'I_ACKNOWLEDGE_CLUSTER_ROLE_DDL', adminUrl: ownerUrl!,
        workerLogin: worker, workerPassword: recoveryWorkerSecret,
        webhookLogin: webhook, webhookPassword: recoveryWebhookSecret,
      })).resolves.toEqual({ terminatedSessions: 0 });
      await Promise.all([recoveredWorker.connect(), recoveredWebhook.connect()]);
      for (const [client, login, group] of [
        [recoveredWorker, worker, 'app_worker'], [recoveredWebhook, webhook, 'app_webhook'],
      ] as const) {
        const posture = await client.query(`SELECT current_user AS current,session_user AS session,r.rolcanlogin AS login,
          r.rolsuper AS superuser,r.rolbypassrls AS "bypassRls",r.rolcreatedb AS "createDb",
          r.rolcreaterole AS "createRole",r.rolreplication AS replication,
          shobj_description(r.oid,'pg_authid') AS marker,
          (SELECT jsonb_agg(jsonb_build_object('role',p.rolname,'inherit',m.inherit_option,'set',m.set_option,'admin',m.admin_option))
            FROM pg_auth_members m JOIN pg_roles p ON p.oid=m.roleid WHERE m.member=r.oid) AS memberships
          FROM pg_roles r WHERE r.rolname=current_user`);
        expect(posture.rows[0]).toMatchObject({
          current: login, session: login, login: true, superuser: false, bypassRls: false,
          createDb: false, createRole: false, replication: false,
          marker: expect.stringContaining(`carecommand:review-delivery-login:v1:database-oid=`),
          memberships: [{ role: group, inherit: true, set: false, admin: false }],
        });
      }
    } finally {
      await Promise.all([oldWorker.end().catch(() => undefined), oldWebhook.end().catch(() => undefined),
        recoveredWorker.end().catch(() => undefined), recoveredWebhook.end().catch(() => undefined)]);
      await admin.query(`REVOKE app_worker FROM "${worker}"`).catch(() => undefined);
      await admin.query(`REVOKE app_webhook FROM "${webhook}"`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${worker}"`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${webhook}"`).catch(() => undefined);
      await admin.end();
    }
  });

  it('refuses to recover an otherwise safe unmarked cluster-global NOLOGIN role', async () => {
    const suffix = randomBytes(6).toString('hex');
    const worker = `cc_rawuw_${suffix}`;
    const webhook = `cc_rawuh_${suffix}`;
    const webhookSecret = `raw-webhook-${randomBytes(24).toString('hex')}`;
    const admin = new Pool({ connectionString: ownerUrl, max: 1 });
    try {
      await admin.query(`CREATE ROLE "${worker}" NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT PASSWORD NULL`);
      await admin.query(`CREATE ROLE "${webhook}" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT PASSWORD '${webhookSecret}'`);
      const before = await admin.query(`SELECT rolname,rolpassword FROM pg_authid WHERE rolname=ANY($1::text[]) ORDER BY rolname`, [[worker, webhook]]);
      await expect(provisionReviewDeliveryRoles({
        acknowledgement: 'I_ACKNOWLEDGE_CLUSTER_ROLE_DDL', adminUrl: ownerUrl!,
        workerLogin: worker, workerPassword: `replacement-${randomBytes(24).toString('hex')}`,
        webhookLogin: webhook, webhookPassword: `replacement-${randomBytes(24).toString('hex')}`,
      })).rejects.toThrow("is not marked as this database's managed review-delivery login; refusing rotation");
      const after = await admin.query(`SELECT rolname,rolpassword FROM pg_authid WHERE rolname=ANY($1::text[]) ORDER BY rolname`, [[worker, webhook]]);
      expect(after.rows).toEqual(before.rows);
    } finally {
      await admin.query(`DROP ROLE IF EXISTS "${worker}"`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${webhook}"`).catch(() => undefined);
      await admin.end();
    }
  });

  it('refuses managed NOLOGIN recovery when a password remains', async () => {
    const suffix = randomBytes(6).toString('hex');
    const worker = `cc_retainedw_${suffix}`;
    const webhook = `cc_retainedh_${suffix}`;
    const workerSecret = `worker-${randomBytes(24).toString('hex')}`;
    const webhookSecret = `webhook-${randomBytes(24).toString('hex')}`;
    const retainedSecret = `retained-${randomBytes(24).toString('hex')}`;
    const admin = new Pool({ connectionString: ownerUrl, max: 1 });
    try {
      await provisionReviewDeliveryRoles({
        acknowledgement: 'I_ACKNOWLEDGE_CLUSTER_ROLE_DDL', adminUrl: ownerUrl!,
        workerLogin: worker, workerPassword: workerSecret,
        webhookLogin: webhook, webhookPassword: webhookSecret,
      });
      await admin.query(`ALTER ROLE "${worker}" NOLOGIN PASSWORD '${retainedSecret}'`);
      const before = await admin.query(`SELECT rolcanlogin,rolpassword FROM pg_authid WHERE rolname=$1`, [worker]);
      expect(before.rows[0]).toMatchObject({ rolcanlogin: false });
      expect(before.rows[0]?.rolpassword).not.toBeNull();

      await expect(provisionReviewDeliveryRoles({
        acknowledgement: 'I_ACKNOWLEDGE_CLUSTER_ROLE_DDL', adminUrl: ownerUrl!,
        workerLogin: worker, workerPassword: `replacement-${randomBytes(24).toString('hex')}`,
        webhookLogin: webhook, webhookPassword: `replacement-${randomBytes(24).toString('hex')}`,
      })).rejects.toThrow('is NOLOGIN but retains a password; refusing unmanaged recovery');
      const after = await admin.query(`SELECT rolcanlogin,rolpassword FROM pg_authid WHERE rolname=$1`, [worker]);
      expect(after.rows).toEqual(before.rows);
    } finally {
      await admin.query(`REVOKE app_worker FROM "${worker}"`).catch(() => undefined);
      await admin.query(`REVOKE app_webhook FROM "${webhook}"`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${worker}"`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${webhook}"`).catch(() => undefined);
      await admin.end();
    }
  });
});
