import { randomBytes, createHmac, createHash } from 'node:crypto';
import { z } from 'zod';
import { db } from './db';
import { env } from './../config/env';
import { runWithTenantContext } from './tenantContext';
import { emitBusinessEvent, upsertSignal, createRecommendation } from './intelligence';
import type { Prisma } from '../generated/prisma/client';

// ===========================================================================
// Patient Intake + Consent engine. Prepares patients before the visit, captures
// consent (reconciled with CommunicationConsent), links insurance/estimate/
// payment context, and raises rule-based gaps for staff. No PHI in logs/events;
// documents are metadata-only unless real object storage exists. Public access
// uses a hashed, expiring, packet-scoped token.
// ===========================================================================

export const SECTION_TYPES = [
  'demographics', 'communication_consent', 'insurance', 'insurance_card', 'photo_id',
  'payment_policy', 'estimate_acknowledgement', 'consent_forms', 'pre_visit_checklist', 'custom',
] as const;
export type SectionType = typeof SECTION_TYPES[number];

// Approved acknowledgement copy is server-owned and versioned. Clients submit
// only the exact identifier returned in publicView; arbitrary text or a missing
// checkbox can never be interpreted as acceptance.
function canonicalTemplate(id: string, version: string, text: string) {
  return { id, version, text, contentHash: createHash('sha256').update(text, 'utf8').digest('hex') };
}

export const INTAKE_ACKNOWLEDGEMENTS = {
  communication_consent: {
    ...canonicalTemplate('communication_choices:v1', 'v1', 'I understand each selected channel authorizes the clinic to contact me for healthcare operations, consent is not a condition of care, message or data rates may apply, I may opt out at any time, and these channels are not for emergencies.'),
    purpose: 'healthcare_operations',
    jurisdiction: 'US',
  },
  payment_policy: {
    ...canonicalTemplate('payment_policy:v1', 'v1', 'I have reviewed and accept the clinic payment and deposit policy presented for this intake.'),
  },
  estimate_acknowledgement: {
    ...canonicalTemplate('estimate_acknowledgement:v1', 'v1', 'I understand the patient responsibility amount presented is an estimate, not a guarantee, and may change after insurer adjudication.'),
  },
  consent_forms: {
    ...canonicalTemplate('consent_forms:standard:v1', 'v1', 'I have reviewed and explicitly acknowledge the clinic consent form presented with this intake.'),
  },
} as const;

type AcknowledgementSection = keyof typeof INTAKE_ACKNOWLEDGEMENTS;

function approvedAcknowledgement(sectionType: string) {
  return sectionType in INTAKE_ACKNOWLEDGEMENTS
    ? INTAKE_ACKNOWLEDGEMENTS[sectionType as AcknowledgementSection]
    : null;
}

// A generated section is required unless an explicit server policy says
// otherwise. Staff may later waive a required section only with an audited,
// structured disposition; client timestamps/status alone never satisfy it.
export const SECTION_REQUIREMENT_POLICY: Record<SectionType, boolean> = {
  demographics: true,
  communication_consent: true,
  insurance: true,
  insurance_card: true,
  photo_id: true,
  payment_policy: true,
  estimate_acknowledgement: true,
  consent_forms: true,
  pre_visit_checklist: true,
  custom: true,
};
const TOKEN_TTL_DAYS = 7;
export const MUTABLE_PACKET_STATUSES = ['draft', 'sent', 'in_progress'] as const;
export const REVIEWABLE_PACKET_STATUSES = ['submitted', 'needs_review'] as const;
export const FINAL_PACKET_STATUSES = ['submitted', 'needs_review', 'approved', 'rejected', 'cancelled', 'expired'] as const;

const text = (max = 160) => z.string().trim().min(1, 'Required').max(max);
const optionalText = (max = 160) => z.string().trim().max(max).optional();
const acknowledgementSchema = (sectionType: AcknowledgementSection) => z.object({
  accepted: z.literal(true, { error: 'Explicit acceptance is required' }),
  acknowledgementId: z.literal(INTAKE_ACKNOWLEDGEMENTS[sectionType].id),
}).strict().transform(value => ({
  ...value,
  version: INTAKE_ACKNOWLEDGEMENTS[sectionType].version,
  contentHash: INTAKE_ACKNOWLEDGEMENTS[sectionType].contentHash,
}));

export const INTAKE_SECTION_SCHEMAS: Record<SectionType, z.ZodType<Record<string, unknown>>> = {
  demographics: z.object({
    firstName: text(100), lastName: text(100),
    email: z.email().max(254).optional(),
    phone: z.string().trim().min(3).max(32).regex(/^[+()\-.\s\d]+$/, 'Enter a valid phone number').optional(),
  }).strict().refine(value => Boolean(value.email || value.phone), { message: 'Provide an email address or phone number', path: ['email'] }),
  communication_consent: z.object({
    sms: z.boolean(), email: z.boolean(), voice: z.boolean(),
    acknowledged: z.literal(true, { error: 'Confirm that you reviewed all communication choices' }),
  }).strict(),
  insurance: z.object({
    payerName: optionalText(), planName: optionalText(), memberId: text(), groupNumber: optionalText(),
  }).strict().refine(value => Boolean(value.payerName || value.planName), { message: 'Provide the payer or plan name', path: ['payerName'] }),
  insurance_card: z.object({
    hasFront: z.boolean(), hasBack: z.boolean(), fileName: optionalText(120),
    mimeType: z.enum(['image/jpeg', 'image/png', 'application/pdf']).optional(),
    fileSize: z.number().int().positive().max(15_000_000).optional(),
  }).strict().refine(value => value.hasFront || value.hasBack, { message: 'Confirm that at least one side is ready', path: ['hasFront'] }),
  photo_id: z.object({
    hasFront: z.boolean(), hasBack: z.boolean(), fileName: optionalText(120),
    mimeType: z.enum(['image/jpeg', 'image/png', 'application/pdf']).optional(),
    fileSize: z.number().int().positive().max(15_000_000).optional(),
  }).strict().refine(value => value.hasFront, { message: 'Confirm that the photo ID is ready', path: ['hasFront'] }),
  payment_policy: acknowledgementSchema('payment_policy'),
  estimate_acknowledgement: acknowledgementSchema('estimate_acknowledgement'),
  pre_visit_checklist: z.object({ accepted: z.literal(true, { error: 'Explicit confirmation is required' }) }).strict(),
  consent_forms: acknowledgementSchema('consent_forms'),
  // Custom sections are rejected until a tenant-bound, versioned server
  // template exists. A bare client boolean is not durable consent evidence.
  custom: z.object({}).strict().superRefine((_value, ctx) => ctx.addIssue({ code: 'custom', message: 'This custom form is not configured with an approved template' })),
};

export class IntakeSectionValidationError extends Error {
  readonly issues: Array<{ field: string; message: string }>;
  constructor(sectionType: string, issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>) {
    super('intake_section_invalid');
    this.name = 'IntakeSectionValidationError';
    this.issues = issues.map(issue => ({ field: issue.path.map(String).join('.') || sectionType, message: issue.message }));
  }
}

