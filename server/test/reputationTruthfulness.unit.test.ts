import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mapReview } from '../../src/lib/apiAdapters';

describe('reputation and review truthfulness', () => {
  it('maps explicit response evidence without inventing a reviewer identity or publication', () => {
    const mapped = mapReview({
      id: 'review-1', patientId: null, branchId: null, rating: 2,
      text: 'Stored feedback', platform: 'google', createdAt: '2026-07-30T10:00:00.000Z',
      updatedAt: '2026-07-30T11:00:00.000Z', responded: false,
      responseStatus: 'draft_recorded', responseText: 'Local draft',
      responseEvidenceReference: null, responseRecordedAt: '2026-07-30T11:00:00.000Z',
      sentiment: 'negative', needsReconciliation: false,
    });

    expect(mapped).toMatchObject({
      patientName: 'Reviewer identity unavailable', responseStatus: 'draft_recorded',
      responseText: 'Local draft', responded: false,
    });
    expect(mapReview({
      id: 'review-2', branchId: 'branch-1', rating: 4, text: 'Imported', platform: 'yelp-import-v2',
      createdAt: '2026-07-30T10:00:00.000Z', updatedAt: '2026-07-30T10:00:00.000Z',
      responded: false, sentiment: 'positive',
    }).platform).toBe('yelp-import-v2');
  });

  it('keeps the UI free of former send, AI, date-range, trend, and fabricated referral claims', () => {
    const source = readFileSync(join(process.cwd(), 'src/pages/Reviews.tsx'), 'utf8');
    for (const prohibited of [
      'Response sent', 'Send AI Response', 'Draft AI Response', 'Launch Review Campaign',
      'Review Request Automation', 'Sent, delivered, and opened requests',
      '18 referrals', 'formatCurrency(6400)', 'This month', 'All platforms', 'trend={',
      'No live reputation cases returned',
    ]) expect(source, prohibited).not.toContain(prohibited);
    for (const required of [
      'Local response draft — not published', 'externalPublicationPerformed',
      'provider submission is not delivery; DELIVERED requires an authenticated callback',
      'Review requests are unavailable; an empty result is not inferred',
      "!reviewLoading && !reviewError && reviewRecords.length === 0",
      'Loaded records; no date filter', 'provenance not asserted',
      'I personally verified this exact response is already visible',
      'Reputation cases are unavailable; an empty result is not inferred',
      'Fail-closed legacy state', 'Mark truthfully unresponded',
    ]) expect(source, required).toContain(required);
  });

  it('requires evidence and reports that the application performed no external publication', () => {
    const source = readFileSync(join(process.cwd(), 'server/modules/operations/routes.ts'), 'utf8');
    const migration = readFileSync(join(process.cwd(), 'prisma/migrations/20260802024000_reputation_lifecycle_integrity/migration.sql'), 'utf8');
    expect(source).toContain("action: z.literal('record_external_response')");
    expect(source).toContain("kind: z.literal('provider_receipt')");
    expect(source).toContain("kind: z.literal('https_url')");
    expect(source).toContain("kind: z.literal('external_reference')");
    expect(source).toContain('attestation: z.literal(true)');
    expect(source).toContain('externalPublicationPerformed: false');
    expect(source).toContain('app_record_review_response');
    expect(source).toContain('app_queue_review_request_delivery');
    expect(source).toContain('app_dispose_review_request_dlq');
    expect(migration).toContain("'review.externalResponseAttested'");
    expect(migration).toContain('externalPublicationPerformed');
    expect(migration).toContain('providerVerificationPerformed');
    expect(migration).toContain("actor_role IN ('OWNER','ADMIN','MANAGER','FRONT_DESK')");
    expect(migration).toContain("'role-permissions:'||p_tenant_id::text||':'||actor_role");
    expect(migration).toContain("jsonb_typeof(permission_override)='array'");
    expect(migration).toContain("current_setting('app.current_actor_id',true)");
  });
});
