import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

describe('review-request delivery governance contract', () => {
  const migration = read('prisma/migrations/20260802030000_reputation_review_request_delivery_lifecycle/migration.sql');
  const delivery = read('server/lib/reviewRequestDelivery.ts');
  const provider = read('server/lib/commsProvider.ts');
  const crmRoutes = read('server/modules/campaigns/routes.ts');
  const campaigns = read('server/lib/campaigns.ts');

  it('makes reputation truth function-owned and binds every provider attempt to one ordinal', () => {
    expect(migration).toContain('app_transition_reputation_case');
    expect(migration).toContain('app_create_review_request');
    expect(migration).toContain('REVOKE UPDATE,DELETE ON TABLE "ReputationCase"');
    expect(migration).toContain('GRANT SELECT ON TABLE "ReviewRequest" TO app_rls');
    expect(migration).toContain('"attemptNumber"<>delivery."attemptCount"');
    expect(migration).toContain('CampaignProviderIntent_review_attempt_key');
    expect(migration).toContain('Review-request provider attempts require the worker primitive');
    expect(migration).toContain('"maxAttempts"=intent."attemptCount"+1');
    expect(migration).not.toContain('"attemptCount"=0');
  });

  it('keeps review-purpose evidence isolated from stricter shared channel consent', () => {
    expect(crmRoutes).toContain("if (communicationPurpose === 'MARKETING')");
    expect(crmRoutes).toContain("purposeEvidenceOnly: communicationPurpose === 'REPUTATION_REVIEW_REQUEST'");
    expect(campaigns).toContain("purpose: reviewRequestPurpose ? 'REPUTATION_REVIEW_REQUEST' : 'MARKETING'");
  });

  it('rechecks purpose consent and suppression under the STOP advisory fence at send time', () => {
    expect(migration).toContain("e.purpose='REPUTATION_REVIEW_REQUEST'");
    expect(migration).toContain('pg_advisory_xact_lock');
    expect(migration).toContain('CampaignDestinationSuppression');
    expect(migration).toContain('ReceptionistOptOut');
    expect(migration).toContain('app_reconcile_stale_review_request_claims(p_tenant_id uuid)');
    expect(migration).toContain("mutation_time-interval '5 minutes'");
  });

  it('uses keyed evidence digests and a durable authorization check immediately before provider I/O', () => {
    expect(delivery).toContain("createHmac('sha256', secret())");
    expect(delivery).toContain("review-request-destination");
    expect(delivery).toContain('reviewRequestCallbackPayloadDigest');
    expect(provider).toContain("a.state='CLAIMED' AND i.state='CLAIMED'");
    expect(provider).toContain('durable_authorization_invalid');
  });

  it('authenticates the exact Twilio callback URL and never equates submission with delivery', () => {
    expect(delivery).toContain('reviewIntentId=');
    expect(crmRoutes).toContain('verifyTwilioSignature(request.url');
    expect(crmRoutes).toContain('app_record_review_request_callback');
    expect(migration).toContain("p_status='delivered'");
    expect(migration).not.toMatch(/app_record_review_request_callback[\s\S]{0,5000}ratingReceived/);
    expect(migration).not.toContain('app_resolve_review_request_provider_message');
  });
});
