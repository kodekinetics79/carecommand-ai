import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { db } from '../../lib/db';
import { requirePermission } from '../../lib/permissions';
import { aiGateway, AiGatewayBlockedError } from '../../lib/ai/gateway';
import { aiRecommendationService, aiUsageCostService } from '../../lib/ai/services';

const readRoles = requirePermission('ai:read');
const manageRoles = requirePermission('ai:manage');

async function requireTenantWideAiScope(request: FastifyRequest) {
  if (request.auth.branchId) {
    throw request.server.httpErrors.forbidden('Tenant-wide AI governance requires tenant-wide access');
  }
}

export const aiRoutes: FastifyPluginAsync = async app => {
  app.addHook('preHandler', readRoles);
  // Recommendation evidence, usage, evaluations, budgets and provider health
  // are tenant-wide. Until these services accept an explicit branch scope,
  // granting ai:* never permits a branch-bound account to consume them.
  app.addHook('preHandler', requireTenantWideAiScope);

  // Generate evidence-backed AI recommendations (rate-limited; calls the model).
  app.post('/recommendations/generate', { preHandler: manageRoles, config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (request, reply) => {
    try {
      const out = await aiRecommendationService.generate(request.auth.tenantId, request.auth.userId, {
        requestId: request.id,
        ipAddress: request.ip,
        userAgent: request.headers['user-agent'],
      });
      return reply.code(201).send(out);
    } catch (e) {
      if (e instanceof AiGatewayBlockedError) return reply.code(e.reason === 'budget_exceeded' ? 402 : 400).send({ error: e.message, reason: e.reason });
      throw e;
    }
  });

  // List AI-generated recommendations (with evidence + approval status).
  app.get('/recommendations', async request => {
    const q = z.object({ status: z.string().optional(), limit: z.coerce.number().min(1).max(100).default(50) }).parse(request.query);
    const rows = await db.aIRecommendation.findMany({
      where: { tenantId: request.auth.tenantId, createdBy: 'ai', ...(q.status ? { status: q.status } : {}) },
      orderBy: { createdAt: 'desc' }, take: q.limit,
      select: { id: true, title: true, recommendationType: true, reason: true, confidence: true, status: true, requiresHumanReview: true, evidence: true, aiProvider: true, aiModel: true, promptVersion: true, createdAt: true },
    });
    return rows;
  });

  // AI usage + cost + budget.
  app.get('/usage', async request => aiUsageCostService.summary(request.auth.tenantId));

  // AI output evaluations (groundedness / PHI-safety / budget).
  app.get('/evaluations', async request => {
    const rows = await db.aIEvaluation.findMany({ where: { tenantId: request.auth.tenantId }, orderBy: { createdAt: 'desc' }, take: 50 });
    return rows;
  });

  // Health-check the configured provider (rate-limited).
  app.post('/providers/health-check', { preHandler: manageRoles, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async request => {
    const result = await aiGateway.healthCheck(request.auth.tenantId, request.auth.userId, {
      requestId: request.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
    return result;
  });
};
