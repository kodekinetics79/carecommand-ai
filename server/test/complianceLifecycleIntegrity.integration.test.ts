import 'dotenv/config';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { Prisma } from '../generated/prisma/client';

vi.mock('../workers/queues', () => ({
  redisConnection: {},
  autopilotQueue: { client: Promise.resolve(undefined), add: async () => undefined },
  enqueueAutopilotExecution: async () => undefined,
  complianceQueue: { add: async () => undefined },
  registerComplianceSchedules: async () => undefined,
  campaignQueue: { add: async () => undefined },
  registerCampaignSchedules: async () => undefined,
}));

const { buildApp } = await import('../app');
const { fixtureDb: db } = await import('./helpers/fixtureDb');
const { recomputeEntitlements } = await import('../lib/entitlements');
const { PLANS } = await import('../modules/subscriptions/catalog');
const { runEvidenceExpiry, runBackupPlaceholder, runAccessReviewReminder } = await import('../modules/compliance/jobs');

let app!: FastifyInstance;
const auditFaults: Array<{ trigger: string; fn: string }> = [];

async function ensureEnterprisePlan() {
  const definition = PLANS.find(plan => plan.key === 'enterprise')!;
  const plan = await db.subscriptionPlan.upsert({
    where: { key: definition.key },
    update: {},
    create: { key: definition.key, name: definition.name, description: definition.description, tier: definition.tier },
  });
  for (const feature of definition.features) {
    await db.subscriptionPlanFeature.upsert({
      where: { planId_featureKey: { planId: plan.id, featureKey: feature.featureKey } },
      update: { included: true, limitValue: feature.limitValue, note: feature.note },
      create: { planId: plan.id, featureKey: feature.featureKey, included: true, limitValue: feature.limitValue, note: feature.note },
    });
  }
  return plan;
}

