import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requirePermission, type Permission } from '../../lib/permissions';
import { askAdvisor, getAdvisoryBrief } from './service';
import type { AdvisorType } from './types';

const advisorTypeSchema = z.enum(['revenue', 'growth', 'front-desk', 'competitor', 'operations']);

// The all-advisor brief joins patient, appointment, staff, CRM, campaign,
// operational, and revenue evidence into one response. It therefore requires
// the union of every underlying read grant.
const advisoryBriefRead = requirePermission(
  'operations:read',
  'revenue:read',
  'crm:read',
  'staff:read',
  'campaign:read',
  'patient:read',
  'appointment:read',
);

// A single-advisor request is authorized against only the domains that advisor
// actually reads. The all-advisor brief above intentionally requires the union.
const advisorPermissions: Record<AdvisorType, Permission[]> = {
  revenue: ['operations:read', 'revenue:read', 'patient:read', 'campaign:read'],
  growth: ['operations:read', 'campaign:read', 'patient:read', 'crm:read'],
  'front-desk': ['operations:read', 'staff:read', 'crm:read', 'appointment:read'],
  competitor: ['operations:read', 'crm:read'],
  operations: ['operations:read', 'staff:read', 'appointment:read'],
};

async function advisoryAskRead(request: FastifyRequest, reply: FastifyReply) {
  const parsed = advisorTypeSchema.safeParse((request.body as { advisorType?: unknown } | null)?.advisorType);
  // Invalid input reaches the normal Zod boundary only after the baseline
  // operations grant; no cross-domain query executes for malformed input.
  const required = parsed.success ? advisorPermissions[parsed.data] : ['operations:read'] as Permission[];
  return requirePermission(...required)(request, reply);
}

const dateRangeSchema = z.object({
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
}).optional();

const briefQuerySchema = z.object({
  clinicId: z.string().uuid().optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});

const askSchema = z.object({
  advisorType: advisorTypeSchema,
  question: z.string().trim().min(3).max(1000),
  clinicId: z.string().uuid().optional(),
  dateRange: dateRangeSchema,
});

export const advisoryRoutes: FastifyPluginAsync = async app => {
  app.addHook('preHandler', requirePermission('advisory:read'));

  app.get('/brief', { preHandler: advisoryBriefRead }, async request => {
    const query = briefQuerySchema.parse(request.query);
    return getAdvisoryBrief(request, query.clinicId, { from: query.from, to: query.to });
  });

  app.post('/ask', { preHandler: advisoryAskRead }, async request => {
    const body = askSchema.parse(request.body);
    return askAdvisor(request, body);
  });
};