export function validateSectionData(sectionType: string, data: unknown): Record<string, unknown> {
  if (!SECTION_TYPES.includes(sectionType as SectionType)) {
    throw new IntakeSectionValidationError(sectionType, [{ path: ['sectionType'], message: 'Unsupported intake section' }]);
  }
  const parsed = INTAKE_SECTION_SCHEMAS[sectionType as SectionType].safeParse(data);
  if (!parsed.success) throw new IntakeSectionValidationError(sectionType, parsed.error.issues);
  return parsed.data;
}

// Object storage is not wired — documents stay metadata-only (truthful).
export const OBJECT_STORAGE_ENABLED = false;

// --- Token + hashing helpers -----------------------------------------------
export function newIntakeToken(): { token: string; hash: string } {
  const token = randomBytes(24).toString('hex');
  return { token, hash: hashIntakeToken(token) };
}
export function hashIntakeToken(token: string): string {
  return createHmac('sha256', env.JWT_SECRET).update(`intake:${token}`).digest('hex');
}
export function hashValue(value: string | undefined | null): string | null {
  if (!value) return null;
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

async function writeAudit(
  tenantId: string,
  actorUserId: string | null,
  action: string,
  resourceId: string,
  metadata: Prisma.InputJsonObject,
  options: { tx?: Prisma.TransactionClient; critical?: boolean } = {},
) {
  const write = (options.tx ?? db).auditEvent.create({ data: { tenantId, actorUserId: actorUserId ?? undefined, action, resource: 'patientIntake', resourceId, userAgent: 'intake-engine', metadata } });
  if (options.critical) await write;
  else await write.catch(() => {});
}

// --- Context resolution + section planning ---------------------------------
interface PacketTarget { appointmentId?: string | null; appointmentRequestId?: string | null; patientId?: string | null; leadId?: string | null }

async function resolveContext(tx: Prisma.TransactionClient, tenantId: string, target: PacketTarget) {
  let patientId = target.patientId ?? null;
  let appointmentId = target.appointmentId ?? null;
  const appointmentRequestId = target.appointmentRequestId ?? null;
  let leadId = target.leadId ?? null;

  if (appointmentId && !patientId) {
    const appt = await tx.appointment.findFirst({ where: { id: appointmentId, tenantId }, select: { patientId: true } });
    patientId = appt?.patientId ?? null;
  }
  if (appointmentRequestId && !patientId) {
    const req = await tx.appointmentRequest.findFirst({ where: { id: appointmentRequestId, tenantId }, select: { patientId: true, leadId: true } });
    patientId = req?.patientId ?? patientId;
    leadId = req?.leadId ?? leadId;
    if (!appointmentId) appointmentId = null;
  }
  return { patientId, appointmentId, appointmentRequestId, leadId };
}

// Decide which sections a packet needs from real data (no fake completeness).
async function planSections(tx: Prisma.TransactionClient, tenantId: string, ctx: { patientId: string | null; appointmentId: string | null }): Promise<SectionType[]> {
  const sections: SectionType[] = ['demographics', 'communication_consent'];
  let needsInsurance = true, needsCard = true;
  if (ctx.patientId) {
    const policy = await tx.patientInsurancePolicy.findFirst({ where: { tenantId, patientId: ctx.patientId, active: true }, select: { id: true, verificationStatus: true } });
    needsInsurance = !policy || ['inactive', 'needs_review', 'expired', 'pending'].includes(policy.verificationStatus);
    needsCard = needsInsurance;
  }
  if (needsInsurance) sections.push('insurance');
  if (needsCard) sections.push('insurance_card');
  sections.push('photo_id');

  // Payment policy when a deposit is owed or a payment failed/expired.
  let needsPayment = false;
  if (ctx.appointmentId) {
    // Prisma's PostgreSQL adapter serializes transaction callbacks. Keep these
    // reads explicit and ordered instead of starting parallel client queries.
    const dep = await tx.depositRequirement.findFirst({ where: { tenantId, appointmentId: ctx.appointmentId, status: { in: ['required', 'requested', 'link_sent'] } }, select: { id: true } });
    const pr = await tx.paymentRequest.findFirst({ where: { tenantId, appointmentId: ctx.appointmentId, status: { in: ['failed', 'expired', 'link_sent'] } }, select: { id: true } });
    needsPayment = Boolean(dep || pr);
  }
  if (needsPayment) sections.push('payment_policy');

  // Estimate acknowledgement when a responsibility estimate exists.
  const estWhere = ctx.appointmentId ? { tenantId, appointmentId: ctx.appointmentId } : ctx.patientId ? { tenantId, patientId: ctx.patientId } : null;
  if (estWhere) {
    const est = await tx.patientResponsibilityEstimate.findFirst({ where: estWhere, select: { id: true } });
    if (est) sections.push('estimate_acknowledgement');
  }
  sections.push('pre_visit_checklist');
  return sections;
}

// --- Packet generation (idempotent per appointment / request) --------------
const ACTIVE_STATUSES = ['draft', 'sent', 'in_progress', 'submitted', 'needs_review'];

function activeTargetWhere(ctx: { patientId: string | null; appointmentId: string | null; appointmentRequestId: string | null }) {
  if (ctx.appointmentId) return { appointmentId: ctx.appointmentId };
  if (ctx.appointmentRequestId) return { appointmentId: null, appointmentRequestId: ctx.appointmentRequestId };
  if (ctx.patientId) return { appointmentId: null, appointmentRequestId: null, patientId: ctx.patientId };
  return null;
}

export async function generateIntakePacket(tenantId: string, target: PacketTarget, opts: { source?: string; actorUserId?: string | null; force?: boolean } = {}) {
  const outcome = await db.$transaction(async tx => {
    const ctx = await resolveContext(tx, tenantId, target);
    const scope = activeTargetWhere(ctx);
    if (!scope) throw new Error('intake_target_required');
    const lockKey = ctx.appointmentId ? `appointment:${ctx.appointmentId}`
      : ctx.appointmentRequestId ? `request:${ctx.appointmentRequestId}`
      : `patient:${ctx.patientId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${lockKey}))`;
    const existing = await tx.patientIntakePacket.findFirst({
      where: { tenantId, status: { in: ACTIVE_STATUSES }, ...scope },
      orderBy: [{ revision: 'desc' }, { updatedAt: 'desc' }], include: { sections: true },
    });
    // `force` no longer bypasses the singleton invariant. A staff reopen is an
    // explicit audited revision operation, never an accidental duplicate.
    if (existing) return { packet: existing, created: false, ctx, sectionTypes: [] as SectionType[] };

    const prior = await tx.patientIntakePacket.findFirst({ where: { tenantId, ...scope }, orderBy: { revision: 'desc' }, select: { revision: true } });
    const sectionTypes = await planSections(tx, tenantId, { patientId: ctx.patientId, appointmentId: ctx.appointmentId });
    const packet = await tx.patientIntakePacket.create({
      data: {
        tenantId, patientId: ctx.patientId, leadId: ctx.leadId, appointmentId: ctx.appointmentId, appointmentRequestId: ctx.appointmentRequestId,
        status: 'draft', source: opts.source ?? 'staff', createdByUserId: opts.actorUserId ?? undefined,
        revision: (prior?.revision ?? 0) + 1,
        metadata: { sourceAttribution: opts.source ?? 'staff' },
        sections: { create: sectionTypes.map(t => ({ tenantId, sectionType: t, status: 'pending', required: SECTION_REQUIREMENT_POLICY[t] })) },
      }, include: { sections: true },
    });
    await writeAudit(tenantId, opts.actorUserId ?? null, 'intake.packet.created', packet.id, { source: packet.source, sections: sectionTypes.length, revision: packet.revision }, { tx, critical: true });
    return { packet, created: true, ctx, sectionTypes };
  });
  const { packet, created, ctx } = outcome;
  if (!created) return { packet, created };
  await emitBusinessEvent(tenantId, { eventType: 'intake.packet.created', entityType: 'intakePacket', entityId: packet.id, sourceModule: 'intake', payload: { source: packet.source, appointmentId: ctx.appointmentId } }).catch(() => {});
  return { packet, created };
}

// Generate (or rotate) the public token. Returns the RAW token once.
export async function issueIntakeToken(tenantId: string, packetId: string, actorUserId?: string | null): Promise<string> {
  const { token, hash } = newIntakeToken();
  const expires = new Date(Date.now() + TOKEN_TTL_DAYS * 86400000);
  await db.$transaction(async tx => {
    const packet = await tx.patientIntakePacket.findFirst({ where: { id: packetId, tenantId }, select: { status: true, metadata: true } });
    if (!packet) throw new Error('packet_not_found');
    if (!MUTABLE_PACKET_STATUSES.includes(packet.status as typeof MUTABLE_PACKET_STATUSES[number])) throw new Error('packet_read_only');
    const status = packet.status === 'draft' ? 'sent' : packet.status;
    const priorMetadata = packet.metadata && typeof packet.metadata === 'object' && !Array.isArray(packet.metadata)
      ? packet.metadata as Prisma.JsonObject : {};
    const recoveringMigrationLoss = priorMetadata.secureLinkReissueRequired === true;
    const changed = await tx.patientIntakePacket.updateMany({
      where: { id: packetId, tenantId, status: packet.status },
      data: {
        publicTokenHash: hash, tokenExpiresAt: expires, status,
        ...(recoveringMigrationLoss ? { metadata: {
          ...priorMetadata,
          secureLinkReissueRequired: false,
          secureLinkReissuedAt: new Date().toISOString(),
        } as Prisma.InputJsonObject } : {}),
      },
    });
    if (changed.count !== 1) throw new Error('packet_conflict');
    await writeAudit(tenantId, actorUserId ?? null, 'intake.public_token.generated', packetId, {
      expiresAt: expires.toISOString(), migrationRecovery: recoveringMigrationLoss,
    }, { tx, critical: true });
  });
  await emitBusinessEvent(tenantId, { eventType: 'intake.packet.sent', entityType: 'intakePacket', entityId: packetId, sourceModule: 'intake', payload: {} }).catch(() => {});
  return token;
}

// --- Readiness -------------------------------------------------------------
export interface IntakeSectionReadinessInput {
  sectionType: string;
  status: string;
  data?: unknown;
  required?: boolean;
  waiverReason?: string | null;
  gapDisposition?: string | null;
}

export function sectionIsSatisfied(section: IntakeSectionReadinessInput): boolean {
  if (section.required === false) return true;
  if (section.status === 'waived') {
    return Boolean(section.waiverReason?.trim() && section.gapDisposition);
  }
  if (section.status !== 'completed' || !SECTION_TYPES.includes(section.sectionType as SectionType)) return false;
  return INTAKE_SECTION_SCHEMAS[section.sectionType as SectionType].safeParse(section.data).success;
}

export function unresolvedRequiredSections(sections: IntakeSectionReadinessInput[]): string[] {
  return sections
    .filter(section => section.required !== false && !sectionIsSatisfied(section))
    .map(section => section.sectionType);
}

export function readinessScore(sections: IntakeSectionReadinessInput[]): number {
  const required = sections.filter(s => s.required !== false);
  if (required.length === 0) return 0;
  const done = required.filter(sectionIsSatisfied).length;
  return Math.round((done / required.length) * 100);
}

// --- Patient-safe public view (no internal ids/tenant) ---------------------
function patientSafeSectionData(sectionType: string, data: unknown): Record<string, unknown> | null {
  if (!SECTION_TYPES.includes(sectionType as SectionType)) return null;
  const parsed = INTAKE_SECTION_SCHEMAS[sectionType as SectionType].safeParse(data);
  return parsed.success ? parsed.data : null;
}

type PatientViewPacket = { id: string; status: string; appointmentId: string | null; tokenExpiresAt: Date | null; readinessScore: number };
type PatientViewSection = { sectionType: string; status: string; data: unknown; required?: boolean; waiverReason?: string | null; gapDisposition?: string | null };

function intakeFinalMessage(status: string): string | null {
  return status === 'approved' ? 'Your intake was approved by the clinic.'
    : status === 'rejected' ? 'This intake revision was closed. Contact the clinic or use the new link if one was sent.'
    : ['submitted', 'needs_review'].includes(status) ? 'Your intake was submitted and is waiting for clinic review.'
    : status === 'cancelled' || status === 'expired' ? 'This intake is closed.' : null;
}

async function patientSelfView(tenantId: string, packet: PatientViewPacket, sections: PatientViewSection[]) {
  const tenant = await db.tenant.findUnique({ where: { id: tenantId }, select: { name: true } });
  let appointmentSummary: { service: string; startsAt: string } | null = null;
  if (packet.appointmentId) {
    const appt = await db.appointment.findFirst({ where: { id: packet.appointmentId, tenantId }, select: { service: true, startsAt: true } });
    if (appt) appointmentSummary = { service: appt.service, startsAt: appt.startsAt.toISOString() };
  }
  return {
    clinicName: tenant?.name ?? 'Your clinic',
    status: packet.status,
    expiresAt: packet.tokenExpiresAt?.toISOString() ?? null,
    readinessScore: readinessScore(sections),
    editable: MUTABLE_PACKET_STATUSES.includes(packet.status as typeof MUTABLE_PACKET_STATUSES[number]),
    finalMessage: intakeFinalMessage(packet.status),
    appointment: appointmentSummary,
    objectStorageEnabled: OBJECT_STORAGE_ENABLED,
    sections: sections.map(s => ({
      sectionType: s.sectionType,
      status: s.status,
      required: s.required !== false,
      data: patientSafeSectionData(s.sectionType, s.data),
      prompt: SECTION_PROMPT[s.sectionType] ?? 'Please complete this section.',
      acknowledgement: approvedAcknowledgement(s.sectionType),
      configurationError: s.sectionType === 'custom' ? 'This clinic form is not configured yet. Contact the clinic.' : null,
      gapDisposition: s.status === 'waived' ? s.gapDisposition ?? null : null,
    })),
  };
}

/**
 * Anonymous token access receives saved section data only while the packet is
 * mutable. Once submitted or otherwise final, the credential proves only the
 * right to learn the minimal lifecycle result—not to retrieve historical PHI.
 */
export async function publicView(tenantId: string, packet: PatientViewPacket, sections: PatientViewSection[]) {
  if (!MUTABLE_PACKET_STATUSES.includes(packet.status as typeof MUTABLE_PACKET_STATUSES[number])) {
    return { status: packet.status, editable: false as const, finalMessage: intakeFinalMessage(packet.status) };
  }
  return patientSelfView(tenantId, packet, sections);
}

/** Authenticated portal ownership permits the patient to view their own final data. */
export async function portalSelfView(tenantId: string, packet: PatientViewPacket, sections: PatientViewSection[]) {
  return patientSelfView(tenantId, packet, sections);
}

const SECTION_PROMPT: Record<string, string> = {
  demographics: 'Confirm your contact details.',
  communication_consent: 'Choose how we may contact you (SMS, email, voice). You can opt out anytime.',
  insurance: 'Add or update your insurance information.',
  insurance_card: 'Provide your insurance card details (metadata only — no image is stored).',
  photo_id: 'Provide your photo ID details (metadata only — no image is stored).',
  payment_policy: 'Review and acknowledge the clinic payment policy.',
  estimate_acknowledgement: 'Review your estimated patient responsibility. This is an estimate, not a guarantee.',
  pre_visit_checklist: 'Confirm the pre-visit checklist.',
  consent_forms: 'Review and accept the consent forms.',
  custom: 'Please complete this section.',
};

// --- Section submission (idempotent per packet + sectionType) --------------
export interface SectionSubmitContext { ipHash?: string | null; uaHash?: string | null; source?: string }
export interface IntakeMutationOptions { tx?: Prisma.TransactionClient; deferNonCriticalEffects?: boolean }
export interface SectionSubmissionOutcome {
  sectionId: string;
  tenantId: string;
  packetId: string;
  sectionType: string;
  packetStarted: boolean;
  insurancePatientId: string | null;
  consentEvents: Array<{ eventType: 'intake.consent.accepted' | 'intake.consent.declined' | 'intake.estimate.acknowledged'; consentType: string; status: string }>;
}

/** Core intake mutation. The caller owns commit/rollback of `tx`. */
export async function submitSectionMutation(
  tx: Prisma.TransactionClient,
  tenantId: string,
  packetId: string,
  sectionType: string,
  data: Record<string, unknown>,
  ctx: SectionSubmitContext = {},
  actorUserId?: string | null,
): Promise<SectionSubmissionOutcome> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${`intake:${packetId}`}))`;
  const packet = await tx.patientIntakePacket.findFirst({ where: { id: packetId, tenantId }, select: { id: true, patientId: true, leadId: true, status: true, startedAt: true } });
  if (!packet) throw new Error('packet_not_found');
  if (!MUTABLE_PACKET_STATUSES.includes(packet.status as typeof MUTABLE_PACKET_STATUSES[number])) throw new Error('packet_read_only');
  const section = await tx.patientIntakeSection.findFirst({ where: { packetId, sectionType } });
  if (!section) throw new Error('section_not_found');
  const safe = validateSectionData(sectionType, data);

  const packetStarted = packet.status === 'draft' || packet.status === 'sent';
  if (packet.status === 'draft' || packet.status === 'sent') {
    await tx.patientIntakePacket.update({ where: { id: packetId }, data: { status: 'in_progress', startedAt: packet.startedAt ?? new Date() } });
  }

  // Sanitize stored section data — never store raw card/ID numbers or images.
  await tx.patientIntakeSection.update({ where: { id: section.id }, data: { data: safe as Prisma.InputJsonValue, status: 'completed', completedAt: new Date() } });
  await writeAudit(tenantId, actorUserId ?? null, 'intake.section.updated', section.id, { sectionType }, { tx, critical: true });

  // Related consent/insurance/document state is part of the same critical
  // transaction. Only downstream workflow events are deferred until commit.
  const consentEvents: SectionSubmissionOutcome['consentEvents'] = [];
  if (sectionType === 'communication_consent') await applyCommunicationConsent(tx, tenantId, packet, safe, ctx, actorUserId, consentEvents);
  const insurancePatientId = sectionType === 'insurance' ? await applyInsuranceUpdate(tx, tenantId, packet, safe, actorUserId) : null;
  if (sectionType === 'insurance_card' || sectionType === 'photo_id') await recordDocumentMetadata(tx, tenantId, packetId, section.id, sectionType, safe);
  if (sectionType === 'estimate_acknowledgement') await recordConsent(tx, tenantId, packet, 'estimate_acknowledgement', safe, ctx, actorUserId, consentEvents, 'intake.estimate.acknowledged');
  if (sectionType === 'payment_policy') await recordConsent(tx, tenantId, packet, 'payment_policy', safe, ctx, actorUserId, consentEvents);
  if (sectionType === 'consent_forms') await recordConsent(tx, tenantId, packet, 'consent_forms', safe, ctx, actorUserId, consentEvents);

  const currentSections = await tx.patientIntakeSection.findMany({
    where: { packetId },
    select: { sectionType: true, status: true, data: true, required: true, waiverReason: true, gapDisposition: true },
  });
  await tx.patientIntakePacket.update({ where: { id: packetId }, data: { readinessScore: readinessScore(currentSections) } });

  return { sectionId: section.id, tenantId, packetId, sectionType, packetStarted, insurancePatientId, consentEvents };
}

export async function emitSectionSubmissionEffects(outcome: SectionSubmissionOutcome): Promise<void> {
  if (outcome.packetStarted) {
    await emitBusinessEvent(outcome.tenantId, { eventType: 'intake.packet.started', entityType: 'intakePacket', entityId: outcome.packetId, sourceModule: 'intake', payload: {} }).catch(() => {});
  }
  await emitBusinessEvent(outcome.tenantId, { eventType: 'intake.section.completed', entityType: 'intakeSection', entityId: outcome.sectionId, sourceModule: 'intake', payload: { sectionType: outcome.sectionType } }).catch(() => {});
  for (const event of outcome.consentEvents) {
    await emitBusinessEvent(outcome.tenantId, { eventType: event.eventType, entityType: 'intakePacket', entityId: outcome.packetId, sourceModule: 'intake', payload: { consentType: event.consentType, status: event.status } }).catch(() => {});
  }
  if (outcome.insurancePatientId) {
    await emitBusinessEvent(outcome.tenantId, { eventType: 'intake.insurance.updated', entityType: 'patient', entityId: outcome.insurancePatientId, sourceModule: 'intake', payload: {} }).catch(() => {});
  }
}

export async function submitSection(tenantId: string, packetId: string, sectionType: string, data: Record<string, unknown>, ctx: SectionSubmitContext = {}, actorUserId?: string | null, options: IntakeMutationOptions = {}) {
  const outcome = options.tx
    ? await submitSectionMutation(options.tx, tenantId, packetId, sectionType, data, ctx, actorUserId)
    : await db.$transaction(tx => submitSectionMutation(tx, tenantId, packetId, sectionType, data, ctx, actorUserId));
  // An outer-transaction caller must emit only after it has committed.
  if (!options.deferNonCriticalEffects && !options.tx) await emitSectionSubmissionEffects(outcome);
  return outcome.sectionId;
}

function str(v: unknown): string | null { return typeof v === 'string' && v.trim() ? v.trim().slice(0, 160) : null; }

// --- Consent reconciliation ------------------------------------------------
const CHANNEL_CONSENT_TYPE: Record<string, string> = { sms: 'communication_sms', email: 'communication_email', voice: 'communication_voice' };
const COMMUNICATION_CONSENT_TYPES = new Set(Object.values(CHANNEL_CONSENT_TYPE));

async function applyCommunicationConsent(tx: Prisma.TransactionClient, tenantId: string, packet: { id: string; patientId: string | null; leadId: string | null }, data: Record<string, unknown>, ctx: SectionSubmitContext, actorUserId: string | null | undefined, consentEvents: SectionSubmissionOutcome['consentEvents']) {
  for (const channel of ['sms', 'email', 'voice'] as const) {
    if (!(channel in data)) continue; // only act on explicitly provided choices
    const optedIn = data[channel] === true;
    const status = optedIn ? 'opted_in' : 'opted_out';
    // Update the campaign source of truth (idempotent on the unique key).
    const existing = await tx.communicationConsent.findFirst({ where: { tenantId, patientId: packet.patientId ?? null, leadId: packet.leadId ?? null, channel } });
    if (existing) await tx.communicationConsent.update({ where: { id: existing.id }, data: { status, source: 'intake', capturedAt: new Date(), revokedAt: optedIn ? null : new Date() } });
    else await tx.communicationConsent.create({ data: { tenantId, patientId: packet.patientId, leadId: packet.leadId, channel, status, source: 'intake', revokedAt: optedIn ? null : new Date() } });
    await recordConsent(tx, tenantId, packet, CHANNEL_CONSENT_TYPE[channel], { accepted: optedIn }, ctx, actorUserId, consentEvents, optedIn ? 'intake.consent.accepted' : 'intake.consent.declined');
  }
}

// Insert a versioned consent record (idempotent per packet + consentType +
// status flip — never erases history; a new decision is a new accepted/revoked row).
async function recordConsent(tx: Prisma.TransactionClient, tenantId: string, packet: { id: string; patientId: string | null; leadId: string | null }, consentType: string, data: Record<string, unknown>, ctx: SectionSubmitContext, actorUserId: string | null | undefined, consentEvents: SectionSubmissionOutcome['consentEvents'], eventType?: 'intake.consent.accepted' | 'intake.consent.declined' | 'intake.estimate.acknowledged') {
  const accepted = data.accepted === true;
  const status = accepted ? 'accepted' : 'declined';
  const communicationDecision = COMMUNICATION_CONSENT_TYPES.has(consentType);
  const acknowledgement = communicationDecision
    ? INTAKE_ACKNOWLEDGEMENTS.communication_consent
    : approvedAcknowledgement(consentType);
  const purpose = communicationDecision ? INTAKE_ACKNOWLEDGEMENTS.communication_consent.purpose : null;
  const jurisdiction = communicationDecision ? INTAKE_ACKNOWLEDGEMENTS.communication_consent.jurisdiction : null;
  const latest = await tx.patientConsentRecord.findFirst({ where: { tenantId, packetId: packet.id, consentType }, orderBy: { createdAt: 'desc' } });
  if (latest && latest.status === status
      && latest.templateId === (acknowledgement?.id ?? null)
      && latest.version === (acknowledgement?.version ?? 'v1')
      && latest.contentHash === (acknowledgement?.contentHash ?? null)
      && latest.purpose === purpose && latest.jurisdiction === jurisdiction) return;
  await tx.patientConsentRecord.create({
    data: {
      tenantId, packetId: packet.id, patientId: packet.patientId, leadId: packet.leadId, consentType, status,
      templateId: acknowledgement?.id ?? null,
      version: acknowledgement?.version ?? 'v1',
      contentHash: acknowledgement?.contentHash ?? null,
      purpose,
      jurisdiction,
      source: ctx.source ?? 'intake', consentTextSnapshot: acknowledgement?.text ?? (typeof data.consentText === 'string' ? data.consentText.slice(0, 500) : null),
      acceptedAt: accepted ? new Date() : null, revokedAt: accepted ? null : new Date(), ipAddressHash: ctx.ipHash ?? null, userAgentHash: ctx.uaHash ?? null,
    },
  });
  await writeAudit(tenantId, actorUserId ?? null, accepted ? 'intake.consent.accepted' : 'intake.consent.revoked', packet.id, {
    consentType, status,
    ...(acknowledgement ? { acknowledgementId: acknowledgement.id, version: acknowledgement.version, contentHash: acknowledgement.contentHash } : {}),
    ...(purpose ? { purpose, jurisdiction } : {}),
  }, { tx, critical: true });
  if (eventType) consentEvents.push({ eventType, consentType, status });
}

// --- Insurance update (links to existing PatientInsurancePolicy) -----------
async function applyInsuranceUpdate(tx: Prisma.TransactionClient, tenantId: string, packet: { patientId: string | null }, data: Record<string, unknown>, actorUserId?: string | null): Promise<string | null> {
  if (!packet.patientId) return null;
  // The public contract permits either a payer or plan label. Persist the
  // supplied plan when present and otherwise use the payer as the bounded,
  // human-reviewable policy label so accepted data is never silently dropped.
  const planName = str(data.planName) ?? str(data.payerName); const memberId = str(data.memberId);
  if (!planName || !memberId) return null;
  const patient = await tx.patient.findFirst({ where: { id: packet.patientId, tenantId }, select: { branchId: true } });
  if (!patient) return null;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${packet.patientId!}))`;
  const active = await tx.patientInsurancePolicy.findMany({
    where: { tenantId, patientId: packet.patientId!, active: true },
    orderBy: { coverageOrder: 'asc' },
  });
  const same = active.find(policy => policy.memberId === memberId);
  if (same) {
    await tx.patientInsurancePolicy.update({ where: { id: same.id }, data: { planName, groupNumber: str(data.groupNumber) ?? same.groupNumber, verificationStatus: 'needs_review', verifiedAt: null } });
  } else {
    // Intake must not silently replace primary coverage. A newly supplied card
    // becomes the next coordination order and remains pending human review.
    const nextOrder = Math.max(0, ...active.map(policy => policy.coverageOrder)) + 1;
    await tx.patientInsurancePolicy.create({ data: { tenantId, branchId: patient.branchId, patientId: packet.patientId!, planName, memberId, groupNumber: str(data.groupNumber), coverageOrder: nextOrder, verificationStatus: 'needs_review' } });
  }
  await writeAudit(tenantId, actorUserId ?? null, 'intake.insurance.updated', packet.patientId, { source: 'patient_intake' }, { tx, critical: true });
  return packet.patientId;
}