async function makeTenant() {
  const tenantId = randomUUID();
  await db.tenant.create({ data: { id: tenantId, name: `Compliance ${tenantId.slice(0, 6)}`, slug: `compliance-${tenantId.slice(0, 8)}` } });
  const plan = await ensureEnterprisePlan();
  await db.tenantSubscription.create({ data: { tenantId, planId: plan.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(tenantId, db);
  const owner = await db.user.create({
    data: { tenantId, email: `owner-${tenantId.slice(0, 8)}@compliance.test`, displayName: '@Formula Owner', role: 'OWNER', active: true },
  });
  const auditor = await db.user.create({
    data: { tenantId, email: `auditor-${tenantId.slice(0, 8)}@compliance.test`, displayName: 'Independent Auditor', role: 'AUDITOR', active: true },
  });
  const framework = await db.complianceFramework.create({
    data: { tenantId, key: `internal-${tenantId.slice(0, 8)}`, name: 'Internal Test Baseline', description: 'Readiness evidence test', weight: 1 },
  });
  const control = await db.complianceControl.create({
    data: { tenantId, frameworkId: framework.id, categoryKey: 'audit', controlKey: 'audit-integrity', title: 'Audit integrity', description: 'Executable evidence', status: 'IMPLEMENTED' },
  });
  const token = (user: { id: string; role: string }) => app.jwt.sign({ userId: user.id, tenantId, role: user.role, type: 'access', sessionIssuedAtMs: Date.now() });
  return { tenantId, owner, auditor, framework, control, ownerToken: token(owner), auditorToken: token(auditor) };
}

const headers = (token: string) => ({ authorization: `Bearer ${token}` });

async function withAppRls<T>(
  tenantId: string,
  actorUserId: string,
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`
      SELECT
        set_config('app.current_tenant_id', ${tenantId}, true),
        set_config('app.current_actor_id', ${actorUserId}, true),
        set_config('app.current_actor_role', 'OWNER', true),
        set_config('app.current_context_source', 'request', true)
    `;
    await tx.$executeRawUnsafe('SET LOCAL ROLE app_rls');
    return operation(tx);
  });
}

function evidenceRowHash(input: {
  tenantId: string;
  evidenceId: string;
  version: number;
  changeType: string;
  contentHash: string;
  prevHash: string | null;
  actorUserId: string;
}) {
  return createHash('sha256').update(
    `${input.tenantId}|${input.evidenceId}|${input.version}|${input.changeType}|${input.contentHash}|${input.prevHash ?? ''}|${input.actorUserId}`,
  ).digest('hex');
}

async function failAudit(tenantId: string, action: string) {
  const suffix = randomUUID().replaceAll('-', '');
  const fn = `test_compliance_audit_fault_fn_${suffix}`;
  const trigger = `test_compliance_audit_fault_trg_${suffix}`;
  await db.$executeRawUnsafe(`
    CREATE FUNCTION public."${fn}"() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN
      IF NEW."tenantId" = '${tenantId}'::uuid AND NEW.action = '${action}' THEN
        RAISE EXCEPTION 'injected compliance audit failure';
      END IF;
      RETURN NEW;
    END $body$;
  `);
  await db.$executeRawUnsafe(`CREATE TRIGGER "${trigger}" BEFORE INSERT ON public."AuditEvent" FOR EACH ROW EXECUTE FUNCTION public."${fn}"()`);
  auditFaults.push({ trigger, fn });
}

async function removeAuditFaults() {
  while (auditFaults.length) {
    const fault = auditFaults.pop()!;
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${fault.trigger}" ON public."AuditEvent"`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public."${fault.fn}"()`);
  }
}

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterEach(removeAuditFaults);
afterAll(async () => {
  await removeAuditFaults();
  await app?.close();
  await db.$disconnect();
});

describe('compliance evidence and readiness integrity', () => {
  it('does not guess deployed RLS posture or retain stale rollout language in operator copy', () => {
    const screen = readFileSync(new URL('../../src/pages/ComplianceCenter.tsx', import.meta.url), 'utf8');
    const baseline = readFileSync(new URL('../modules/compliance/baseline.ts', import.meta.url), 'utf8');
    expect(screen).not.toContain('Database RLS rollout in progress');
    expect(screen).toContain('This screen does not infer deployed database isolation');
    expect(baseline).not.toContain('RLS enabled on selected tables, expansion in progress');
    expect(baseline).toContain('deployed topology and runtime-role grants require environment-bound release evidence');
  });

  it('requires verifiable source data for approval and scores implemented controls only with current approved evidence', async () => {
    const tenant = await makeTenant();
    const before = await app.inject({ method: 'GET', url: '/v1/compliance/dashboard', headers: headers(tenant.ownerToken) });
    expect(before.statusCode).toBe(200);
    expect(before.json().overallReadinessScore).toBe(0);
    expect(before.json().scoreBasis).toBe('recorded_status_plus_current_approved_evidence');

    const unverifiable = await app.inject({
      method: 'POST', url: '/v1/compliance/evidence', headers: headers(tenant.ownerToken),
      payload: { title: 'Unverifiable claim', reviewStatus: 'APPROVED', controlIds: [tenant.control.id] },
    });
    expect(unverifiable.statusCode).toBe(409);

    const approved = await app.inject({
      method: 'POST', url: '/v1/compliance/evidence', headers: headers(tenant.ownerToken),
      payload: {
        title: 'Validated test evidence', reviewStatus: 'APPROVED', externalUrl: 'https://evidence.example/control',
        contentHash: 'a'.repeat(64), controlIds: [tenant.control.id],
      },
    });
    expect(approved.statusCode).toBe(201);
    const after = await app.inject({ method: 'GET', url: '/v1/compliance/dashboard', headers: headers(tenant.auditorToken) });
    expect(after.json().overallReadinessScore).toBe(100);
    expect(after.json().missingEvidenceCount).toBe(0);
  });

  it('serializes concurrent evidence edits, binds the whole snapshot, and resets approval after content changes', async () => {
    const tenant = await makeTenant();
    const created = await app.inject({
      method: 'POST', url: '/v1/compliance/evidence', headers: headers(tenant.ownerToken),
      payload: { title: 'Concurrent evidence', externalUrl: 'https://evidence.example/concurrent', contentHash: 'b'.repeat(64), controlIds: [tenant.control.id] },
    });
    expect(created.statusCode).toBe(201);
    const evidence = created.json();
    const update = (title: string) => app.inject({
      method: 'PATCH', url: `/v1/compliance/evidence/${evidence.id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: evidence.updatedAt, title },
    });
    const responses = await Promise.all([update('Concurrent evidence A'), update('Concurrent evidence B')]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409]);
    const winner = responses.find(response => response.statusCode === 200)!.json();

    const approved = await app.inject({
      method: 'PATCH', url: `/v1/compliance/evidence/${evidence.id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: winner.updatedAt, reviewStatus: 'APPROVED' },
    });
    expect(approved.statusCode).toBe(200);
    const changed = await app.inject({
      method: 'PATCH', url: `/v1/compliance/evidence/${evidence.id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: approved.json().updatedAt, title: 'Materially changed evidence' },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().reviewStatus).toBe('PENDING');

    const versions = await db.complianceEvidenceVersion.findMany({ where: { tenantId: tenant.tenantId, evidenceId: evidence.id }, orderBy: { version: 'asc' } });
    expect(versions).toHaveLength(4);
    expect(new Set(versions.map(version => version.contentHash)).size).toBe(4);
    expect(versions.slice(1).every((version, index) => version.prevHash === versions[index]!.rowHash)).toBe(true);
  });

  it('rejects foreign-tenant control links and protects version rows from tenant-runtime mutation', async () => {
    const tenant = await makeTenant();
    const foreign = await makeTenant();
    const linked = await app.inject({
      method: 'POST', url: '/v1/compliance/evidence', headers: headers(tenant.ownerToken),
      payload: { title: 'Foreign link attempt', controlIds: [foreign.control.id] },
    });
    expect(linked.statusCode).toBe(400);
    const privileges = await db.$queryRaw<Array<{ canUpdate: boolean; canDelete: boolean }>>`
      SELECT has_table_privilege('app_rls', 'public."ComplianceEvidenceVersion"', 'UPDATE') AS "canUpdate",
             has_table_privilege('app_rls', 'public."ComplianceEvidenceVersion"', 'DELETE') AS "canDelete"
    `;
    expect(privileges[0]).toEqual({ canUpdate: false, canDelete: false });
  });

  it('rejects forged evidence chains through direct app_rls writes and accepts only a legitimate append', async () => {
    const tenant = await makeTenant();
    const foreign = await makeTenant();
    const evidence = await db.complianceEvidence.create({
      data: { tenantId: tenant.tenantId, title: 'Direct runtime chain boundary' },
    });
    const foreignEvidence = await db.complianceEvidence.create({
      data: { tenantId: foreign.tenantId, title: 'Foreign runtime chain boundary' },
    });
    const zeroHash = '0'.repeat(64);

    const insert = (
      tx: Prisma.TransactionClient,
      input: {
        tenantId?: string;
        evidenceId?: string;
        version?: number;
        changeType?: string;
        contentHash: string;
        prevHash?: string | null;
        rowHash: string;
        actorUserId?: string | null;
      },
    ) => tx.$executeRaw`
      INSERT INTO "ComplianceEvidenceVersion" (
        id, "tenantId", "evidenceId", version, "changeType", "contentHash", "prevHash", "rowHash", "actorUserId"
      ) VALUES (
        ${randomUUID()}::uuid,
        ${input.tenantId ?? tenant.tenantId}::uuid,
        ${input.evidenceId ?? evidence.id}::uuid,
        ${input.version ?? 1},
        ${input.changeType ?? 'created'},
        ${input.contentHash},
        ${input.prevHash ?? null},
        ${input.rowHash},
        ${input.actorUserId === undefined ? tenant.owner.id : input.actorUserId}::uuid
      )
    `;

    await expect(withAppRls(tenant.tenantId, tenant.owner.id, tx => insert(tx, {
      contentHash: zeroHash,
      rowHash: zeroHash,
      actorUserId: null,
    }))).rejects.toThrow(/actor|required|null/i);

    await expect(withAppRls(tenant.tenantId, tenant.owner.id, tx => insert(tx, {
      contentHash: 'not-a-sha256',
      rowHash: zeroHash,
    }))).rejects.toThrow(/hash input malformed/i);

    await expect(withAppRls(tenant.tenantId, tenant.owner.id, tx => insert(tx, {
      contentHash: zeroHash,
      rowHash: 'not-a-sha256',
    }))).rejects.toThrow(/hash input malformed/i);

    const falseSnapshotRowHash = evidenceRowHash({
      tenantId: tenant.tenantId,
      evidenceId: evidence.id,
      version: 1,
      changeType: 'created',
      contentHash: zeroHash,
      prevHash: null,
      actorUserId: tenant.owner.id,
    });
    await expect(withAppRls(tenant.tenantId, tenant.owner.id, tx => insert(tx, {
      contentHash: zeroHash,
      rowHash: falseSnapshotRowHash,
    }))).rejects.toThrow(/snapshot hash mismatch/i);

    await expect(withAppRls(tenant.tenantId, tenant.owner.id, tx => insert(tx, {
      contentHash: zeroHash,
      rowHash: zeroHash,
      actorUserId: tenant.auditor.id,
    }))).rejects.toThrow(/actor context mismatch/i);

    await expect(withAppRls(tenant.tenantId, tenant.owner.id, tx => insert(tx, {
      tenantId: foreign.tenantId,
      evidenceId: foreignEvidence.id,
      contentHash: zeroHash,
      rowHash: zeroHash,
      actorUserId: foreign.owner.id,
    }))).rejects.toThrow(/tenant context denied|row-level security/i);

    await expect(db.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE app_rls');
      await insert(tx, { contentHash: zeroHash, rowHash: zeroHash });
    })).rejects.toThrow(/tenant context denied|row-level security/i);

    const legitimate = await withAppRls(tenant.tenantId, tenant.owner.id, async tx => {
      const snapshots = await tx.$queryRaw<Array<{ contentHash: string }>>`
        SELECT public.compliance_evidence_snapshot_hash(${tenant.tenantId}::uuid, ${evidence.id}::uuid) AS "contentHash"
      `;
      const contentHash = snapshots[0]!.contentHash;
      const rowHash = evidenceRowHash({
        tenantId: tenant.tenantId,
        evidenceId: evidence.id,
        version: 1,
        changeType: 'created',
        contentHash,
        prevHash: null,
        actorUserId: tenant.owner.id,
      });
      await insert(tx, { contentHash, rowHash });
      return { contentHash, rowHash };
    });
    expect(await db.complianceEvidenceVersion.count({ where: { evidenceId: evidence.id } })).toBe(1);

    const wrongSequenceHash = evidenceRowHash({
      tenantId: tenant.tenantId,
      evidenceId: evidence.id,
      version: 3,
      changeType: 'updated',
      contentHash: legitimate.contentHash,
      prevHash: legitimate.rowHash,
      actorUserId: tenant.owner.id,
    });
    await expect(withAppRls(tenant.tenantId, tenant.owner.id, tx => insert(tx, {
      version: 3,
      changeType: 'updated',
      contentHash: legitimate.contentHash,
      prevHash: legitimate.rowHash,
      rowHash: wrongSequenceHash,
    }))).rejects.toThrow(/chain conflict/i);

    const wrongPriorHash = evidenceRowHash({
      tenantId: tenant.tenantId,
      evidenceId: evidence.id,
      version: 2,
      changeType: 'updated',
      contentHash: legitimate.contentHash,
      prevHash: zeroHash,
      actorUserId: tenant.owner.id,
    });
    await expect(withAppRls(tenant.tenantId, tenant.owner.id, tx => insert(tx, {
      version: 2,
      changeType: 'updated',
      contentHash: legitimate.contentHash,
      prevHash: zeroHash,
      rowHash: wrongPriorHash,
    }))).rejects.toThrow(/chain conflict/i);
  });
});

describe('compliance mutation and lifecycle safety', () => {
  it('rolls back a risk write when its mandatory audit receipt cannot persist', async () => {
    const tenant = await makeTenant();
    await failAudit(tenant.tenantId, 'compliance.risk.created');
    const response = await app.inject({
      method: 'POST', url: '/v1/compliance/risks', headers: headers(tenant.ownerToken),
      payload: { title: 'Atomic risk', categoryKey: 'audit', likelihood: 'high', impact: 'high', score: 90 },
    });
    expect(response.statusCode).toBe(500);
    expect(await db.complianceRisk.count({ where: { tenantId: tenant.tenantId, title: 'Atomic risk' } })).toBe(0);
  });

  it('uses optimistic concurrency and terminal resolution for security incidents', async () => {
    const tenant = await makeTenant();
    const created = await app.inject({
      method: 'POST', url: '/v1/compliance/incidents', headers: headers(tenant.ownerToken),
      payload: { title: 'Test incident', severity: 'high', summary: 'Synthetic exercise only' },
    });
    expect(created.statusCode).toBe(201);
    const incident = created.json();
    const resolved = await app.inject({
      method: 'PATCH', url: `/v1/compliance/incidents/${incident.id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: incident.updatedAt, status: 'resolved' },
    });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json().resolvedAt).toBeTruthy();
    const stale = await app.inject({
      method: 'PATCH', url: `/v1/compliance/incidents/${incident.id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: incident.updatedAt, severity: 'critical' },
    });
    expect(stale.statusCode).toBe(409);
    const reopen = await app.inject({
      method: 'PATCH', url: `/v1/compliance/incidents/${incident.id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: resolved.json().updatedAt, status: 'open' },
    });
    expect(reopen.statusCode).toBe(409);
    const rewriteWithoutStatus = await app.inject({
      method: 'PATCH', url: `/v1/compliance/incidents/${incident.id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: resolved.json().updatedAt, severity: 'critical' },
    });
    expect(rewriteWithoutStatus.statusCode).toBe(409);
    const rewriteWithSameStatus = await app.inject({
      method: 'PATCH', url: `/v1/compliance/incidents/${incident.id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: resolved.json().updatedAt, status: 'resolved', summary: 'Attempted rewrite' },
    });
    expect(rewriteWithSameStatus.statusCode).toBe(409);
    await expect(withAppRls(tenant.tenantId, tenant.owner.id, tx => tx.$executeRaw`
      UPDATE "SecurityIncident" SET severity = 'critical' WHERE id = ${incident.id}::uuid
    `)).rejects.toThrow(/terminal row is immutable/i);
    await expect(db.securityIncident.delete({ where: { id: incident.id } })).rejects.toThrow(/terminal row is immutable/i);
  });

  it('creates one access review per tenant-period under concurrent requests', async () => {
    const tenant = await makeTenant();
    const request = () => app.inject({
      method: 'POST', url: '/v1/compliance/access-reviews', headers: headers(tenant.ownerToken),
      payload: { period: '2026-Q3', reviewerUserId: tenant.owner.id },
    });
    const responses = await Promise.all([request(), request()]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([201, 409]);
    expect(await db.accessReview.count({ where: { tenantId: tenant.tenantId, period: '2026-Q3' } })).toBe(1);
  });

  it('keeps remediation tasks tenant-bound and terminal', async () => {
    const tenant = await makeTenant();
    const foreign = await makeTenant();
    const bad = await app.inject({
      method: 'POST', url: '/v1/compliance/tasks', headers: headers(tenant.ownerToken),
      payload: { title: 'Foreign control task', controlId: foreign.control.id },
    });
    expect(bad.statusCode).toBe(400);
    const created = await app.inject({
      method: 'POST', url: '/v1/compliance/tasks', headers: headers(tenant.ownerToken),
      payload: { title: 'Close audit gap', controlId: tenant.control.id, assigneeUserId: tenant.owner.id },
    });
    expect(created.statusCode).toBe(201);
    const completed = await app.inject({
      method: 'PATCH', url: `/v1/compliance/tasks/${created.json().id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: created.json().updatedAt, status: 'COMPLETED' },
    });
    expect(completed.statusCode).toBe(200);
    const reopened = await app.inject({
      method: 'PATCH', url: `/v1/compliance/tasks/${created.json().id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: completed.json().updatedAt, status: 'OPEN' },
    });
    expect(reopened.statusCode).toBe(409);
    const rewriteWithoutStatus = await app.inject({
      method: 'PATCH', url: `/v1/compliance/tasks/${created.json().id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: completed.json().updatedAt, title: 'Rewrite completed task' },
    });
    expect(rewriteWithoutStatus.statusCode).toBe(409);
    const rewriteWithSameStatus = await app.inject({
      method: 'PATCH', url: `/v1/compliance/tasks/${created.json().id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: completed.json().updatedAt, status: 'COMPLETED', description: 'Attempted rewrite' },
    });
    expect(rewriteWithSameStatus.statusCode).toBe(409);
    await expect(withAppRls(tenant.tenantId, tenant.owner.id, tx => tx.$executeRaw`
      UPDATE "ComplianceTask" SET title = 'Runtime rewrite' WHERE id = ${created.json().id}::uuid
    `)).rejects.toThrow(/terminal row is immutable/i);
    await expect(db.complianceTask.delete({ where: { id: created.json().id } })).rejects.toThrow(/terminal row is immutable/i);
  });

  it('makes completed access reviews immutable when status is omitted or unchanged', async () => {
    const tenant = await makeTenant();
    const created = await app.inject({
      method: 'POST', url: '/v1/compliance/access-reviews', headers: headers(tenant.ownerToken),
      payload: { period: '2026-Q4', reviewerUserId: tenant.owner.id },
    });
    expect(created.statusCode).toBe(201);
    const started = await app.inject({
      method: 'PATCH', url: `/v1/compliance/access-reviews/${created.json().id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: created.json().updatedAt, status: 'in_progress', startedAt: new Date().toISOString() },
    });
    expect(started.statusCode).toBe(200);
    const completed = await app.inject({
      method: 'PATCH', url: `/v1/compliance/access-reviews/${created.json().id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: started.json().updatedAt, status: 'completed', findings: { attestation: 'No exceptions in the synthetic review.' } },
    });
    expect(completed.statusCode).toBe(200);

    const omitted = await app.inject({
      method: 'PATCH', url: `/v1/compliance/access-reviews/${created.json().id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: completed.json().updatedAt, period: '2026-Q4-rewritten' },
    });
    expect(omitted.statusCode).toBe(409);
    const unchanged = await app.inject({
      method: 'PATCH', url: `/v1/compliance/access-reviews/${created.json().id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: completed.json().updatedAt, status: 'completed', findings: { attestation: 'Rewritten finding.' } },
    });
    expect(unchanged.statusCode).toBe(409);
    await expect(withAppRls(tenant.tenantId, tenant.owner.id, tx => tx.$executeRaw`
      UPDATE "AccessReview" SET period = 'runtime-rewrite' WHERE id = ${created.json().id}::uuid
    `)).rejects.toThrow(/terminal row is immutable/i);
    await expect(db.accessReview.delete({ where: { id: created.json().id } })).rejects.toThrow(/terminal row is immutable/i);
  });

  it('records bounded exceptions, immutable approved policies, and attributed retention approval', async () => {
    const tenant = await makeTenant();
    const exception = await app.inject({
      method: 'POST', url: '/v1/compliance/exceptions', headers: headers(tenant.ownerToken),
      payload: { title: 'Temporary compensating control', reason: 'Documented synthetic approval reason', controlId: tenant.control.id, expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
    });
    expect(exception.statusCode).toBe(201);
    expect(exception.json().approvedByUserId).toBe(tenant.owner.id);
    const revoked = await app.inject({
      method: 'PATCH', url: `/v1/compliance/exceptions/${exception.json().id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: exception.json().updatedAt, status: 'revoked', reason: 'Compensating control is no longer required' },
    });
    expect(revoked.statusCode).toBe(200);

    const policy = await app.inject({
      method: 'POST', url: '/v1/compliance/policies', headers: headers(tenant.ownerToken),
      payload: { name: 'Incident Response', version: '1.0', content: 'Synthetic policy evidence for executable lifecycle testing.' },
    });
    expect(policy.statusCode).toBe(201);
    const approved = await app.inject({
      method: 'PATCH', url: `/v1/compliance/policies/${policy.json().id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: policy.json().updatedAt, status: 'approved', effectiveAt: new Date().toISOString() },
    });
    expect(approved.statusCode).toBe(200);
    const rewrite = await app.inject({
      method: 'PATCH', url: `/v1/compliance/policies/${policy.json().id}`, headers: headers(tenant.ownerToken),
      payload: { expectedUpdatedAt: approved.json().updatedAt, status: 'in_review' },
    });
    expect(rewrite.statusCode).toBe(409);

    const retention = await db.dataRetentionPolicy.create({
      data: { tenantId: tenant.tenantId, dataClass: 'synthetic_record', retentionDays: 30, legalBasis: 'Provisional synthetic test value pending controller approval.' },
    });
    const approvedRetention = await app.inject({
      method: 'PATCH', url: `/v1/compliance/retention-policies/${retention.id}`, headers: headers(tenant.ownerToken),
      payload: {
        expectedUpdatedAt: retention.updatedAt.toISOString(), retentionDays: 45,
        legalBasis: 'Controller-approved synthetic test policy for this isolated record class.', status: 'active', approvalAttestation: true,
      },
    });
    expect(approvedRetention.statusCode).toBe(200);
    expect(approvedRetention.json().approvedByUserId).toBe(tenant.owner.id);
    expect(approvedRetention.json().approvedAt).toBeTruthy();
  });
});

describe('minimum-necessary audit search and export', () => {
  it('paginates deterministically, omits metadata, and neutralizes spreadsheet formulas in CSV', async () => {
    const tenant = await makeTenant();
    await db.auditEvent.create({
      data: {
        tenantId: tenant.tenantId,
        actorUserId: tenant.owner.id,
        action: '=SUM(1,1)',
        resource: '+formula-resource',
        resourceId: '-formula-id',
        metadata: { secret: 'top-secret-value' },
      },
    });
    const page = await app.inject({ method: 'GET', url: '/v1/compliance/audit-logs?limit=1&page=1', headers: headers(tenant.auditorToken) });
    expect(page.statusCode).toBe(200);
    expect(page.json().items).toHaveLength(1);
    expect(page.json().page).toBe(1);
    expect(page.json().items[0]).not.toHaveProperty('metadata');

    const csv = await app.inject({ method: 'GET', url: '/v1/compliance/audit-logs/export.csv', headers: headers(tenant.auditorToken) });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['cache-control']).toBe('no-store');
    expect(csv.body).not.toContain('top-secret-value');
    expect(csv.body).toContain("\"'=SUM(1,1)\"");
    expect(csv.body).toContain("\"'+formula-resource\"");
    expect(csv.body).toContain("\"'-formula-id\"");
    expect(csv.body).toContain("\"'@Formula Owner\"");
  });
});

describe('compliance maintenance job atomicity', () => {
  it('deduplicates concurrent evidence, backup, and access-review jobs', async () => {
    const tenant = await makeTenant();
    const evidence = await db.complianceEvidence.create({
      data: { tenantId: tenant.tenantId, title: 'Expiring job evidence', expiresAt: new Date(Date.now() + 86_400_000) },
    });
    const [evidenceA, evidenceB] = await Promise.all([runEvidenceExpiry(tenant.tenantId), runEvidenceExpiry(tenant.tenantId)]);
    expect(evidenceA.created + evidenceB.created).toBe(1);
    expect(await db.complianceTask.count({ where: { tenantId: tenant.tenantId, description: { contains: `[evidence:${evidence.id}]` } } })).toBe(1);

    const [backupA, backupB] = await Promise.all([runBackupPlaceholder(tenant.tenantId), runBackupPlaceholder(tenant.tenantId)]);
    expect(backupA.created + backupB.created).toBe(1);
    expect(await db.backupVerification.count({ where: { tenantId: tenant.tenantId } })).toBe(1);

    const [reviewA, reviewB] = await Promise.all([runAccessReviewReminder(tenant.tenantId), runAccessReviewReminder(tenant.tenantId)]);
    expect(reviewA.created + reviewB.created).toBe(1);
    expect(await db.accessReview.count({ where: { tenantId: tenant.tenantId, period: reviewA.period } })).toBe(1);
  });

  it('rolls back a job-created task when its mandatory audit receipt fails', async () => {
    const tenant = await makeTenant();
    const evidence = await db.complianceEvidence.create({
      data: { tenantId: tenant.tenantId, title: 'Atomic expiring evidence', expiresAt: new Date(Date.now() + 86_400_000) },
    });
    await failAudit(tenant.tenantId, 'compliance.task.created');
    await expect(runEvidenceExpiry(tenant.tenantId)).rejects.toThrow();
    expect(await db.complianceTask.count({ where: { tenantId: tenant.tenantId, description: { contains: `[evidence:${evidence.id}]` } } })).toBe(0);
  });
});
