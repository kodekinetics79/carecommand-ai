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
  const roleDb = read('server/lib/reviewDeliveryDb.ts');
  const rolePosture = read('server/lib/reviewDeliveryRolePosture.ts');
  const disposable = read('server/scripts/withDisposableRlsDatabase.ts');
  const apiEntry = read('server/index.ts');
  const workerEntry = read('server/workers/index.ts');
  const operationsRoutes = read('server/modules/operations/routes.ts');

  it('makes reputation truth function-owned and binds every provider attempt to one ordinal', () => {
    expect(migration).toContain('app_transition_reputation_case');
    expect(migration).toContain('app_create_review_request');
    expect(migration).toContain('REVOKE INSERT,UPDATE,DELETE ON TABLE "ReputationCase"');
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
    expect(migration).toContain("status='SUBMITTED',\"sentAt\"=NULL");
    expect(migration).toContain("status='DELIVERED',\"sentAt\"=mutation_time");
  });

  it('advertises delivery governance by exact channel instead of claiming broad completion', () => {
    expect(operationsRoutes).toContain("requestDeliveryGovernedChannels: ['sms']");
    expect(operationsRoutes).toContain("requestDeliveryUnsupportedChannels: ['email', 'whatsapp', 'push', 'call', 'video']");
    expect(operationsRoutes).toContain('deliveryRequiresAuthenticatedProviderCallback: true');
    expect(operationsRoutes).not.toContain('requestDeliveryLifecycleComplete');
    expect(operationsRoutes).not.toContain('requestDeliveryMissingControls');
  });

  it('rejects spoofed or over-privileged worker/webhook principal topology', () => {
    expect(migration).toContain('rolcreatedb OR rolcreaterole OR rolreplication OR rolinherit');
    expect(migration).toContain('member IN (worker_oid,webhook_oid) OR roleid IN (worker_oid,webhook_oid)');
    expect(rolePosture).toContain('posture.currentPrincipal !== posture.sessionPrincipal');
    expect(rolePosture).toContain('posture.outboundMemberships !== 1');
    expect(rolePosture).toContain('posture.expectedOutboundMemberships !== 1');
    expect(rolePosture).toContain('posture.inboundMembers !== 0');
    expect(rolePosture).toContain('posture.createDb || posture.createRole || posture.replication');
    expect(rolePosture).toContain('posture.ownsCurrentDatabase || posture.ownsPublicRoutine');
    expect(migration).toContain('Review delivery group roles must own no database, schema, relation, or routine');
    expect(disposable).toContain('Cluster-global scratch principals are independently attempted');
    expect(migration).toContain('FROM PUBLIC,app_rls,app_webhook,app_worker');
  });

  it('disconnects lazy dedicated pools during API and worker shutdown', () => {
    expect(roleDb).toContain('let disconnecting: Promise<void> | null = null');
    expect(roleDb).toContain('if (disconnecting) return disconnecting');
    expect(apiEntry).toContain('await disconnectReviewDeliveryDatabases()');
    expect(workerEntry).toContain('await disconnectReviewDeliveryDatabases()');
  });

  it('returns authoritative replay state and enqueues only dispatchable states', () => {
    expect(migration).toContain("jsonb_build_object('id',existing.id,'state',existing.state,'created',false)");
    expect(migration).toContain("jsonb_build_object('id',intent_id,'state','QUEUED','created',true)");
    expect(operationsRoutes).toContain("['QUEUED', 'RETRY_PENDING'].includes(queued.state)");
    expect(operationsRoutes).toContain('reply.code(queued.replayed ? 200 : 202)');
    expect(operationsRoutes).toContain('accepted: !queued.replayed');
  });
});
