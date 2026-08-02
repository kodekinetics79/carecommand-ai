import type { Prisma, ReceptionistOptOut, ReceptionistOptOutChannel } from '../../generated/prisma/client';

type DncChannel = 'voice' | 'sms' | 'email' | 'whatsapp';

type OutboundPurpose = 'CARE_COORDINATION' | 'APPOINTMENT_REMINDER' | 'PATIENT_REACTIVATION';

const CHANNELS: Record<DncChannel, ReceptionistOptOutChannel[]> = {
  voice: ['ALL', 'VOICE'],
  sms: ['ALL', 'SMS'],
  whatsapp: ['ALL', 'SMS'],
  email: ['ALL', 'EMAIL'],
};

export function canonicalDncDestination(value: string): string {
  const trimmed = value.trim();
  if (trimmed.includes('@')) return trimmed.toLowerCase();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  if (trimmed.startsWith('+')) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return `+${digits}`;
}

export function dncFenceKey(tenantId: string, destination: string): string {
  return `receptionist-suppression:destination:${tenantId}:${canonicalDncDestination(destination)}`;
}

export function identityFenceKey(tenantId: string, identityType: 'patient' | 'lead', identityId: string): string {
  return `receptionist-suppression:${identityType}:${tenantId}:${identityId}`;
}

/**
 * Serializes suppression mutations with the short outbound authorization
 * transaction for the same tenant and destination. The authorization commit
 * is the linearization point; no database transaction is held open across the
 * external telephony request.
 */
export async function lockDncDestinationFence(
  tx: Prisma.TransactionClient,
  tenantId: string,
  destinations: Array<string | null | undefined>,
) {
  const keys = [...new Set(destinations.filter((value): value is string => Boolean(value?.trim()))
    .map(value => dncFenceKey(tenantId, value)))]
    .sort();
  for (const key of keys) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }
}

type DncRequestSource = 'manual_api' | 'patient_portal' | 'retell_live_tool' | 'retell_webhook';

type RecordActiveDncInput = {
  tenantId: string;
  clinicId?: string | null;
  contactPhone?: string | null;
  contactEmail?: string | null;
  channel: ReceptionistOptOutChannel;
  reason: string;
  source: DncRequestSource;
  actorUserId?: string | null;
  requestId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  idempotency?: { scope: string; key: string };
};

type RecordActiveDncResult = {
  row: ReceptionistOptOut;
  activated: boolean;
  duplicate: boolean;
  replay: boolean;
};

/**
 * The single application path for manual, signed live-tool, and signed
 * terminal-callback DNC requests. The destination advisory lock serializes
 * distinct concurrent requests; every new request records audit/business
 * evidence even when it reuses an already-active global suppression row.
 * Exact signed redelivery is fenced by the caller-provided idempotency key.
 */
