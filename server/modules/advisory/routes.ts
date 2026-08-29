import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requirePermission } from '../../lib/permissions';
import { askAdvisor, getAdvisoryBrief } from './service';

// The advisory surface synthesises named patients (lifecycle stage, churn risk,
// lifetime value, outstanding balance) together with revenue, campaign, and
// staff data. Under HIPAA minimum-necessary that is not an "any authenticated
// user" read, so both routes require patient AND revenue read authority. This
// admits OWNER/ADMIN/MANAGER/BILLING/ANALYST and correctly refuses FRONT_DESK,
// PROVIDER, COMPLIANCE_OFFICER, and AUDITOR, none of which hold both.
const advisoryAccess = requirePermission('patient:read', 'revenue:read');

const advisorTypeSchema = z.enum(['revenue', 'growth', 'front-desk', 'competitor', 'operations']);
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
  app.get('/brief', { preHandler: advisoryAccess }, async request => {
    const query = briefQuerySchema.parse(request.query);
    return getAdvisoryBrief(request, query.clinicId, { from: query.from, to: query.to });
  });

  app.post('/ask', { preHandler: advisoryAccess }, async request => {
    const body = askSchema.parse(request.body);
    return askAdvisor(request, body);
  });
};
