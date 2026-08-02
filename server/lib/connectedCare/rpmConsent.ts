import { createHash } from 'node:crypto';

export const RPM_CONSENT_TEMPLATE = Object.freeze({
  id: 'carecommand-rpm-monitoring-consent',
  version: '2026-08-01',
  purpose: 'Remote physiologic monitoring enrollment, device-data collection, clinical review, and care-team communication.',
  jurisdiction: 'US_FEDERAL_BASELINE_REQUIRES_LOCAL_REVIEW',
  disclosure: 'I agree that the clinic may collect readings from my connected monitoring device, review those readings, and contact me about the monitoring program. I understand this is not an emergency service, participation is voluntary, I may revoke consent, and coverage or cost is not guaranteed.',
  attestationTerms: 'The authenticated staff member attests that the exact disclosure was presented, the patient had an opportunity to ask questions, and the recorded method accurately describes how the decision was captured.',
});

export function rpmConsentDisclosureSha256(): string {
  return createHash('sha256').update(RPM_CONSENT_TEMPLATE.disclosure, 'utf8').digest('hex');
}

/**
 * Allocate consent evidence time only after the per-consent lock is held.
 * JavaScript Date and Prisma round timestamps to milliseconds, so advancing
 * one millisecond prevents UUID ordering from becoming a false chronology
 * when two decisions share the same wall-clock instant.
 */
export function nextConsentEvidenceCapturedAt(now: Date, previousOccurredAt?: Date | null): Date {
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) throw new RangeError('Consent evidence time must be a valid Date');
  const previousMs = previousOccurredAt?.getTime();
  if (previousMs === undefined) return new Date(nowMs);
  if (!Number.isFinite(previousMs)) throw new RangeError('Previous consent evidence time must be a valid Date');
  return new Date(Math.max(nowMs, previousMs + 1));
}

export function isVerifiedRpmConsentMetadata(metadata: Record<string, unknown> | null): boolean {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const capturedAt = typeof metadata?.evidenceCapturedAt === 'string' ? new Date(metadata.evidenceCapturedAt) : null;
  const methodValid = metadata?.granted === false
    ? metadata.method === null || ['verbal', 'written', 'portal', 'esign'].includes(String(metadata.method))
    : ['verbal', 'written', 'portal', 'esign'].includes(String(metadata?.method));
  return Boolean(metadata
    && metadata.consentType === 'rpm'
    && typeof metadata.evidenceVersion === 'string' && uuid.test(metadata.evidenceVersion)
    && typeof metadata.snapshotId === 'string' && uuid.test(metadata.snapshotId)
    && capturedAt && Number.isFinite(capturedAt.getTime()) && capturedAt.toISOString() === metadata.evidenceCapturedAt
    && typeof metadata.granted === 'boolean'
    && methodValid
    && metadata.source === 'authenticated_staff_attestation'
    && metadata.templateId === RPM_CONSENT_TEMPLATE.id
    && metadata.templateVersion === RPM_CONSENT_TEMPLATE.version
    && metadata.purpose === RPM_CONSENT_TEMPLATE.purpose
    && metadata.jurisdiction === RPM_CONSENT_TEMPLATE.jurisdiction
    && metadata.disclosureSnapshot === RPM_CONSENT_TEMPLATE.disclosure
    && metadata.disclosureSha256 === rpmConsentDisclosureSha256()
    && metadata.attestationTerms === RPM_CONSENT_TEMPLATE.attestationTerms
    && metadata.attestationAccepted === true
    && metadata.periodTimeZone === 'UTC'
    && typeof metadata.referencePeriod === 'string'
    && typeof metadata.periodStart === 'string'
    && typeof metadata.periodEndExclusive === 'string'
    && typeof metadata.evidenceAsOf === 'string');
}
