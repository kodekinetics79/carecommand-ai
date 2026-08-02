import type { FastifyRequest } from 'fastify';
import { db } from '../../lib/db';
import { env } from '../../config/env';
import { branchScope, assertBranchAccess } from '../../lib/scope';
import { runWithTenantContext } from '../../lib/tenantContext';
import { aiGateway } from '../../lib/ai/gateway';
import { MockAdvisorProvider } from './providers';
import { z } from 'zod';
import type {
  AdvisorAnalysis,
  AdvisorPromptInput,
  AdvisorResponse,
  AdvisorType,
  AdvisoryBriefResponse,
  AdvisoryDateRange,
  AdvisoryRequestInput,
  AdvisoryAction,
} from './types';

// Deterministic, network-free formatter. Used verbatim as the honest fallback
// whenever the governed gateway is unavailable (mock provider, PHI-blocked,
// budget-capped, or provider error) so an advisory answer is never fabricated.
const advisoryFallback = new MockAdvisorProvider();

const ADVISORY_SYSTEM_PROMPT =
  'You are a clinic operations advisor. Business operations only. Select up to three candidate IDs. No medical advice, diagnosis, treatment, identifiers, values, or prose. Respond only as JSON: {"recommendationIndexes":[0]}.';
const MAX_ACTIVE_GUARDRAILS = 100;
const advisorySelectionSchema = z.object({
  recommendationIndexes: z.array(z.number().int().min(0).max(2)).max(3),
}).strip();

// Honest provenance for the deterministic operational summary. Source records
// do not share a currency and no validated impact/confidence model exists.
const RULE_BASED_METHODOLOGY =
  'Deterministic rule-based summary of stored operational records. Financial impact and confidence are unavailable because source currency and a validated outcome model are not recorded.';
const MODEL_METHODOLOGY =
  'Governed model response generated from a deterministic summary of stored operational records. The model did not execute a validated financial-impact or confidence methodology, so those fields remain unavailable.';

function formatUnspecifiedAmount(value: number) {
  return `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value)} (currency unspecified)`;
}

function branchFilter(request: FastifyRequest, clinicId?: string) {
  if (clinicId) {
    assertBranchAccess(request, clinicId);
    return clinicId;
  }
  return request.auth.branchId ?? undefined;
}

function dateWindow(range?: AdvisoryDateRange) {
  if (!range?.from && !range?.to) return undefined;
  return {
    gte: range.from ? new Date(range.from) : undefined,
    lte: range.to ? new Date(range.to) : undefined,
  };
}

async function loadPatientLifecycleCounts(tenantId: string, branchId?: string) {
  // Prisma's model delegate selects the primary key internally even when its
  // public `select` contains only lifecycleStage. Aggregate in PostgreSQL so
  // the advisor reads no patient identifier and returns an exact scoped count
  // rather than a capped sample presented as a total.
  return runWithTenantContext(tenantId, tx => branchId
    ? tx.$queryRaw<Array<{ lifecycleStage: string; count: number }>>`
        SELECT "lifecycleStage"::text AS "lifecycleStage", count(*)::int AS count
        FROM "Patient"
        WHERE "tenantId" = ${tenantId}::uuid
          AND "branchId" = ${branchId}::uuid
          AND "deletedAt" IS NULL
        GROUP BY "lifecycleStage"`
    : tx.$queryRaw<Array<{ lifecycleStage: string; count: number }>>`
        SELECT "lifecycleStage"::text AS "lifecycleStage", count(*)::int AS count
        FROM "Patient"
        WHERE "tenantId" = ${tenantId}::uuid
          AND "deletedAt" IS NULL
        GROUP BY "lifecycleStage"`);
}

function clinicGuardrail(question?: string) {
  const blockedTerms = ['diagnos', 'treat', 'symptom', 'medication', 'prescrib', 'prescription', 'dosage', 'clinical', 'suicid', 'self-harm'];
  const lowerQuestion = question?.toLowerCase() ?? '';
  return blockedTerms.some(term => lowerQuestion.includes(term));
}

function normalizedMatch(value: string) {
  return value.normalize('NFKC').toLocaleLowerCase('en-US').replace(/\s+/g, ' ').trim();
}