export async function recordActiveDncRequestTx(
  tx: Prisma.TransactionClient,
  input: RecordActiveDncInput,
): Promise<RecordActiveDncResult> {
  const phone = input.contactPhone ? canonicalDncDestination(input.contactPhone) : '';
  const email = input.contactEmail ? canonicalDncDestination(input.contactEmail) : '';
  if (!phone && !email) throw new Error('dnc_destination_required');
  await lockDncDestinationFence(tx, input.tenantId, [phone, email]);

  if (input.idempotency) {
    const prior = await tx.idempotencyKey.findUnique({
      where: { scope_key: input.idempotency },
      select: { resultId: true },
    });
    if (prior?.resultId) {
      const row = await tx.receptionistOptOut.findFirstOrThrow({ where: { id: prior.resultId, tenantId: input.tenantId } });
      return { row, activated: false, duplicate: true, replay: true };
    }
  }

  const activeRows = await tx.receptionistOptOut.findMany({
    where: {
      tenantId: input.tenantId,
      revokedAt: null,
      OR: [
        ...(phone ? [{
          contactPhone: { not: null },
          channel: {
            in: (input.channel === 'SMS' ? ['ALL', 'SMS'] : ['ALL', 'VOICE']) as ReceptionistOptOutChannel[],
          },
        }] : []),
        ...(email ? [{ contactEmail: { not: null }, channel: { in: ['ALL', 'EMAIL'] as ReceptionistOptOutChannel[] } }] : []),
      ],
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  let row = activeRows.find(candidate => (
    (phone && canonicalDncDestination(candidate.contactPhone ?? '') === phone)
    || (email && canonicalDncDestination(candidate.contactEmail ?? '') === email)
  ));
  const activated = !row;
  if (!row) {
    row = await tx.receptionistOptOut.create({ data: {
      tenantId: input.tenantId,
      clinicId: input.clinicId,
      contactPhone: phone || null,
      contactEmail: email || null,
      // A phone DNC captured by any voice path is global for the destination;
      // narrower historical VOICE rows are still reused to avoid two active
      // rows while retaining their immutable original evidence.
      channel: phone && ['ALL', 'VOICE'].includes(input.channel) ? 'ALL' : input.channel,
      reason: input.reason,
    } });
  }
  if (input.idempotency) {
    await tx.idempotencyKey.create({ data: {
      tenantId: input.tenantId,
      scope: input.idempotency.scope,
      key: input.idempotency.key,
      resultId: row.id,
    } });
  }

  const occurredAt = new Date();
  const activation = activated ? 'created' : 'reused';
  const activatedAction = input.source === 'manual_api' ? 'receptionistOptOut.created' : 'receptionist.optout.recorded';
  await tx.auditEvent.create({ data: {
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    action: activated ? activatedAction : 'receptionist.optout.requested',
    resource: 'receptionistOptOut',
    resourceId: row.id,
    requestId: input.requestId,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent,
    occurredAt,
    metadata: { channel: row.channel, source: input.source, activation },
  } });
  await tx.businessEvent.create({ data: {
    tenantId: input.tenantId,
    eventType: activated ? 'receptionist.dnc.activated' : 'receptionist.dnc.requested',
    entityType: 'receptionistOptOut',
    entityId: row.id,
    sourceModule: 'receptionist',
    occurredAt,
    payload: { channel: row.channel, source: input.source, activation },
  } });
  return { row, activated, duplicate: !activated, replay: false };
}

export async function lockSuppressionFences(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    destinations?: Array<string | null | undefined>;
    patientId?: string | null;
    leadId?: string | null;
  },
) {
  const keys = [
    ...(input.destinations ?? []).filter((value): value is string => Boolean(value?.trim())).map(value => dncFenceKey(input.tenantId, value)),
    ...(input.patientId ? [identityFenceKey(input.tenantId, 'patient', input.patientId)] : []),
    ...(input.leadId ? [identityFenceKey(input.tenantId, 'lead', input.leadId)] : []),
  ];
  for (const key of [...new Set(keys)].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }
}

export async function isDestinationOptedOutTx(
  tx: Prisma.TransactionClient,
  tenantId: string,
  destination: string,
  channel: DncChannel,
): Promise<boolean> {
  const canonical = canonicalDncDestination(destination);
  if (!canonical) return false;
  const isEmail = canonical.includes('@');
  const rows = await tx.receptionistOptOut.findMany({
    where: {
      tenantId,
      revokedAt: null,
      channel: { in: CHANNELS[channel] },
      ...(isEmail ? { contactEmail: { not: null } } : { contactPhone: { not: null } }),
    },
    select: { contactPhone: true, contactEmail: true },
  });
  return rows.some(row => canonicalDncDestination(isEmail ? row.contactEmail ?? '' : row.contactPhone ?? '') === canonical);
}

export async function isVoiceSuppressedTx(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; destination: string; patientId?: string | null; leadId?: string | null },
): Promise<boolean> {
  return isChannelSuppressedTx(tx, { ...input, channel: 'voice' });
}

export async function isChannelSuppressedTx(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    destination: string;
    channel: DncChannel;
    patientId?: string | null;
    leadId?: string | null;
    at?: Date;
  },
): Promise<boolean> {
  const identity = { tenantId: input.tenantId, patientId: input.patientId ?? null, leadId: input.leadId ?? null };
  const communicationOptOut = await tx.communicationConsent.count({ where: { ...identity, channel: input.channel, status: 'opted_out' } });
  const campaignSuppression = await tx.campaignSuppression.count({ where: { ...identity, channel: input.channel, active: true } });
  if (communicationOptOut > 0 || campaignSuppression > 0) return true;

  if (input.patientId) {
    const purpose = input.channel === 'voice' ? 'MARKETING'
      : input.channel === 'sms' ? 'SMS'
        : input.channel === 'email' ? 'EMAIL' : 'WHATSAPP';
    const latestLegacy = await tx.consentEvent.findFirst({
      where: { tenantId: input.tenantId, patientId: input.patientId, purpose, occurredAt: { lte: input.at ?? new Date() } },
      // A deny wins a timestamp tie. UUID ordering is only a final stable
      // ordering key and never determines whether permission exists.
      orderBy: [{ occurredAt: 'desc' }, { granted: 'asc' }, { id: 'desc' }],
      select: { granted: true },
    });
    if (latestLegacy?.granted === false) return true;
  }
  return isDestinationOptedOutTx(tx, input.tenantId, input.destination, input.channel);
}