// --- Document metadata (metadata-only; never fakes binary upload) ----------
async function recordDocumentMetadata(tx: Prisma.TransactionClient, tenantId: string, packetId: string, sectionId: string, sectionType: string, data: Record<string, unknown>) {
  const docType = sectionType === 'photo_id' ? 'photo_id' : 'insurance_card_front';
  const existing = await tx.patientIntakeDocument.findFirst({ where: { tenantId, packetId, sectionId, documentType: docType } });
  const payload = { fileName: str(data.fileName), mimeType: str(data.mimeType), fileSize: typeof data.fileSize === 'number' ? data.fileSize : null, status: OBJECT_STORAGE_ENABLED ? 'uploaded' : 'metadata_only' as string };
  if (existing) await tx.patientIntakeDocument.update({ where: { id: existing.id }, data: payload });
  else await tx.patientIntakeDocument.create({ data: { tenantId, packetId, sectionId, documentType: docType, ...payload } });
}

// --- Submit (idempotent) ---------------------------------------------------
export type PacketSubmissionOutcome = Awaited<ReturnType<typeof submitPacketMutation>>;

/** Core packet submission. The caller owns commit/rollback of `tx`. */
export async function submitPacketMutation(tx: Prisma.TransactionClient, tenantId: string, packetId: string, actorUserId?: string | null) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${`intake:${packetId}`}))`;
  const packet = await tx.patientIntakePacket.findFirst({ where: { id: packetId, tenantId }, include: { sections: true } });
  if (!packet) throw new Error('packet_not_found');
  if (['submitted', 'needs_review', 'approved', 'rejected'].includes(packet.status)) {
    return { packet, alreadySubmitted: true }; // idempotent
  }
  if (!MUTABLE_PACKET_STATUSES.includes(packet.status as typeof MUTABLE_PACKET_STATUSES[number])) throw new Error('packet_read_only');
  const score = readinessScore(packet.sections);
  const hasGaps = unresolvedRequiredSections(packet.sections).length > 0
    || packet.sections.some(s => s.status === 'needs_review');
  const status = hasGaps ? 'needs_review' : 'submitted';
  const changed = await tx.patientIntakePacket.updateMany({ where: { id: packetId, tenantId, status: packet.status }, data: { status, submittedAt: new Date(), readinessScore: score } });
  if (changed.count !== 1) {
    const current = await tx.patientIntakePacket.findFirstOrThrow({ where: { id: packetId, tenantId }, include: { sections: true } });
    return { packet: current, alreadySubmitted: true };
  }
  const updated = await tx.patientIntakePacket.findFirstOrThrow({ where: { id: packetId, tenantId }, include: { sections: true } });
  await writeAudit(tenantId, actorUserId ?? null, 'intake.packet.submitted', packetId, { status, readinessScore: score }, { tx, critical: true });
  return { packet: updated, alreadySubmitted: false };
}

export async function emitPacketSubmissionEffects(tenantId: string, outcome: PacketSubmissionOutcome): Promise<void> {
  if (outcome.alreadySubmitted) return;
  await emitBusinessEvent(tenantId, { eventType: 'intake.packet.submitted', entityType: 'intakePacket', entityId: outcome.packet.id, sourceModule: 'intake', payload: { status: outcome.packet.status, readinessScore: outcome.packet.readinessScore } }).catch(() => {});
  await runIntakeIntelligence(tenantId, outcome.packet);
}

export async function submitPacket(tenantId: string, packetId: string, actorUserId?: string | null, options: IntakeMutationOptions = {}) {
  const outcome = options.tx
    ? await submitPacketMutation(options.tx, tenantId, packetId, actorUserId)
    : await db.$transaction(tx => submitPacketMutation(tx, tenantId, packetId, actorUserId));
  if (!options.deferNonCriticalEffects && !options.tx) await emitPacketSubmissionEffects(tenantId, outcome);
  return outcome;
}

// --- Rule-based intelligence (gaps → signals/recs/tasks/alerts) ------------
export async function runIntakeIntelligence(tenantId: string, packet: { id: string; appointmentId: string | null; patientId: string | null; status: string; sections: Array<{ sectionType: string; status: string }> }) {
  const has = (t: string, st: string) => packet.sections.some(s => s.sectionType === t && s.status === st);
  const gaps: Array<{ signalType: string; reason: string; recType: string; title: string }> = [];

  if (has('insurance', 'pending') || has('insurance', 'needs_review')) gaps.push({ signalType: 'intake_missing', reason: 'Insurance section incomplete', recType: 'request_intake_completion', title: 'Request patient to complete intake' });
  if (has('insurance_card', 'pending')) gaps.push({ signalType: 'insurance_card_missing', reason: 'Insurance card not provided', recType: 'review_insurance_card', title: 'Review submitted insurance card' });
  if (has('communication_consent', 'pending')) gaps.push({ signalType: 'consent_missing', reason: 'Communication consent not captured', recType: 'follow_up_missing_consent', title: 'Follow up on missing consent' });
  if (has('estimate_acknowledgement', 'pending')) gaps.push({ signalType: 'estimate_ack_missing', reason: 'Estimate acknowledgement missing', recType: 'request_estimate_ack', title: 'Ask patient to acknowledge estimate' });
  if (has('payment_policy', 'pending')) gaps.push({ signalType: 'payment_policy_not_acknowledged', reason: 'Payment policy not acknowledged', recType: 'request_payment_policy_ack', title: 'Resolve pre-visit intake gap' });
  if (packet.status === 'needs_review') gaps.push({ signalType: 'intake_needs_review', reason: 'Submitted intake needs staff review', recType: 'resolve_previsit_gap', title: 'Resolve pre-visit intake gap' });

  // High patient responsibility → pre-visit risk.
  if (packet.appointmentId || packet.patientId) {
    const est = await db.patientResponsibilityEstimate.findFirst({ where: { tenantId, ...(packet.appointmentId ? { appointmentId: packet.appointmentId } : { patientId: packet.patientId! }) }, orderBy: { createdAt: 'desc' }, select: { estimatedPatientResponsibility: true } });
    if (est && Number(est.estimatedPatientResponsibility) >= 200) gaps.push({ signalType: 'previsit_risk', reason: 'High estimated patient responsibility before visit', recType: 'review_high_responsibility', title: 'Review high responsibility estimate before visit' });
  }

  if (gaps.length === 0) return;
  await emitBusinessEvent(tenantId, { eventType: 'intake.gap_detected', entityType: 'intakePacket', entityId: packet.id, sourceModule: 'intake', payload: { gaps: gaps.map(g => g.signalType) } }).catch(() => {});

  for (const g of gaps) {
    const signal = await upsertSignal(tenantId, { signalType: g.signalType, entityType: 'intakePacket', entityId: packet.id, severity: g.signalType === 'previsit_risk' || g.signalType === 'intake_needs_review' ? 'high' : 'medium', score: 50, reason: g.reason }).catch(() => null);
    if (signal) await createRecommendation(tenantId, { signalId: signal.id, title: g.title, recommendationType: g.recType, reason: g.reason, expectedImpact: 'Reduce no-show / denial / front-desk load', confidence: 55, allowedActionType: 'resolve_intake_gap', sourceData: { packetId: packet.id } }).catch(() => null);
  }

  // A staff task + revenue alert for the highest-priority gap (deduped per packet).
  const branchId = packet.appointmentId ? (await db.appointment.findFirst({ where: { id: packet.appointmentId, tenantId }, select: { branchId: true } }))?.branchId : (packet.patientId ? (await db.patient.findFirst({ where: { id: packet.patientId, tenantId }, select: { branchId: true } }))?.branchId : null);
  if (branchId) {
    const taskMarker = `[intake:${packet.id}]`;
    const dupTask = await db.staffTask.findFirst({ where: { tenantId, status: 'OPEN', metadata: { path: ['intakePacketId'], equals: packet.id } } });
    if (!dupTask) await db.staffTask.create({ data: { tenantId, branchId, title: 'Resolve pre-visit intake gaps', priority: 'high', status: 'OPEN', metadata: { source: 'intake', intakePacketId: packet.id, marker: taskMarker } } }).catch(() => {});
    if (packet.appointmentId) {
      const dupAlert = await runWithTenantContext(tenantId, tx => tx.revenueProtectionAlert.findFirst({ where: { tenantId, sourceType: 'intake_gap', appointmentId: packet.appointmentId }, select: { id: true } }));
      if (!dupAlert) await runWithTenantContext(tenantId, tx => tx.revenueProtectionAlert.create({ data: { tenantId, branchId, appointmentId: packet.appointmentId, patientId: packet.patientId ?? undefined, sourceType: 'intake_gap', severity: 'medium', title: 'Pre-visit intake incomplete', description: 'Intake has unresolved gaps before the visit.', estimatedValue: 0, status: 'open', recommendedAction: 'Resolve intake gaps before the appointment.', actionLink: `appointment/${packet.appointmentId}` } })).catch(() => {});
    }
  }
}

// --- Review ----------------------------------------------------------------
export type IntakeGapDisposition = 'waived_by_staff' | 'deferred_to_visit' | 'not_applicable';
export interface IntakeReviewOverride {
  reasonCode: 'clinical_judgment' | 'patient_unable' | 'not_applicable' | 'operational_exception';
  reason: string;
  gaps: Array<{ sectionType: string; disposition: IntakeGapDisposition; reason: string }>;
}

export class IntakeReviewError extends Error {
  constructor(readonly code: 'packet_incomplete' | 'override_forbidden' | 'override_invalid', readonly details: Record<string, unknown>) {
    super(code);
    this.name = 'IntakeReviewError';
  }
}

export async function reviewPacket(
  tenantId: string,
  packetId: string,
  action: 'approve' | 'needs_review' | 'reject',
  actorUserId: string,
  expectedUpdatedAt: Date,
  options: { override?: IntakeReviewOverride; canOverride?: boolean } = {},
) {
  const desiredStatus = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'needs_review';
  const result = await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${`intake:${packetId}`}))`;
    const packet = await tx.patientIntakePacket.findFirst({ where: { id: packetId, tenantId }, include: { sections: true } });
    if (!packet) throw new Error('packet_not_found');
    if (packet.status === desiredStatus) return { row: packet, changed: false };
    if (!REVIEWABLE_PACKET_STATUSES.includes(packet.status as typeof REVIEWABLE_PACKET_STATUSES[number])) throw new Error('packet_not_reviewable');
    if (packet.updatedAt.getTime() !== expectedUpdatedAt.getTime()) throw new Error('packet_conflict');
    if (action !== 'approve' && options.override) {
      throw new IntakeReviewError('override_invalid', { message: 'Overrides apply only when approving an incomplete packet.' });
    }

    const unresolved = unresolvedRequiredSections(packet.sections);
    let nextReadiness = readinessScore(packet.sections);
    let nextMetadata: Prisma.InputJsonValue | undefined;
    let overrideAudit: Prisma.InputJsonObject | null = null;
    if (action === 'approve' && unresolved.length > 0) {
      if (!options.override) {
        throw new IntakeReviewError('packet_incomplete', { readinessScore: nextReadiness, unresolvedRequiredSections: unresolved });
      }
      if (!options.canOverride) {
        throw new IntakeReviewError('override_forbidden', { requiredRoles: ['OWNER', 'ADMIN', 'MANAGER', 'PROVIDER'] });
      }
      const byType = new Map(options.override.gaps.map(gap => [gap.sectionType, gap]));
      const exactCoverage = byType.size === options.override.gaps.length
        && unresolved.every(sectionType => byType.has(sectionType))
        && options.override.gaps.every(gap => unresolved.includes(gap.sectionType));
      if (!exactCoverage) {
        throw new IntakeReviewError('override_invalid', { unresolvedRequiredSections: unresolved, message: 'Provide exactly one disposition for every unresolved required section.' });
      }
      await tx.$executeRaw`SELECT set_config('app.intake_review_override_packet_id', ${packetId}, true)`;
      const waivedAt = new Date();
      for (const sectionType of unresolved) {
        const gap = byType.get(sectionType)!;
        const changedGap = await tx.patientIntakeSection.updateMany({
          where: { packetId, sectionType, required: true, status: { not: 'waived' } },
          data: {
            status: 'waived', waivedAt, waivedByUserId: actorUserId,
            waiverReason: gap.reason, gapDisposition: gap.disposition,
          },
        });
        if (changedGap.count !== 1) throw new Error('packet_conflict');
      }
      const afterWaiver = await tx.patientIntakeSection.findMany({ where: { packetId } });
      nextReadiness = readinessScore(afterWaiver);
      if (unresolvedRequiredSections(afterWaiver).length > 0 || nextReadiness !== 100) throw new Error('packet_conflict');
      const priorMetadata = packet.metadata && typeof packet.metadata === 'object' && !Array.isArray(packet.metadata)
        ? packet.metadata as Prisma.JsonObject : {};
      nextMetadata = {
        ...priorMetadata,
        reviewOverride: {
          reasonCode: options.override.reasonCode,
          reason: options.override.reason,
          gaps: options.override.gaps,
          actorUserId,
          recordedAt: waivedAt.toISOString(),
        },
      } as Prisma.InputJsonObject;
      overrideAudit = {
        reasonCode: options.override.reasonCode,
        reasonHash: hashValue(options.override.reason),
        gaps: options.override.gaps.map(gap => ({
          sectionType: gap.sectionType,
          disposition: gap.disposition,
          reasonHash: hashValue(gap.reason),
        })),
      } as Prisma.InputJsonObject;
    } else if (action === 'approve' && nextReadiness !== 100) {
      // Defensive fail-closed condition for malformed/legacy packets.
      throw new IntakeReviewError('packet_incomplete', { readinessScore: nextReadiness, unresolvedRequiredSections: unresolved });
    }
    const changed = await tx.patientIntakePacket.updateMany({
      where: { id: packetId, tenantId, status: packet.status, updatedAt: expectedUpdatedAt },
      data: {
        status: desiredStatus, reviewedAt: new Date(), reviewedByUserId: actorUserId,
        readinessScore: nextReadiness,
        ...(overrideAudit ? { metadata: nextMetadata as Prisma.InputJsonValue } : {}),
      },
    });
    if (changed.count !== 1) throw new Error('packet_conflict');
    await writeAudit(tenantId, actorUserId, 'intake.packet.reviewed', packetId, {
      action, expectedUpdatedAt: expectedUpdatedAt.toISOString(), readinessScore: nextReadiness,
      ...(overrideAudit ? { override: overrideAudit } : {}),
    }, { tx, critical: true });
    return { row: await tx.patientIntakePacket.findUniqueOrThrow({ where: { id: packetId }, include: { sections: true } }), changed: true };
  });
  if (result.changed) await emitBusinessEvent(tenantId, { eventType: 'intake.packet.reviewed', entityType: 'intakePacket', entityId: packetId, sourceModule: 'intake', payload: { action } }).catch(() => {});
  return result.row;
}

