// ===========================================================================
// Clinic limits for CRM records, signals and recommendations.
//
// Postgres row security separates tenants, not clinics, so routes narrow for
// themselves. Every helper takes the result of `limitedBranch()`: null means
// there is nothing to hide (tenant-wide caller, or a one-clinic tenant).
// ===========================================================================

import type { Prisma } from '../../generated/prisma/client';
import { db } from '../../lib/db';
import { appointmentRequestScope, exclusiveBranchCallScope } from '../receptionist/branchScope';

/** A lead has no clinic of its own: it takes its patient's, and is shared until it has one. */
export function leadScope(branch: string | null): Prisma.LeadWhereInput {
  if (!branch) return {};
  return { AND: [{ OR: [{ patientId: null }, { patient: { is: { branchId: branch } } }] }] };
}

/** For consent and suppression rows, which name a patient, a lead, or both. */
export async function contactScope(tenantId: string, branch: string | null) {
  if (!branch) return {};
  // `leadId` carries no relation, so leads belonging elsewhere are listed out.
  const hidden = await db.lead.findMany({
    where: { tenantId, patient: { is: { branchId: { not: branch } } } },
    select: { id: true },
  });
  return { AND: [
    { OR: [{ patientId: null }, { patient: { is: { branchId: branch } } }] },
    { OR: [{ leadId: null }, { leadId: { notIn: hidden.map(row => row.id) } }] },
  ] };
}

type Resolver = (tenantId: string, branch: string, ids: string[]) => Promise<{ id: string }[]>;
const own = (branch: string, ids: string[]) => ({ id: { in: ids }, branchId: branch });
const select = { id: true } as const;

/** How each kind of record a signal can point at is tied to a clinic. */
const SIGNAL_ENTITIES: Record<string, Resolver> = {
  appointment: (tenantId, b, ids) => db.appointment.findMany({ where: { tenantId, ...own(b, ids) }, select }),
  appointmentRequest: (tenantId, b, ids) => db.appointmentRequest.findMany({ where: { tenantId, id: { in: ids }, ...appointmentRequestScope(b) }, select }),
  campaign: (tenantId, b, ids) => db.campaign.findMany({ where: { tenantId, ...own(b, ids) }, select }),
  campaignDelivery: (tenantId, b, ids) => db.campaignDelivery.findMany({ where: { tenantId, id: { in: ids }, campaign: { is: { branchId: b } } }, select }),
  conversation: (tenantId, b, ids) => db.conversation.findMany({ where: { tenantId, ...own(b, ids) }, select }),
  depositRequirement: (tenantId, b, ids) => db.depositRequirement.findMany({ where: { tenantId, ...own(b, ids) }, select }),
  eligibilityVerification: (tenantId, b, ids) => db.eligibilityVerification.findMany({ where: { tenantId, ...own(b, ids) }, select }),
  intakePacket: (tenantId, b, ids) => db.patientIntakePacket.findMany({ where: { tenantId, id: { in: ids }, patient: { is: { branchId: b } } }, select }),
  lead: (tenantId, b, ids) => db.lead.findMany({ where: { tenantId, id: { in: ids }, ...leadScope(b) }, select }),
  opportunity: (tenantId, b, ids) => db.opportunity.findMany({ where: { tenantId, ...own(b, ids) }, select }),
  patient: (tenantId, b, ids) => db.patient.findMany({ where: { tenantId, ...own(b, ids) }, select }),
  patientInsurancePolicy: (tenantId, b, ids) => db.patientInsurancePolicy.findMany({ where: { tenantId, ...own(b, ids) }, select }),
  paymentRequest: (tenantId, b, ids) => db.paymentRequest.findMany({ where: { tenantId, ...own(b, ids) }, select }),
  priorAuthorization: (tenantId, b, ids) => db.priorAuthorization.findMany({ where: { tenantId, ...own(b, ids) }, select }),
  receptionistCallLog: (tenantId, b, ids) => db.receptionistCallLog.findMany({
    where: { tenantId, id: { in: ids }, OR: [{ patient: { is: { branchId: b } } }, { patientId: null, ...exclusiveBranchCallScope(b) }] },
    select,
  }),
  revenueLeak: (tenantId, b, ids) => db.revenueLeak.findMany({ where: { tenantId, ...own(b, ids) }, select }),
  staffTask: (tenantId, b, ids) => db.staffTask.findMany({ where: { tenantId, ...own(b, ids) }, select }),
};

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Signals about the clinic's own records. One that cannot be placed stays hidden. */
export async function signalScope(tenantId: string, branch: string | null): Promise<Prisma.OperationalSignalWhereInput> {
  if (!branch) return {};
  const signals = await db.operationalSignal.findMany({ where: { tenantId }, select: { id: true, entityType: true, entityId: true } });
  const wanted = new Map<string, string[]>();
  for (const signal of signals) {
    if (!signal.entityId || !UUID.test(signal.entityId) || !SIGNAL_ENTITIES[signal.entityType]) continue;
    wanted.set(signal.entityType, [...(wanted.get(signal.entityType) ?? []), signal.entityId]);
  }
  const found = new Set<string>();
  for (const [entityType, entityIds] of wanted) {
    for (const row of await SIGNAL_ENTITIES[entityType]!(tenantId, branch, entityIds)) found.add(`${entityType}:${row.id}`);
  }
  return { id: { in: signals.filter(s => found.has(`${s.entityType}:${s.entityId}`)).map(s => s.id) } };
}

/** A recommendation follows its signal, or the clinic it was scanned for. */
export async function recommendationScope(tenantId: string, branch: string | null): Promise<Prisma.AIRecommendationWhereInput> {
  if (!branch) return {};
  return { AND: [{ OR: [
    { signal: { is: await signalScope(tenantId, branch) } },
    { sourceData: { path: ['branchScope'], equals: branch } },
  ] }] };
}
