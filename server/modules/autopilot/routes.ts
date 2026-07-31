import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { db } from '../../lib/db';
import { audit } from '../../lib/audit';
import { requireRoles } from '../../plugins/roles';
import { enqueueAutopilotExecution } from '../../workers/queues';
import { authorizeAutopilotStaffTask, inspectAutopilotAction, parseAutopilotStaffTaskAction } from './execution';

export const autopilotRoutes: FastifyPluginAsync = async app => {
  app.get('/playbooks', async request => {
    return db.autopilotPlaybook.findMany({
      where: { tenantId: request.auth.tenantId },
      orderBy: { name: 'asc' },
    });
  });

  app.get('/approvals', async request => {
    const query = z.object({
      status: z.enum(['PENDING', 'APPROVED', 'DISMISSED', 'EXECUTED', 'FAILED']).default('PENDING'),
    }).parse(request.query);
    const rows = await db.autopilotApproval.findMany({
      where: { tenantId: request.auth.tenantId, status: query.status },
      orderBy: { createdAt: 'desc' },
      include: { playbook: { select: { key: true, name: true } } },
    });
    return rows.map(row => ({ ...row, executionCapability: inspectAutopilotAction(row.playbook.key, row.payload) }));
  });

  app.post('/approvals/:id/approve', { preHandler: requireRoles('OWNER', 'ADMIN', 'MANAGER') }, async request => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const approval = await db.$transaction(async transaction => {
      const existing = await transaction.autopilotApproval.findFirst({
        where: { id, tenantId: request.auth.tenantId, status: 'PENDING' },
        include: { playbook: { select: { key: true } } },
      });
      if (!existing) throw app.httpErrors.conflict('Approval is no longer pending');
      const capability = inspectAutopilotAction(existing.playbook.key, existing.payload);
      if (!capability.executable) throw app.httpErrors.badRequest(capability.reason ?? 'This action requires manual handling');
      const action = parseAutopilotStaffTaskAction(existing.payload);
      if (!action) throw app.httpErrors.badRequest('The staff-task action payload is invalid and cannot be executed.');
      const authorization = await authorizeAutopilotStaffTask(transaction, {
        tenantId: request.auth.tenantId,
        reviewerId: request.auth.userId,
        action,
      });
      if (!authorization.ok) {
        if (authorization.code.startsWith('reviewer_')) throw app.httpErrors.forbidden(authorization.reason);
        throw app.httpErrors.badRequest(authorization.reason);
      }

      return transaction.autopilotApproval.update({
        where: { id },
        data: { status: 'APPROVED', reviewedById: request.auth.userId, reviewedAt: new Date() },
      });
    });
    await enqueueAutopilotExecution({ approvalId: approval.id, tenantId: request.auth.tenantId });
    await audit(request, { action: 'autopilot.approval.approved', resource: 'autopilotApproval', resourceId: approval.id });
    return approval;
  });

  app.post('/approvals/:id/dismiss', { preHandler: requireRoles('OWNER', 'ADMIN', 'MANAGER') }, async request => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const approval = await db.autopilotApproval.updateMany({
      where: { id, tenantId: request.auth.tenantId, status: 'PENDING' },
      data: { status: 'DISMISSED', reviewedById: request.auth.userId, reviewedAt: new Date() },
    });
    if (approval.count === 0) throw app.httpErrors.conflict('Approval is no longer pending');
    await audit(request, { action: 'autopilot.approval.dismissed', resource: 'autopilotApproval', resourceId: id });
    return { id, status: 'DISMISSED' };
  });
};
