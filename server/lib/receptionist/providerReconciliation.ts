import type { RetellCallAttestation } from '../retell';
import {
  parseProviderIntentCorrelationMetadata,
  verifyProviderIntentCorrelation,
} from './providerIntentCorrelation';

export const PROVIDER_RECONCILIATION_TERMINAL_STATUSES = new Set([
  'ended',
  'error',
  'not_connected',
] as const);

export type StoredProviderIntentAttestationContext = {
  id: string;
  tenantId: string;
  callLogId: string;
  outboundCampaignId: string;
  targetId: string | null;
  purpose: string;
  policyVersion: string;
  correlationNonceHash: string;
  outboundCampaign: {
    agent: { providerAgentId: string | null; providerVersion: number | null } | null;
  };
};

export type ProviderAttestationFailure =
  | 'provider_metadata_invalid'
  | 'provider_correlation_mismatch'
  | 'provider_deployment_unattested'
  | 'provider_deployment_mismatch'
  | 'provider_call_not_terminal';

/**
 * Validate provider facts against the immutable local intent. The caller must
 * obtain the attestation from a trusted provider API or a signature-verified
 * webhook; client-supplied provider facts are never accepted here.
 */
export function validateProviderTerminalAttestation(
  attestation: RetellCallAttestation,
  intent: StoredProviderIntentAttestationContext,
): { ok: true } | { ok: false; reason: ProviderAttestationFailure } {
  const metadata = parseProviderIntentCorrelationMetadata(attestation.metadata);
  if (!metadata) return { ok: false, reason: 'provider_metadata_invalid' };
  if (!verifyProviderIntentCorrelation(metadata, {
    tenantId: intent.tenantId,
    intentId: intent.id,
    callLogId: intent.callLogId,
    outboundCampaignId: intent.outboundCampaignId,
    targetId: intent.targetId,
    purpose: intent.purpose,
    policyVersion: intent.policyVersion,
    nonceHash: intent.correlationNonceHash,
  })) return { ok: false, reason: 'provider_correlation_mismatch' };
  const agent = intent.outboundCampaign.agent;
  if (!agent?.providerAgentId || agent.providerVersion === null) {
    return { ok: false, reason: 'provider_deployment_unattested' };
  }
  if (attestation.agentId !== agent.providerAgentId || attestation.agentVersion !== agent.providerVersion) {
    return { ok: false, reason: 'provider_deployment_mismatch' };
  }
  if (!PROVIDER_RECONCILIATION_TERMINAL_STATUSES.has(attestation.callStatus as 'ended' | 'error' | 'not_connected')) {
    return { ok: false, reason: 'provider_call_not_terminal' };
  }
  return { ok: true };
}
