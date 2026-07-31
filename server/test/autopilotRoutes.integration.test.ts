import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const queueMocks = vi.hoisted(() => ({ enqueue: vi.fn(async () => undefined) }));
vi.mock('../workers/queues', () => ({
  redisConnection: {},
  autopilotQueue: { client: Promise.resolve(undefined), add: async () => undefined },
  enqueueAutopilotExecution: queueMocks.enqueue,
  complianceQueue: { add: async () => undefined },
  registerComplianceSchedules: async () => undefined,
  campaignQueue: { add: async () => undefined },
  registerCampaignSchedules: async () => undefined,
}));

const { buildApp } = await import('../app');
const { fixtureDb: db } = await import('./helpers/fixtureDb');

let app: FastifyInstance;
const tenantIds: string[] = [];

async function fixture() {
  const tenantId = randomUUID();
  tenantIds.push(tenantId);
  await db.tenant.create({ data: { id: tenantId, name: `apr-${tenantId.slice(0, 6)}`, slug: `apr-${tenantId.slice(0, 8)}` } });
  const branch = await db.branch.create({ data: { tenantId, name: 'Main', location: '1 Main St', active: true } });
  const otherBranch = await db.branch.create({ data: { tenantId, name: 'Other', location: '2 Main St', active: true } });
  const admin = await db.user.create({ data: {
    tenantId, role: 'ADMIN', active: true, email: `admin-${tenantId.slice(0, 8)}@apr.test`, displayName: 'Admin',
  } });
  const branchAdmin = await db.user.create({ data: {
    tenantId, branchId: branch.id, role: 'ADMIN', active: true,
    email: `branch-admin-${tenantId.slice(0, 8)}@apr.test`, displayName: 'Branch admin',
  } });
  const manager = await db.user.create({ data: {
    tenantId, branchId: branch.id, role: 'MANAGER', active: true,
    email: `manager-${tenantId.slice(0, 8)}@apr.test`, displayName: 'Manager',
  } });
  const otherBranchAssignee = await db.user.create({ data: {
    tenantId, branchId: otherBranch.id, role: 'FRONT_DESK', active: true,
    email: `assignee-${tenantId.slice(0, 8)}@apr.test`, displayName: 'Other staff',
  } });
  const staffTask = await db.autopilotPlaybook.create({ data: {
    tenantId, key: 'staff-task', name: 'Staff task', description: 'Create reviewed task', config: {}, status: 'LIVE',
  } });
  const unsupported = await db.autopilotPlaybook.create({ data: {
    tenantId, key: 'recall', name: 'Recall', description: 'No handler', config: {}, status: 'LIVE',
  } });
  const executableApproval = await db.autopilotApproval.create({ data: {
    tenantId, playbookId: staffTask.id, title: 'Create task', reason: 'Reviewed', confidence: 90,
    payload: { actionType: 'CREATE_STAFF_TASK', task: { title: 'Call patient', priority: 'HIGH' } },
  } });
  const unsupportedApproval = await db.autopilotApproval.create({ data: {
    tenantId, playbookId: unsupported.id, title: 'Send recall', reason: 'No handler', confidence: 80,
    payload: { actionType: 'SEND_MESSAGE' },
  } });
  const headers = { authorization: `Bearer ${app.jwt.sign({ userId: admin.id, tenantId, role: 'ADMIN', type: 'access' })}` };
  const branchAdminHeaders = { authorization: `Bearer ${app.jwt.sign({ userId: branchAdmin.id, tenantId, role: 'ADMIN', type: 'access' })}` };
  const managerHeaders = { authorization: `Bearer ${app.jwt.sign({ userId: manager.id, tenantId, role: 'MANAGER', type: 'access' })}` };
  return {
    tenantId, executableApproval, unsupportedApproval, headers, branchAdminHeaders, managerHeaders,
    staffTaskId: staffTask.id, branchId: branch.id, otherBranchId: otherBranch.id, otherBranchAssigneeId: otherBranchAssignee.id,
  };
}

beforeAll(async () => { app = await buildApp(); }, 60_000);
afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  await app.close();
  await db.$disconnect();
});

