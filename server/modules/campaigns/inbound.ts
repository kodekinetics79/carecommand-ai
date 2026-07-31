import { createHash } from 'node:crypto';
import type { Prisma } from '../../generated/prisma/client';
import {
  campaignDestinationFenceKey,
  campaignDestinationHash,
  campaignProviderIngressLookupKey,
  setCampaignLockTimeout,
  toE164,
} from '../../lib/campaigns';
import { runWithWebhookTenantContext } from '../../lib/tenantContext';

const STOP_KEYWORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT']);

export interface CampaignInboundPayload {
  provider: string;
  providerAccountId: string;
  eventId: string;
  to: string;
  from: string;
  body: string;
  providerOptOutType?: string;
  occurredAt?: Date;
}

export interface CampaignInboundResult {
  duplicate: boolean;
  eventId: string;
  outcome: string;
  identityMatchCount: number;
  suppressedDeliveries: number;
}

export function normalizeInboundKeyword(body: string): string | null {
  const normalized = body.normalize('NFKC').trim().toUpperCase();
  return STOP_KEYWORDS.has(normalized) ? normalized : null;
}

export function hashInboundPayload(rawBody: Buffer): string {
  return createHash('sha256').update(rawBody).digest('hex');
}

export async function processCampaignInboundEvent(input: {
  tenantId: string;
  ingressMappingId: string;
  payload: CampaignInboundPayload;
  payloadHash: string;
  requestId: string;
  ipAddress?: string;
  userAgent?: string;
}): Promise<CampaignInboundResult> {
  const provider = input.payload.provider.trim().toLowerCase();
  const providerAccountId = input.payload.providerAccountId.trim();
  const inboundDestination = toE164(input.payload.to);
  const sender = toE164(input.payload.from);
  const senderHash = campaignDestinationHash(sender, 'sms');
  const destinationHash = campaignDestinationHash(inboundDestination, 'sms');
  const providerOptOutType = input.payload.providerOptOutType?.trim().toUpperCase();
  const keyword = providerOptOutType === 'STOP' ? 'STOP' : normalizeInboundKeyword(input.payload.body);
  const providerStartRequiresReview = providerOptOutType === 'START';
  const fenceKey = campaignDestinationFenceKey(input.tenantId, 'sms', senderHash);

  return runWithWebhookTenantContext(input.tenantId, async tx => {
    await setCampaignLockTimeout(tx);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`crm-inbound-event:${provider}:${providerAccountId}:${input.payload.eventId}`}, 0))`;
    const duplicate = await tx.campaignInboundEvent.findUnique({
      where: { provider_providerAccountId_providerEventId: { provider, providerAccountId, providerEventId: input.payload.eventId } },
    });
    if (duplicate) return {
      duplicate: true,
      eventId: duplicate.id,
      outcome: duplicate.outcome,
      identityMatchCount: duplicate.identityMatchCount,
      suppressedDeliveries: 0,
    };

    const mapping = await tx.campaignProviderIngressMapping.findFirst({
      where: { id: input.ingressMappingId, tenantId: input.tenantId, active: true },
    });
    if (!mapping
      || mapping.provider !== provider
      || mapping.providerAccountId !== providerAccountId
      || mapping.inboundDestinationCanonical !== inboundDestination
      || mapping.lookupKey !== campaignProviderIngressLookupKey(provider, providerAccountId, inboundDestination)) {
      throw new Error('campaign_inbound_mapping_mismatch');
    }

    // STOP and send intent serialize on the sender/destination fence.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${fenceKey}, 0))`;

    const [patientCountRow, leadCountRow] = await Promise.all([
      tx.$queryRaw<Array<{ count: bigint }>>`
        SELECT count(*)::bigint AS count FROM "Patient"
        WHERE "tenantId"=${input.tenantId}::uuid AND "deletedAt" IS NULL AND "phone" IS NOT NULL
          AND (CASE WHEN "phone" LIKE '+%' THEN '+' || regexp_replace("phone", '[^0-9]', '', 'g')
                    WHEN length(regexp_replace("phone", '[^0-9]', '', 'g'))=10 THEN '+1' || regexp_replace("phone", '[^0-9]', '', 'g')
                    ELSE '+' || regexp_replace("phone", '[^0-9]', '', 'g') END)=${sender}`,
      tx.$queryRaw<Array<{ count: bigint }>>`
        SELECT count(*)::bigint AS count FROM "Lead"
        WHERE "tenantId"=${input.tenantId}::uuid AND "deletedAt" IS NULL AND "phone" IS NOT NULL
          AND (CASE WHEN "phone" LIKE '+%' THEN '+' || regexp_replace("phone", '[^0-9]', '', 'g')
                    WHEN length(regexp_replace("phone", '[^0-9]', '', 'g'))=10 THEN '+1' || regexp_replace("phone", '[^0-9]', '', 'g')
                    ELSE '+' || regexp_replace("phone", '[^0-9]', '', 'g') END)=${sender}`,
    ]);
    const exactMatchCount = Number((patientCountRow[0]?.count ?? 0n) + (leadCountRow[0]?.count ?? 0n));
    const evidenceMatchCount = Math.min(exactMatchCount, 1000);
    const committedSubmissionBoundaries = keyword ? await tx.campaignProviderIntent.count({ where: {
      tenantId: input.tenantId,
      channel: { in: ['sms', 'whatsapp'] },
      destinationHash: senderHash,
      OR: [
        { state: { in: ['CLAIMED', 'PENDING_PROVIDER'] } },
        { state: 'SUBMITTED', completedAt: null },
      ],
    } }) : 0;
    const outcome = keyword
      ? (committedSubmissionBoundaries > 0 ? 'suppressed_future_only'
        : exactMatchCount > 1000 ? 'suppressed_identity_count_capped' : 'suppressed')
      : providerStartRequiresReview ? 'provider_start_requires_review' : 'ignored_non_keyword';

    const inboundEvent = await tx.campaignInboundEvent.create({ data: {
      tenantId: input.tenantId,
      ingressMappingId: mapping.id,
      provider,
      providerAccountId,
      providerEventId: input.payload.eventId,
      destinationHash,
      senderHash,
      payloadHash: input.payloadHash,
      normalizedKeyword: keyword ?? (providerStartRequiresReview ? 'START' : null),
      identityMatchCount: evidenceMatchCount,
      outcome,
      occurredAt: input.payload.occurredAt,
    } });

    let suppressedDeliveries = 0;
    if (keyword) {
      for (const channel of ['sms', 'whatsapp'] as const) {
        await tx.campaignDestinationSuppression.upsert({
          where: { tenantId_channel_destinationHash: { tenantId: input.tenantId, channel, destinationHash: senderHash } },
          create: { tenantId: input.tenantId, channel, destinationHash: senderHash, reason: 'inbound_stop', sourceInboundEventId: inboundEvent.id },
          update: { active: true, reason: 'inbound_stop' },
        });
      }

      // Apply the opt-out to every matching identity with set-based statements;
      // no arbitrary patient/lead is selected when a destination is shared.
      for (const channel of ['sms', 'whatsapp'] as const) {
        await suppressPatientIdentities(tx, input.tenantId, sender, channel);
        await suppressLeadIdentities(tx, input.tenantId, sender, channel);
      }

      // Never relabel a delivery as suppressed after its durable provider
      // boundary committed: acceptance may already have occurred. STOP still
      // suppresses every future intent, while the callback/reconciliation path
      // remains authoritative for the in-flight delivery.
      suppressedDeliveries = await tx.$executeRaw`
        UPDATE "CampaignDelivery" delivery
        SET status='suppressed', "failureReason"='inbound_stop_before_submission', "updatedAt"=statement_timestamp()
        WHERE delivery."tenantId"=${input.tenantId}::uuid
          AND delivery.channel IN ('sms','whatsapp')
          AND delivery."destinationHash"=${senderHash}
          AND delivery.status IN ('pending','setup_required')
          AND NOT EXISTS (
            SELECT 1 FROM "CampaignProviderIntent" intent
            WHERE intent."tenantId"=delivery."tenantId"
              AND intent."campaignDeliveryId"=delivery.id
              AND (intent.state IN ('CLAIMED','PENDING_PROVIDER')
                   OR (intent.state='SUBMITTED' AND intent."completedAt" IS NULL))
          )`;
    }

    const evidenceAction = keyword ? 'crm.inbound.opt_out_recorded'
      : providerStartRequiresReview ? 'crm.inbound.opt_in_review_required' : 'crm.inbound.received';
    await tx.auditEvent.create({ data: {
      tenantId: input.tenantId,
      action: evidenceAction,
      resource: 'campaignInboundEvent',
      resourceId: inboundEvent.id,
      requestId: input.requestId,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      metadata: { provider, keyword: keyword ?? null, providerOptOutType: providerOptOutType ?? null, identityMatchCount: evidenceMatchCount, countCapped: exactMatchCount > 1000, committedSubmissionBoundaries },
    } });
    await tx.businessEvent.create({ data: {
      tenantId: input.tenantId,
      eventType: evidenceAction,
      entityType: 'campaignInboundEvent',
      entityId: inboundEvent.id,
      sourceModule: 'crm',
      payload: { provider, identityMatchCount: evidenceMatchCount, suppressedDeliveries, committedSubmissionBoundaries },
    } });
    return { duplicate: false, eventId: inboundEvent.id, outcome, identityMatchCount: evidenceMatchCount, suppressedDeliveries };
  }, `webhook:campaign-inbound:${input.ingressMappingId}`);
}