function tenantGuardrailBlocks(
  guardrails: Array<{ enforcementMode: string; matchValue: string | null }>,
  question?: string,
) {
  if (!question) return false;
  const normalizedQuestion = normalizedMatch(question);
  return guardrails.some(guardrail => guardrail.enforcementMode === 'BLOCK_CONTAINS'
    && guardrail.matchValue
    && normalizedQuestion.includes(normalizedMatch(guardrail.matchValue)));
}

async function loadContext(
  request: FastifyRequest,
  clinicId?: string,
  range?: AdvisoryDateRange,
  requestedAdvisors: readonly AdvisorType[] = ['revenue', 'growth', 'front-desk', 'competitor', 'operations'],
) {
  const branchId = branchFilter(request, clinicId);
  const rangeFilter = dateWindow(range);
  const branchWhere = branchId ? { branchId } : branchScope(request);
  const dateWhere = rangeFilter ? rangeFilter : undefined;
  const now = new Date();
  const requested = new Set(requestedAdvisors);
  const needsRevenue = requested.has('revenue');
  const needsGrowth = requested.has('growth');
  const needsFrontDesk = requested.has('front-desk');
  const needsCompetitor = requested.has('competitor');
  const needsOperations = requested.has('operations');
  const needsCampaign = needsRevenue || needsGrowth;
  const needsAppointments = needsFrontDesk || needsOperations;
  const needsTasks = needsFrontDesk || needsOperations;

  const [
    branches,
    patientLifecycleCounts,
    activeCampaign,
    activeCampaignAmount,
    topRevenueLeak,
    openRevenueLeakCount,
    topOpportunity,
    slowestStaff,
    totalMissedCalls,
    topCompetitor,
    topCompetitorInsight,
    highRiskReputationCaseCount,
    openReviewRequestCount,
    unresolvedConversationCount,
    highNoShowAppointmentCount,
    activeScheduleItemCount,
    openTaskCount,
    overdueTaskCount,
    openTaskCountsByBranch,
    lowRatedReviewCount,
    guardrails,
  ] = await Promise.all([
    db.branch.findMany({
      where: { tenantId: request.auth.tenantId, active: true, ...(branchId ? { id: branchId } : {}) },
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    }),
    needsRevenue || needsGrowth
      ? loadPatientLifecycleCounts(request.auth.tenantId, branchId)
      : Promise.resolve([]),
    // Campaign has no branch attribution. A branch-scoped answer must not load
    // or relabel tenant-wide campaign evidence as belonging to that clinic.
    !needsCampaign || branchId ? Promise.resolve(null) : db.campaign.findFirst({
      where: { tenantId: request.auth.tenantId, status: 'ACTIVE', ...(dateWhere ? { createdAt: dateWhere } : {}) },
      orderBy: { updatedAt: 'desc' },
      select: { name: true, status: true, audienceSize: true },
    }),
    !needsGrowth || branchId ? Promise.resolve(null) : db.campaign.aggregate({
      where: { tenantId: request.auth.tenantId, status: 'ACTIVE', ...(dateWhere ? { createdAt: dateWhere } : {}) },
      _sum: { revenue: true },
    }),
    // RLS (B-3): RevenueLeak is tenant-isolated. Both the representative row
    // and exact count execute inside the trusted tenant context.
    needsRevenue ? runWithTenantContext(request.auth.tenantId, tx => tx.revenueLeak.findFirst({
      where: { tenantId: request.auth.tenantId, ...branchWhere, status: { not: 'closed' }, ...(dateWhere ? { createdAt: dateWhere } : {}) },
      orderBy: [{ confidence: 'desc' }, { estimatedValue: 'desc' }],
      select: {
        source: true,
        estimatedValue: true,
        confidence: true,
        branch: { select: { name: true } },
      },
    })) : Promise.resolve(null),
    needsRevenue ? runWithTenantContext(request.auth.tenantId, tx => tx.revenueLeak.count({
      where: { tenantId: request.auth.tenantId, ...branchWhere, status: { not: 'closed' }, ...(dateWhere ? { createdAt: dateWhere } : {}) },
    })) : Promise.resolve(0),
    needsRevenue ? db.opportunity.findFirst({
      where: {
        tenantId: request.auth.tenantId,
        ...branchWhere,
        ...(dateWhere ? { createdAt: dateWhere } : {}),
        status: { notIn: ['dismissed', 'deferred', 'snoozed', 'completed', 'closed', 'converted', 'executed'] },
      },
      orderBy: [{ confidence: 'desc' }, { expectedRevenue: 'desc' }],
      select: {
        title: true,
        expectedRevenue: true,
        branch: { select: { name: true } },
      },
    }) : Promise.resolve(null),
    needsFrontDesk ? db.staffProfile.findFirst({
      where: { tenantId: request.auth.tenantId, ...branchWhere },
      orderBy: [{ responseTime: 'desc' }, { updatedAt: 'desc' }],
      select: { responseTime: true, missedCalls: true, user: { select: { displayName: true } } },
    }) : Promise.resolve(null),
    needsFrontDesk ? db.staffProfile.aggregate({
      where: { tenantId: request.auth.tenantId, ...branchWhere },
      _sum: { missedCalls: true },
    }) : Promise.resolve(null),
    needsCompetitor ? db.competitor.findFirst({
      where: { tenantId: request.auth.tenantId, ...branchWhere },
      orderBy: [{ reviewVolume: 'desc' }, { googleRating: 'asc' }],
      select: { name: true, googleRating: true, reviewVolume: true },
    }) : Promise.resolve(null),
    needsCompetitor ? db.competitorReviewInsight.findFirst({
      where: { tenantId: request.auth.tenantId, ...(branchId ? { competitor: { branchId } } : {}) },
      orderBy: [{ complaintCount: 'desc' }, { createdAt: 'desc' }],
      select: { theme: true, complaintCount: true },
    }) : Promise.resolve(null),
    needsCompetitor ? db.reputationCase.count({
      where: { tenantId: request.auth.tenantId, ...branchWhere, badReviewRisk: { gte: 60 } },
    }) : Promise.resolve(0),
    needsGrowth ? db.reviewRequest.count({
      where: { tenantId: request.auth.tenantId, ...branchWhere, status: { not: 'completed' }, ...(dateWhere ? { createdAt: dateWhere } : {}) },
    }) : Promise.resolve(0),
    needsFrontDesk ? db.conversation.count({
      where: { tenantId: request.auth.tenantId, ...branchWhere, status: { notIn: ['replied', 'ai-recovered'] }, ...(dateWhere ? { createdAt: dateWhere } : {}) },
    }) : Promise.resolve(0),
    needsAppointments ? db.appointment.count({
      where: { tenantId: request.auth.tenantId, ...branchWhere, noShowRisk: { gte: 60 }, ...(dateWhere ? { startsAt: dateWhere } : {}) },
    }) : Promise.resolve(0),
    needsOperations ? db.appointment.count({
      where: { tenantId: request.auth.tenantId, ...branchWhere, status: { in: ['CONFIRMED', 'WAITLIST'] }, ...(dateWhere ? { startsAt: dateWhere } : {}) },
    }) : Promise.resolve(0),
    needsTasks ? db.staffTask.count({
      where: { tenantId: request.auth.tenantId, ...branchWhere, status: { not: 'COMPLETED' } },
    }) : Promise.resolve(0),
    needsFrontDesk ? db.staffTask.count({
      where: { tenantId: request.auth.tenantId, ...branchWhere, status: { not: 'COMPLETED' }, dueAt: { lt: now } },
    }) : Promise.resolve(0),
    needsOperations ? db.staffTask.groupBy({
      by: ['branchId'],
      where: { tenantId: request.auth.tenantId, ...branchWhere, status: { not: 'COMPLETED' } },
      _count: { _all: true },
    }) : Promise.resolve([]),
    needsCompetitor ? db.review.count({
      where: { tenantId: request.auth.tenantId, ...branchWhere, rating: { lte: 3 }, ...(dateWhere ? { createdAt: dateWhere } : {}) },
    }) : Promise.resolve(0),
    runWithTenantContext(request.auth.tenantId, tx => tx.aiGuardrail.findMany({
      where: { tenantId: request.auth.tenantId, active: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      take: MAX_ACTIVE_GUARDRAILS + 1,
      select: { id: true, rule: true, enforcementMode: true, matchValue: true },
    })),
  ]);

  if (guardrails.length > MAX_ACTIVE_GUARDRAILS) {
    throw new Error('Active AI guardrail limit exceeded; advisory execution is blocked pending configuration review');
  }

  return {
    branchId,
    branches,
    patientLifecycleCounts,
    activeCampaign,
    activeCampaignAmount: activeCampaignAmount?._sum.revenue ?? null,
    topRevenueLeak,
    openRevenueLeakCount,
    topOpportunity,
    slowestStaff,
    totalMissedCalls: totalMissedCalls?._sum.missedCalls ?? 0,
    topCompetitor,
    topCompetitorInsight,
    highRiskReputationCaseCount,
    openReviewRequestCount,
    unresolvedConversationCount,
    highNoShowAppointmentCount,
    activeScheduleItemCount,
    openTaskCount,
    overdueTaskCount,
    openTaskCountsByBranch,
    lowRatedReviewCount,
    guardrails,
  };
}

function action(label: string, path: string, description: string, primary = false, context?: Record<string, unknown>): AdvisoryAction {
  return { label, path, description, primary, context };
}

function inactivePatientCount(context: Awaited<ReturnType<typeof loadContext>>) {
  return context.patientLifecycleCounts
    .filter(row => row.lifecycleStage === 'INACTIVE' || row.lifecycleStage === 'AT_RISK')
    .reduce((sum, row) => sum + row.count, 0);
}

function buildRevenueAdvisor(context: Awaited<ReturnType<typeof loadContext>>, question?: string): AdvisorAnalysis {
  const topLeak = context.topRevenueLeak;
  const topOpportunity = context.topOpportunity;
  const inactivePatients = inactivePatientCount(context);
  const activeCampaign = context.activeCampaign;
  const campaignEvidence = context.branchId
    ? 'Campaign evidence is omitted for clinic scope because campaign records do not carry branch attribution.'
    : activeCampaign
      ? `Active campaign record: ${activeCampaign.name} with ${activeCampaign.audienceSize} recorded audience.`
      : 'No active campaigns were found in the tenant scope.';
  const summary = `The selected scope contains ${context.openRevenueLeakCount} open revenue-leak records and ${inactivePatients} inactive or at-risk patient records. These counts do not establish recoverability or expected outcomes.`;
  const diagnosis = topLeak
    ? `${topLeak.branch.name} contains the first revenue-leak record in the stored confidence/value ordering; that ordering is source metadata, not a validated recovery forecast.`
    : 'No open revenue-leak record was returned for the selected scope.';
  const recommendedAction = topOpportunity
    ? `Review the first stored opportunity record in ${topOpportunity.branch.name}; an authorized operator can then decide whether to prepare a recovery campaign.`
    : 'Review the leak and missed-call records before deciding whether to prepare a recovery campaign.';
  return {
    advisorType: 'revenue',
    summary,
    diagnosis,
    recommendedAction,
    expectedImpact: null,
    confidence: null,
    evidence: [
      topLeak ? `${topLeak.branch.name}: ${topLeak.source} at ${formatUnspecifiedAmount(Number(topLeak.estimatedValue))} (${topLeak.confidence}% stored record confidence; methodology not recorded).` : 'No open revenue leaks returned for the selected clinic scope.',
      topOpportunity ? `Top opportunity: ${topOpportunity.title} in ${topOpportunity.branch.name} with ${formatUnspecifiedAmount(Number(topOpportunity.expectedRevenue))} recorded as expected value.` : 'No open opportunities returned.',
      campaignEvidence,
      `Inactive or at-risk patients in scope: ${inactivePatients}.`,
    ],
    recommendations: [
      'Review the first record in the stored confidence/value ordering.',
      'Prepare a follow-up campaign only after an authorized operator validates the audience and purpose.',
      'Assign reviewed follow-up records to an accountable operator.',
    ],
    actions: [
      action('Open Revenue Leaks', '/opportunities', 'Review leaks and opportunity queue', true, { clinicId: context.branchId }),
      action('Open Campaign Workspace', '/campaigner', 'Prepare a recovery-campaign draft for authorized review', false, { advisorType: 'revenue', question }),
      action('Open CRM', '/crm', 'Inspect at-risk customers', false, { clinicId: context.branchId }),
    ],
  };
}

function buildGrowthAdvisor(context: Awaited<ReturnType<typeof loadContext>>, question?: string): AdvisorAnalysis {
  const inactivePatients = inactivePatientCount(context);
  const leadLikeMomentum = context.openReviewRequestCount + inactivePatients;
  const summary = 'The review combines authoritative campaign lifecycle records with inactive-patient counts; it does not estimate growth performance.';
  const diagnosis = `${inactivePatients} inactive or at-risk patient records are available for an authorized operator to review as a possible audience.`;
  const recommendedAction = 'Review the candidate records and prepare a reactivation draft; an authorized operator must validate audience eligibility and execution.';
  const topCampaign = context.branchId ? undefined : context.activeCampaign;
  const campaignRecordEvidence = context.branchId
    ? 'Campaign evidence is omitted for clinic scope because campaign records do not carry branch attribution.'
    : topCampaign
      ? `Current tenant campaign: ${topCampaign.name} (${topCampaign.status.toLowerCase()}) with ${topCampaign.audienceSize} audience.`
      : 'No campaigns were returned for the tenant scope.';
  const campaignAmountEvidence = context.branchId
    ? 'Active campaign amounts are omitted for clinic scope because campaign records do not carry branch attribution.'
    : `Total amount recorded on active tenant campaigns: ${formatUnspecifiedAmount(Number(context.activeCampaignAmount ?? 0))}; collection and attribution are not established here.`;
  return {
    advisorType: 'growth',
    summary,
    diagnosis,
    recommendedAction,
    expectedImpact: null,
    confidence: null,
    evidence: [
      campaignRecordEvidence,
      `Inactive or at-risk customers available for growth: ${inactivePatients}.`,
      `Open review / conversion signals in play: ${leadLikeMomentum}.`,
      campaignAmountEvidence,
    ],
    recommendations: [
      context.branchId
        ? 'Review campaign configuration only from an explicitly tenant-scoped campaign workspace.'
        : 'Review active tenant campaign configuration before preparing another draft.',
      'Define the intended audience, consent basis, and measured outcome before execution.',
      'Measure recorded conversion by branch using an explicitly defined observation window.',
    ],
    actions: [
      action('Open Campaign Workspace', '/campaigner', 'Prepare a growth-campaign draft for authorized review', true, { advisorType: 'growth', question }),
      action('Open CRM', '/crm', 'Review reactivation cohorts', false, { clinicId: context.branchId }),
      action('Open Opportunity Center', '/opportunities', 'Track follow-through value', false, { clinicId: context.branchId }),
    ],
  };
}

function buildFrontDeskAdvisor(context: Awaited<ReturnType<typeof loadContext>>): AdvisorAnalysis {
  const summary = 'The front-desk review reports stored response-time, missed-call, task, conversation, and appointment flags; it does not estimate performance or recoverable value.';
  const diagnosis = 'The records can be triaged by response time and open-queue counts, but operational gain is unavailable without a validated outcome methodology.';
  const recommendedAction = 'Triage missed-call records and overdue tasks, then have an authorized manager review response-time records before taking staffing action.';
  const topStaff = context.slowestStaff;
  return {
    advisorType: 'front-desk',
    summary,
    diagnosis,
    recommendedAction,
    expectedImpact: null,
    confidence: null,
    evidence: [
      topStaff ? `${topStaff.user.displayName}: ${Number(topStaff.responseTime).toFixed(1)} min response time, ${topStaff.missedCalls} missed calls.` : 'No staff profile data available.',
      `Missed calls across staff: ${context.totalMissedCalls}.`,
      `Open tasks: ${context.openTaskCount}; overdue open tasks: ${context.overdueTaskCount}.`,
      `High no-show risk appointments: ${context.highNoShowAppointmentCount}.`,
      `Unresolved conversations in queue: ${context.unresolvedConversationCount}.`,
    ],
    recommendations: [
      'Push missed calls into the same-day callback queue.',
      'Convert overdue tasks into owner-assigned follow-ups.',
      'Review response-time records with a manager before changing staffing or campaign volume.',
    ],
    actions: [
      action('Review Staff Queue', '/staff', 'Open the task board and SLA view', true, { clinicId: context.branchId }),
      action('Open AI Front Desk', '/ai-receptionist', 'Handle missed calls and replies', false, { clinicId: context.branchId }),
      action('Open CRM', '/crm', 'Move follow-ups into the customer record', false, { clinicId: context.branchId }),
    ],
  };
}

function buildCompetitorAdvisor(context: Awaited<ReturnType<typeof loadContext>>, question?: string): AdvisorAnalysis {
  const topCompetitor = context.topCompetitor;
  const topInsight = context.topCompetitorInsight;
  const summary = 'The selected scope contains stored competitor ratings, review-volume records, and complaint-theme counts whose external source provenance is not recorded.';
  const diagnosis = 'These stored records can be reviewed for possible follow-up, but they do not establish market pressure, causal openings, or a likely competitive outcome.';
  const recommendedAction = topCompetitor
    ? `Review ${topCompetitor.name}'s stored complaint themes and source limitations before selecting any response.`
    : 'Review stored competitor and complaint-theme records before selecting any response.';
  return {
    advisorType: 'competitor',
    summary,
    diagnosis,
    recommendedAction,
    expectedImpact: null,
    confidence: null,
    evidence: [
      topCompetitor
        ? `${topCompetitor.name}: ${topCompetitor.googleRating === null ? 'rating unavailable (source provenance not recorded)' : `${Number(topCompetitor.googleRating).toFixed(1)} stored rating (source provenance not recorded)`} across ${topCompetitor.reviewVolume} stored reviews.`
        : 'No competitor data available for the selected clinic.',
      topInsight ? `Top complaint theme: ${topInsight.theme} (${topInsight.complaintCount} mentions).` : 'No competitor complaint insight available.',
      `High-risk reputation cases: ${context.highRiskReputationCaseCount}.`,
      `Recent low-rated reviews: ${context.lowRatedReviewCount}.`,
    ],
    recommendations: [
      'Validate competitor-source provenance before using a theme in campaign planning.',
      'Treat complaint counts as stored records, not verified market demand.',
      'Route reputation records into the authorized owner review queue.',
    ],
    actions: [
      action('Open Clinic Radar', '/clinic-radar', 'Inspect the competitor board', true, { clinicId: context.branchId }),
      action('Open Campaign Workspace', '/campaigner', 'Prepare a draft only after validating source provenance', false, { advisorType: 'competitor', question }),
      action('Open Revenue Leaks', '/opportunities', 'Compare stored competitor and revenue records without inferring causation', false, { clinicId: context.branchId }),
    ],
  };
}

function buildOperationsAdvisor(context: Awaited<ReturnType<typeof loadContext>>): AdvisorAnalysis {
  const taskCountByBranch = new Map(context.openTaskCountsByBranch.map(row => [row.branchId, row._count._all]));
  const branchWork = [...context.branches].map(branch => {
    const taskCount = taskCountByBranch.get(branch.id) ?? 0;
    return { branch, taskCount };
  }).sort((left, right) => right.taskCount - left.taskCount)[0];

  const summary = 'This review reports stored schedule and task records; current capacity and utilization are unavailable.';
  const diagnosis = branchWork
    ? `${branchWork.branch.name} has the largest open-task count among active branches in the selected scope. This is not a capacity, staffing, or performance assessment.`
    : 'No branch task records were returned for the selected scope.';
  const recommendedAction = 'Review the scoped task and schedule records with an authorized operator before changing staffing or capacity.';
  return {
    advisorType: 'operations',
    summary,
    diagnosis,
    recommendedAction,
    expectedImpact: null,
    confidence: null,
    evidence: [
      branchWork ? `${branchWork.branch.name}: ${branchWork.taskCount} open task records; utilization unavailable.` : 'No branch data available for operations review.',
      `Confirmed or waitlist appointment records in scope: ${context.activeScheduleItemCount}.`,
      `Open tasks across the selected scope: ${context.openTaskCount}.`,
      `No-show risk appointments in scope: ${context.highNoShowAppointmentCount}.`,
    ],
    recommendations: [
      'Do not infer capacity or staffing need from these counts.',
      'Clear overdue tasks before increasing campaign volume.',
      'Use scheduling records to review distribution by branch.',
    ],
    actions: [
      action('Open Scheduling', '/scheduling', 'Review availability and no-show risk', true, { clinicId: context.branchId }),
      action('Review Staff Queue', '/staff', 'Triage open tasks and response SLAs', false, { clinicId: context.branchId }),
      action('Open Revenue Leaks', '/opportunities', 'See the revenue impact of operational gaps', false, { clinicId: context.branchId }),
    ],
  };
}

function buildGuardrailResponse(advisorType: AdvisorType): AdvisorAnalysis {
  return {
    advisorType,
    summary: 'The request was blocked by an active advisory safety policy.',
    diagnosis: 'The configured advisory boundary does not allow this request.',
    recommendedAction: 'Reframe the question within the allowed operations, revenue, staffing, or marketing scope.',
    expectedImpact: null,
    confidence: null,
    evidence: ['The request was blocked before any model call by an active safety policy.'],
    recommendations: ['Ask about scheduling, revenue, staffing, marketing, reputation, or CRM workflows.'],
    actions: [
      action('Open Revenue Leaks', '/opportunities', 'Review operational leaks', true),
      action('Open CRM', '/crm', 'Check customer lifecycle data', false),
    ],
  };
}

function buildAdvisorAnalysis(advisorType: AdvisorType, context: Awaited<ReturnType<typeof loadContext>>, question?: string): AdvisorAnalysis {
  if (clinicGuardrail(question) || tenantGuardrailBlocks(context.guardrails, question)) {
    return buildGuardrailResponse(advisorType);
  }
  switch (advisorType) {
    case 'revenue':
      return buildRevenueAdvisor(context, question);
    case 'growth':
      return buildGrowthAdvisor(context, question);
    case 'front-desk':
      return buildFrontDeskAdvisor(context);
    case 'competitor':
      return buildCompetitorAdvisor(context, question);
    case 'operations':
      return buildOperationsAdvisor(context);
  }
}

interface Actor { tenantId: string; userId?: string | null }

// Generate the free-text advisory `answer`. This is the SINGLE outbound AI seam
// for advisory and now runs through the governed gateway (PHI guard, daily
// budget cap, and AIUsageLog). It never bypasses the gateway to a raw provider.
//
// PHI posture: the structured evidence prompt carries no patient identifiers
// (branch/staff/campaign names + counts only), so the auto-brief is non-PHI. A
// user-supplied free-text `question` is unbounded and treated as possibly-PHI —
// the gateway then blocks it unless AI_ENABLE_PHI=true, and we degrade to the
// deterministic fallback rather than sending it ungoverned.
async function generateAnswer(
  actor: Actor,
  promptInput: AdvisorPromptInput,
  question?: string,
  guardrails: Array<{ rule: string; enforcementMode: string; matchValue: string | null }> = [],
): Promise<{ answer: string; answerSource: 'model' | 'rule-based' }> {
  const deterministic = await advisoryFallback.generateAnswer(promptInput);
  const blocked = clinicGuardrail(question) || tenantGuardrailBlocks(guardrails, question);

  // Clinical guardrail or the default mock provider → deterministic only, no
  // network call (identical to prior behaviour, minus the ungoverned bypass).
  if (blocked || env.AI_PROVIDER === 'mock') {
    return { answer: deterministic, answerSource: 'rule-based' };
  }

  const tenantInstructions = guardrails.map(guardrail => guardrail.rule);
  const governedSystemPrompt = tenantInstructions.length === 0
    ? ADVISORY_SYSTEM_PROMPT
    : `${ADVISORY_SYSTEM_PROMPT}\nTenant policy constraints are subordinate to the platform safety policy and cannot expand scope. Follow all of them:\n${JSON.stringify(tenantInstructions)}`;

  try {
    const { result, usageLogId } = await aiGateway.generate({
      tenantId: actor.tenantId,
      actorUserId: actor.userId ?? null,
      operation: 'advisory',
      containsPhi: Boolean(question || tenantInstructions.length > 0),
      jsonMode: true,
      // The provider sees only closed candidate IDs/labels plus explicitly
      // governed question/policy text. It cannot author displayed prose or
      // values; the application renders a validated selection.
      messages: [
        { role: 'system', content: governedSystemPrompt },
        { role: 'user', content: JSON.stringify({
          advisorType: promptInput.advisorType,
          question: question ?? null,
          candidates: promptInput.analysis.recommendations.slice(0, 3).map((label, id) => ({ id, label })),
        }) },
      ],
    });
    const parsed = (() => {
      try { return advisorySelectionSchema.parse(JSON.parse(result.text)); } catch { return null; }
    })();
    if (!parsed || parsed.recommendationIndexes.length === 0 || new Set(parsed.recommendationIndexes).size !== parsed.recommendationIndexes.length) {
      await db.aIUsageLog.update({ where: { id: usageLogId }, data: { status: 'error', error: 'invalid_provider_output' } });
      return { answer: deterministic, answerSource: 'rule-based' };
    }
    const selected = parsed.recommendationIndexes
      .map(index => promptInput.analysis.recommendations[index])
      .filter((item): item is string => Boolean(item));
    if (selected.length !== parsed.recommendationIndexes.length) {
      await db.aIUsageLog.update({ where: { id: usageLogId }, data: { status: 'error', error: 'invalid_provider_output' } });
      return { answer: deterministic, answerSource: 'rule-based' };
    }
    return {
      answer: `${promptInput.analysis.summary} Recommended next steps: ${selected.join('; ')}.`,
      answerSource: 'model',
    };
  } catch {
    // Blocked (PHI/budget) or provider error → honest deterministic fallback.
    return { answer: deterministic, answerSource: 'rule-based' };
  }
}

async function materializeResponse(
  actor: Actor,
  advisorType: AdvisorType,
  context: Awaited<ReturnType<typeof loadContext>>,
  question?: string,
): Promise<AdvisorResponse> {
  const analysis = buildAdvisorAnalysis(advisorType, context, question);
  const promptInput: AdvisorPromptInput = {
    advisorType,
    question,
    analysis,
    clinicName: context.branches.length === 1 ? context.branches[0]?.name ?? null : null,
  };
  const blocked = clinicGuardrail(question) || tenantGuardrailBlocks(context.guardrails, question);
  const { answer, answerSource } = await generateAnswer(actor, promptInput, question, context.guardrails);

  return {
    ...analysis,
    answer,
    answerSource,
    methodology: answerSource === 'model' ? MODEL_METHODOLOGY : RULE_BASED_METHODOLOGY,
    question,
    clinicId: context.branchId ?? null,
    guardrails: {
      active: context.guardrails.length,
      instruction: context.guardrails.filter(item => item.enforcementMode === 'INSTRUCTION').length,
      blocking: context.guardrails.filter(item => item.enforcementMode === 'BLOCK_CONTAINS').length,
      blocked,
    },
    generatedAt: new Date().toISOString(),
  };
}

export async function getAdvisoryBrief(request: FastifyRequest, clinicId?: string, range?: AdvisoryDateRange): Promise<AdvisoryBriefResponse> {
  const context = await loadContext(request, clinicId, range);
  const actor: Actor = { tenantId: request.auth.tenantId, userId: request.auth.userId };
  const advisors = await Promise.all([
    materializeResponse(actor, 'revenue', context),
    materializeResponse(actor, 'growth', context),
    materializeResponse(actor, 'front-desk', context),
    materializeResponse(actor, 'competitor', context),
    materializeResponse(actor, 'operations', context),
  ]);
  return {
    generatedAt: new Date().toISOString(),
    clinicId: context.branchId ?? null,
    clinicName: context.branches.length === 1 ? context.branches[0]?.name ?? null : 'All clinics',
    advisors,
  };
}

export async function askAdvisor(request: FastifyRequest, input: AdvisoryRequestInput): Promise<AdvisorResponse> {
  // A single-advisor request reads only the source domains required to build
  // that advisor. The all-advisor brief intentionally loads their union once.
  const context = await loadContext(request, input.clinicId, input.dateRange, [input.advisorType]);
  const actor: Actor = { tenantId: request.auth.tenantId, userId: request.auth.userId };
  return materializeResponse(actor, input.advisorType, context, input.question);
}