export async function reopenPacket(tenantId: string, packetId: string, actorUserId: string) {
  const { token, hash } = newIntakeToken();
  const expires = new Date(Date.now() + TOKEN_TTL_DAYS * 86400000);
  const result = await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${`intake:${packetId}`}))`;
    const prior = await tx.patientIntakePacket.findFirst({ where: { id: packetId, tenantId }, include: { sections: { orderBy: { createdAt: 'asc' } } } });
    if (!prior) throw new Error('packet_not_found');
    if (!['submitted', 'needs_review', 'approved', 'rejected'].includes(prior.status)) throw new Error('packet_not_reopenable');
    const target = activeTargetWhere(prior);
    if (!target) throw new Error('intake_target_required');
    const targetLock = prior.appointmentId ? `appointment:${prior.appointmentId}`
      : prior.appointmentRequestId ? `request:${prior.appointmentRequestId}` : `patient:${prior.patientId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${targetLock}))`;

    if (['submitted', 'needs_review'].includes(prior.status)) {
      await tx.patientIntakePacket.update({ where: { id: prior.id }, data: { status: 'rejected', reviewedAt: new Date(), reviewedByUserId: actorUserId } });
    }
    const existing = await tx.patientIntakePacket.findFirst({ where: { tenantId, status: { in: ACTIVE_STATUSES }, ...target }, include: { sections: true } });
    if (existing) {
      const metadata = existing.metadata as Record<string, unknown> | null;
      if (metadata?.reopenOperationPacketId === prior.id) return { packet: existing, created: false };
      throw new Error('active_packet_conflict');
    }
    const latest = await tx.patientIntakePacket.findFirst({ where: { tenantId, ...target }, orderBy: { revision: 'desc' }, select: { revision: true } });
    const packet = await tx.patientIntakePacket.create({
      data: {
        tenantId, patientId: prior.patientId, leadId: prior.leadId, appointmentId: prior.appointmentId,
        appointmentRequestId: prior.appointmentRequestId, source: 'staff_reopen', status: 'sent',
        revision: (latest?.revision ?? prior.revision) + 1, reopenedFromPacketId: prior.id,
        createdByUserId: actorUserId, publicTokenHash: hash, tokenExpiresAt: expires,
        metadata: { reopenOperationPacketId: prior.id },
        sections: { create: prior.sections.map(section => ({
          tenantId, sectionType: section.sectionType, status: 'pending', required: section.required,
        })) },
      }, include: { sections: true },
    });
    await writeAudit(tenantId, actorUserId, 'intake.packet.reopened', packet.id, { priorPacketId: prior.id, revision: packet.revision }, { tx, critical: true });
    return { packet, created: true };
  });
  if (result.created) await emitBusinessEvent(tenantId, { eventType: 'intake.packet.sent', entityType: 'intakePacket', entityId: result.packet.id, sourceModule: 'intake', payload: { revision: result.packet.revision } }).catch(() => {});
  return { ...result, token: result.created ? token : null };
}

// --- Mobile-ready staff view -----------------------------------------------
export function packetView(packet: { id: string; status: string; source: string; appointmentId: string | null; appointmentRequestId: string | null; patientId: string | null; leadId: string | null; readinessScore: number; revision: number; reopenedFromPacketId: string | null; metadata?: unknown; submittedAt: Date | null; reviewedAt: Date | null; tokenExpiresAt: Date | null; createdAt: Date; updatedAt: Date; sections?: Array<{ sectionType: string; status: string; data?: unknown; required?: boolean; waiverReason?: string | null; gapDisposition?: string | null }> }) {
  const allowed: string[] = [];
  if (['submitted', 'needs_review'].includes(packet.status)) allowed.push('approve', 'reject');
  if (packet.status === 'submitted') allowed.push('mark_needs_review');
  if (MUTABLE_PACKET_STATUSES.includes(packet.status as typeof MUTABLE_PACKET_STATUSES[number])) allowed.push('resend');
  if (['submitted', 'needs_review', 'approved', 'rejected'].includes(packet.status)) allowed.push('reopen');
  const gaps = unresolvedRequiredSections(packet.sections ?? []);
  const metadata = packet.metadata && typeof packet.metadata === 'object' && !Array.isArray(packet.metadata)
    ? packet.metadata as Record<string, unknown> : {};
  return {
    intakePacketId: packet.id,
    appointmentId: packet.appointmentId,
    appointmentRequestId: packet.appointmentRequestId,
    patientId: packet.patientId,
    leadId: packet.leadId,
    status: packet.status,
    source: packet.source,
    readinessScore: packet.readinessScore,
    revision: packet.revision,
    reopenedFromPacketId: packet.reopenedFromPacketId,
    updatedAt: packet.updatedAt.toISOString(),
    submittedAt: packet.submittedAt?.toISOString() ?? null,
    reviewedAt: packet.reviewedAt?.toISOString() ?? null,
    tokenExpiresAt: packet.tokenExpiresAt?.toISOString() ?? null,
    createdAt: packet.createdAt.toISOString(),
    unresolvedRequiredSections: gaps,
    approvalRequiresOverride: ['submitted', 'needs_review'].includes(packet.status) && (packet.readinessScore !== 100 || gaps.length > 0),
    secureLinkReissueRequired: metadata.secureLinkReissueRequired === true,
    publicStatusLinkLost: metadata.publicStatusLinkLost === true,
    sections: packet.sections?.map(s => ({
      sectionType: s.sectionType, status: s.status, required: s.required !== false,
      gapDisposition: s.gapDisposition ?? null,
    })) ?? [],
    allowedActions: allowed,
    deepLinkTarget: packet.appointmentId ? `appointment/${packet.appointmentId}` : packet.patientId ? `patient/${packet.patientId}` : `intake/${packet.id}`,
    setupRequired: !OBJECT_STORAGE_ENABLED, // document upload requires object storage
  };
}