async function suppressPatientIdentities(tx: Prisma.TransactionClient, tenantId: string, canonicalPhone: string, channel: 'sms' | 'whatsapp') {
  await tx.$executeRaw`
    UPDATE "CommunicationConsent" consent SET "status"='opted_out', "source"='provider_inbound_stop',
      "revokedAt"=statement_timestamp(), "updatedAt"=statement_timestamp()
    FROM "Patient" p WHERE consent."tenantId"=${tenantId}::uuid AND consent."patientId"=p.id
      AND consent.channel=${channel} AND p."tenantId"=${tenantId}::uuid AND p."deletedAt" IS NULL AND p."phone" IS NOT NULL
      AND (CASE WHEN p."phone" LIKE '+%' THEN '+' || regexp_replace(p."phone", '[^0-9]', '', 'g')
                WHEN length(regexp_replace(p."phone", '[^0-9]', '', 'g'))=10 THEN '+1' || regexp_replace(p."phone", '[^0-9]', '', 'g')
                ELSE '+' || regexp_replace(p."phone", '[^0-9]', '', 'g') END)=${canonicalPhone}`;
  await tx.$executeRaw`
    INSERT INTO "CommunicationConsent" ("id","tenantId","patientId","leadId","channel","status","source","capturedAt","revokedAt","createdAt","updatedAt")
    SELECT gen_random_uuid(),p."tenantId",p.id,NULL,${channel},'opted_out','provider_inbound_stop',statement_timestamp(),statement_timestamp(),statement_timestamp(),statement_timestamp()
    FROM "Patient" p WHERE p."tenantId"=${tenantId}::uuid AND p."deletedAt" IS NULL AND p."phone" IS NOT NULL
      AND (CASE WHEN p."phone" LIKE '+%' THEN '+'||regexp_replace(p."phone",'[^0-9]','','g') WHEN length(regexp_replace(p."phone",'[^0-9]','','g'))=10 THEN '+1'||regexp_replace(p."phone",'[^0-9]','','g') ELSE '+'||regexp_replace(p."phone",'[^0-9]','','g') END)=${canonicalPhone}
      AND NOT EXISTS (SELECT 1 FROM "CommunicationConsent" c WHERE c."tenantId"=p."tenantId" AND c."patientId"=p.id AND c.channel=${channel})`;
  await tx.$executeRaw`
    UPDATE "CampaignSuppression" suppression SET reason='inbound_stop',active=true,"updatedAt"=statement_timestamp()
    FROM "Patient" p WHERE suppression."tenantId"=${tenantId}::uuid AND suppression."patientId"=p.id
      AND suppression.channel=${channel} AND p."tenantId"=${tenantId}::uuid AND p."deletedAt" IS NULL AND p."phone" IS NOT NULL
      AND (CASE WHEN p."phone" LIKE '+%' THEN '+' || regexp_replace(p."phone", '[^0-9]', '', 'g')
                WHEN length(regexp_replace(p."phone", '[^0-9]', '', 'g'))=10 THEN '+1' || regexp_replace(p."phone", '[^0-9]', '', 'g')
                ELSE '+' || regexp_replace(p."phone", '[^0-9]', '', 'g') END)=${canonicalPhone}`;
  await tx.$executeRaw`
    INSERT INTO "CampaignSuppression" ("id","tenantId","patientId","leadId","channel","reason","active","createdAt","updatedAt")
    SELECT gen_random_uuid(),p."tenantId",p.id,NULL,${channel},'inbound_stop',true,statement_timestamp(),statement_timestamp()
    FROM "Patient" p WHERE p."tenantId"=${tenantId}::uuid AND p."deletedAt" IS NULL AND p."phone" IS NOT NULL
      AND (CASE WHEN p."phone" LIKE '+%' THEN '+'||regexp_replace(p."phone",'[^0-9]','','g') WHEN length(regexp_replace(p."phone",'[^0-9]','','g'))=10 THEN '+1'||regexp_replace(p."phone",'[^0-9]','','g') ELSE '+'||regexp_replace(p."phone",'[^0-9]','','g') END)=${canonicalPhone}
      AND NOT EXISTS (SELECT 1 FROM "CampaignSuppression" s WHERE s."tenantId"=p."tenantId" AND s."patientId"=p.id AND s.channel=${channel} AND s.active)`;
}