describe('Autopilot approval API execution truthfulness', () => {
  it('reports capability and refuses unsupported actions without approving or enqueueing', async () => {
    queueMocks.enqueue.mockClear();
    const t = await fixture();
    const listed = await app.inject({ method: 'GET', url: '/v1/autopilot/approvals?status=PENDING', headers: t.headers });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: t.executableApproval.id, executionCapability: expect.objectContaining({ executable: true, actionType: 'CREATE_STAFF_TASK' }) }),
      expect.objectContaining({ id: t.unsupportedApproval.id, executionCapability: expect.objectContaining({ executable: false, mode: 'manual_review_only' }) }),
    ]));

    const denied = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.unsupportedApproval.id}/approve`, headers: t.headers,
    });
    expect(denied.statusCode).toBe(400);
    expect(denied.json().message).toMatch(/manual handling|invalid/i);
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: t.unsupportedApproval.id } })).status).toBe('PENDING');
    expect(queueMocks.enqueue).not.toHaveBeenCalled();
  });

  it('approves and enqueues only the allowlisted action without claiming it executed', async () => {
    queueMocks.enqueue.mockClear();
    const t = await fixture();
    const approved = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${t.executableApproval.id}/approve`, headers: t.headers,
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ id: t.executableApproval.id, status: 'APPROVED' });
    expect(queueMocks.enqueue).toHaveBeenCalledWith({ approvalId: t.executableApproval.id, tenantId: t.tenantId });
    expect(await db.staffTask.count({ where: { tenantId: t.tenantId } })).toBe(0);
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'autopilot.approval.executed' } })).toBe(0);
  });

  it.each([
    ['tenant-wide', false],
    ['another branch', true],
  ])('prevents a branch-bound manager from approving a %s task', async (_label, useOtherBranch) => {
    queueMocks.enqueue.mockClear();
    const t = await fixture();
    const approval = await db.autopilotApproval.create({ data: {
      tenantId: t.tenantId,
      playbookId: t.staffTaskId,
      title: 'Out of scope task',
      reason: 'Adversarial test',
      confidence: 90,
      payload: {
        actionType: 'CREATE_STAFF_TASK',
        task: { title: 'Out of scope task', priority: 'NORMAL', ...(useOtherBranch ? { branchId: t.otherBranchId } : {}) },
      },
    } });

    const denied = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${approval.id}/approve`, headers: t.managerHeaders,
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().message).toMatch(/assigned branch/i);
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('PENDING');
    expect(queueMocks.enqueue).not.toHaveBeenCalled();
  });

  it('applies the same branch identity constraint to a branch-bound admin', async () => {
    queueMocks.enqueue.mockClear();
    const t = await fixture();
    const approval = await db.autopilotApproval.create({ data: {
      tenantId: t.tenantId,
      playbookId: t.staffTaskId,
      title: 'Out of scope admin task',
      reason: 'Adversarial test',
      confidence: 90,
      payload: {
        actionType: 'CREATE_STAFF_TASK',
        task: { title: 'Out of scope admin task', priority: 'NORMAL', branchId: t.otherBranchId },
      },
    } });

    const denied = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${approval.id}/approve`, headers: t.branchAdminHeaders,
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().message).toMatch(/assigned branch/i);
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('PENDING');
    expect(queueMocks.enqueue).not.toHaveBeenCalled();
  });

  it('refuses a branch task assigned to a user without direct or clinic access', async () => {
    queueMocks.enqueue.mockClear();
    const t = await fixture();
    const approval = await db.autopilotApproval.create({ data: {
      tenantId: t.tenantId,
      playbookId: t.staffTaskId,
      title: 'Invalid assignment',
      reason: 'Adversarial test',
      confidence: 90,
      payload: {
        actionType: 'CREATE_STAFF_TASK',
        task: {
          title: 'Invalid assignment', priority: 'HIGH', branchId: t.branchId, assignedToId: t.otherBranchAssigneeId,
        },
      },
    } });

    const denied = await app.inject({
      method: 'POST', url: `/v1/autopilot/approvals/${approval.id}/approve`, headers: t.headers,
    });
    expect(denied.statusCode).toBe(400);
    expect(denied.json().message).toMatch(/does not have access/i);
    expect((await db.autopilotApproval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('PENDING');
    expect(queueMocks.enqueue).not.toHaveBeenCalled();
  });
});