export async function compatibleVoiceConsentEventTx(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    patientId?: string | null;
    leadId?: string | null;
    purpose: OutboundPurpose;
    policyVersion: string;
    at?: Date;
  },
): Promise<{ id: string } | null> {
  const at = input.at ?? (await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`)[0]!.now;
  const latest = await tx.receptionistVoiceConsentEvent.findFirst({
    where: {
      tenantId: input.tenantId,
      patientId: input.patientId ?? null,
      leadId: input.leadId ?? null,
      purpose: input.purpose,
      policyVersion: input.policyVersion,
      occurredAt: { lte: at },
    },
    // A revocation wins a timestamp tie; UUID ordering must never decide
    // whether permission exists.
    orderBy: [{ occurredAt: 'desc' }, { granted: 'asc' }, { id: 'desc' }],
    select: { id: true, granted: true, expiresAt: true },
  });
  if (!latest?.granted || (latest.expiresAt && latest.expiresAt <= at)) return null;
  return { id: latest.id };
}

/**
 * Creates the authoritative provider-intent marker inside the caller's short
 * transaction. The database trigger independently repeats the exact ownership,
 * suppression, campaign-purpose/policy, and immutable-consent checks.
 */
export async function authorizeOutboundProviderIntentTx(
  tx: Prisma.TransactionClient,
  input: {
    id: string;
    correlationNonceHash: string;
    tenantId: string;
    callLogId: string;
    outboundCampaignId: string;
    targetId?: string | null;
    destination: string;
    purpose: OutboundPurpose;
    policyVersion: string;
    legalBasis: 'EXPLICIT_CONSENT' | 'TREATMENT_OPERATIONS';
    preSubmissionCancellable?: boolean;
  },
) {
  if (!/^[0-9a-f]{64}$/.test(input.correlationNonceHash)) {
    throw new Error('outbound_provider_intent_correlation_hash_invalid');
  }
  if (!input.targetId) throw new Error('outbound_provider_intent_target_missing');

  const [{ now: databaseNow }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
  const calls = await tx.$queryRaw<Array<{
    targetId: string | null; callerPhone: string | null;
  }>>`
    SELECT "targetId", "callerPhone"
    FROM "ReceptionistCallLog"
    WHERE "tenantId"=${input.tenantId}::uuid AND id=${input.callLogId}::uuid
      AND "outboundCampaignId"=${input.outboundCampaignId}::uuid
    FOR UPDATE
  `;
  const call = calls[0];
  if (!call || call.targetId !== input.targetId) throw new Error('outbound_provider_intent_call_boundary_mismatch');

  const targets = await tx.$queryRaw<Array<{
    patientId: string | null; leadId: string | null; phone: string;
  }>>`
    SELECT "patientId", "leadId", phone
    FROM "ReceptionistCallTarget"
    WHERE "tenantId"=${input.tenantId}::uuid AND "campaignId"=${input.outboundCampaignId}::uuid
      AND id=${input.targetId}::uuid
    FOR UPDATE
  `;
  const target = targets[0];
  if (!target) throw new Error('outbound_provider_intent_target_missing');
  if ((Number(Boolean(target.patientId)) + Number(Boolean(target.leadId))) !== 1) {
    throw new Error('outbound_provider_intent_identity_invalid');
  }
  const destinationCanonical = canonicalDncDestination(input.destination);
  if (!destinationCanonical
      || canonicalDncDestination(target.phone) !== destinationCanonical
      || canonicalDncDestination(call.callerPhone ?? '') !== destinationCanonical) {
    throw new Error('outbound_provider_intent_destination_mismatch');
  }

  // Suppression/consent writers acquire these advisory locks before their FK
  // checks. Match that order before taking the Patient/Lead row lock to avoid
  // an identity-row/advisory-lock inversion under concurrent revocation.
  await lockSuppressionFences(tx, {
    tenantId: input.tenantId,
    destinations: [destinationCanonical],
    patientId: target.patientId,
    leadId: target.leadId,
  });

  const identities = target.patientId
    ? await tx.$queryRaw<Array<{ phone: string | null; deletedAt: Date | null; updatedAt: Date }>>`
        SELECT phone, "deletedAt", "updatedAt" FROM "Patient"
        WHERE "tenantId"=${input.tenantId}::uuid AND id=${target.patientId}::uuid FOR UPDATE
      `
    : await tx.$queryRaw<Array<{ phone: string | null; deletedAt: Date | null; updatedAt: Date }>>`
        SELECT phone, "deletedAt", "updatedAt" FROM "Lead"
        WHERE "tenantId"=${input.tenantId}::uuid AND id=${target.leadId!}::uuid FOR UPDATE
      `;
  const identity = identities[0];
  if (!identity || identity.deletedAt) throw new Error('outbound_provider_intent_identity_inactive');
  if (canonicalDncDestination(identity.phone ?? '') !== destinationCanonical) {
    throw new Error('outbound_provider_intent_destination_mismatch');
  }
  if (await isChannelSuppressedTx(tx, {
    tenantId: input.tenantId,
    destination: input.destination,
    channel: 'voice',
    patientId: target.patientId,
    leadId: target.leadId,
    at: databaseNow,
  })) throw new Error('outbound_provider_intent_suppressed');

  const requiresConsent = input.legalBasis === 'EXPLICIT_CONSENT' || input.purpose === 'PATIENT_REACTIVATION';
  const consent = requiresConsent ? await compatibleVoiceConsentEventTx(tx, {
    tenantId: input.tenantId,
    patientId: target.patientId,
    leadId: target.leadId,
    purpose: input.purpose,
    policyVersion: input.policyVersion,
    at: databaseNow,
  }) : null;
  if (requiresConsent && !consent) throw new Error('outbound_provider_intent_consent_missing');

  return tx.receptionistOutboundProviderIntent.create({ data: {
    id: input.id,
    tenantId: input.tenantId,
    callLogId: input.callLogId,
    outboundCampaignId: input.outboundCampaignId,
    targetId: input.targetId ?? undefined,
    patientId: target.patientId,
    leadId: target.leadId,
    voiceConsentEventId: consent?.id,
    destinationCanonical,
    identityUpdatedAt: identity.updatedAt,
    correlationNonceHash: input.correlationNonceHash,
    preSubmissionCancellable: input.preSubmissionCancellable ?? true,
    purpose: input.purpose,
    policyVersion: input.policyVersion,
    // Keep security-evidence timestamps on one authoritative database clock.
    // Tests may freeze the application clock, while the database trigger uses
    // clock_timestamp() when it independently attests this authorization.
    createdAt: databaseNow,
  } });
}