async function suppressLeadIdentities(tx: Prisma.TransactionClient, tenantId: string, canonicalPhone: string, channel: 'sms' | 'whatsapp') {
  await tx.$executeRaw`
    UPDATE "CommunicationConsent" consent SET "status"='opted_out',"source"='provider_inbound_stop',
      "revokedAt"=statement_timestamp(),"updatedAt"=statement_timestamp()
    FROM "Lead" l WHERE consent."tenantId"=${tenantId}::uuid AND consent."leadId"=l.id
      AND consent.channel=${channel} AND l."tenantId"=${tenantId}::uuid AND l."deletedAt" IS NULL AND l."phone" IS NOT NULL
      AND (CASE WHEN l."phone" LIKE '+%' THEN '+' || regexp_replace(l."phone", '[^0-9]', '', 'g')
                WHEN length(regexp_replace(l."phone", '[^0-9]', '', 'g'))=10 THEN '+1' || regexp_replace(l."phone", '[^0-9]', '', 'g')
                ELSE '+' || regexp_replace(l."phone", '[^0-9]', '', 'g') END)=${canonicalPhone}`;
  await tx.$executeRaw`
    INSERT INTO "CommunicationConsent" ("id","tenantId","patientId","leadId","channel","status","source","capturedAt","revokedAt","createdAt","updatedAt")
    SELECT gen_random_uuid(),l."tenantId",NULL,l.id,${channel},'opted_out','provider_inbound_stop',statement_timestamp(),statement_timestamp(),statement_timestamp(),statement_timestamp()
    FROM "Lead" l WHERE l."tenantId"=${tenantId}::uuid AND l."deletedAt" IS NULL AND l."phone" IS NOT NULL
      AND (CASE WHEN l."phone" LIKE '+%' THEN '+'||regexp_replace(l."phone",'[^0-9]','','g') WHEN length(regexp_replace(l."phone",'[^0-9]','','g'))=10 THEN '+1'||regexp_replace(l."phone",'[^0-9]','','g') ELSE '+'||regexp_replace(l."phone",'[^0-9]','','g') END)=${canonicalPhone}
      AND NOT EXISTS (SELECT 1 FROM "CommunicationConsent" c WHERE c."tenantId"=l."tenantId" AND c."leadId"=l.id AND c.channel=${channel})`;
  await tx.$executeRaw`
    UPDATE "CampaignSuppression" suppression SET reason='inbound_stop',active=true,"updatedAt"=statement_timestamp()
    FROM "Lead" l WHERE suppression."tenantId"=${tenantId}::uuid AND suppression."leadId"=l.id
      AND suppression.channel=${channel} AND l."tenantId"=${tenantId}::uuid AND l."deletedAt" IS NULL AND l."phone" IS NOT NULL
      AND (CASE WHEN l."phone" LIKE '+%' THEN '+' || regexp_replace(l."phone", '[^0-9]', '', 'g')
                WHEN length(regexp_replace(l."phone", '[^0-9]', '', 'g'))=10 THEN '+1' || regexp_replace(l."phone", '[^0-9]', '', 'g')
                ELSE '+' || regexp_replace(l."phone", '[^0-9]', '', 'g') END)=${canonicalPhone}`;
  await tx.$executeRaw`
    INSERT INTO "CampaignSuppression" ("id","tenantId","patientId","leadId","channel","reason","active","createdAt","updatedAt")
    SELECT gen_random_uuid(),l."tenantId",NULL,l.id,${channel},'inbound_stop',true,statement_timestamp(),statement_timestamp()
    FROM "Lead" l WHERE l."tenantId"=${tenantId}::uuid AND l."deletedAt" IS NULL AND l."phone" IS NOT NULL
      AND (CASE WHEN l."phone" LIKE '+%' THEN '+'||regexp_replace(l."phone",'[^0-9]','','g') WHEN length(regexp_replace(l."phone",'[^0-9]','','g'))=10 THEN '+1'||regexp_replace(l."phone",'[^0-9]','','g') ELSE '+'||regexp_replace(l."phone",'[^0-9]','','g') END)=${canonicalPhone}
      AND NOT EXISTS (SELECT 1 FROM "CampaignSuppression" s WHERE s."tenantId"=l."tenantId" AND s."leadId"=l.id AND s.channel=${channel} AND s.active)`;
}
