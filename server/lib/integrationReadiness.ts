import { createHmac } from 'node:crypto';

const FAILURE = new Set(['error', 'failed', 'disconnected', 'reconciliation_required']);
const SUCCESS = new Set(['success', 'verified']);
export const PROVIDER_VERIFICATION_TTL_MS = 15 * 60 * 1000;
const FINGERPRINT_KEY = /^(v[1-9][0-9]{0,5}):([A-Za-z0-9_-]{43})$/;

export type ProviderMode = 'mock' | 'sandbox' | 'live';

/** One provider-selection/credential contract shared by every status surface.
 * It deliberately reports configuration only; verified/operational still
 * require fresh, fingerprint-bound successful contact evidence. */
export function providerRuntimeConfiguration(provider: string, variables: NodeJS.ProcessEnv = process.env): {
  selected: boolean; credentialMaterial: Array<string | undefined>; requiredCredentialCount: number; mode: ProviderMode;
} {
  const paymentSelected = variables.PAYMENT_PROVIDER === provider;
  const insuranceSelected = variables.INSURANCE_PROVIDER === provider;
  const aiSelected = variables.AI_PROVIDER === provider;
  switch (provider) {
    case 'stedi': return { selected: insuranceSelected, credentialMaterial: [variables.STEDI_API_KEY], requiredCredentialCount: 1, mode: variables.STEDI_API_KEY ? (variables.STEDI_TEST_MODE === 'true' ? 'sandbox' : 'live') : 'mock' };
    case 'stripe': return { selected: paymentSelected, credentialMaterial: [variables.STRIPE_SECRET_KEY, variables.STRIPE_WEBHOOK_SECRET], requiredCredentialCount: 2, mode: variables.STRIPE_SECRET_KEY ? (variables.STRIPE_SECRET_KEY.startsWith('sk_live_') ? 'live' : 'sandbox') : 'mock' };
    case 'square': return { selected: paymentSelected, credentialMaterial: [variables.SQUARE_ACCESS_TOKEN], requiredCredentialCount: 1, mode: variables.SQUARE_ACCESS_TOKEN ? 'live' : 'mock' };
    case 'authorize_net': return { selected: paymentSelected, credentialMaterial: [variables.AUTHORIZE_NET_API_LOGIN_ID, variables.AUTHORIZE_NET_TRANSACTION_KEY], requiredCredentialCount: 2, mode: variables.AUTHORIZE_NET_API_LOGIN_ID ? 'live' : 'mock' };
    case 'twilio': return { selected: true, credentialMaterial: [variables.TWILIO_ACCOUNT_SID, variables.TWILIO_AUTH_TOKEN, variables.TWILIO_FROM_NUMBER], requiredCredentialCount: 3, mode: variables.TWILIO_AUTH_TOKEN ? 'live' : 'mock' };
    case 'sendgrid': return { selected: true, credentialMaterial: [variables.SMTP_HOST, variables.SMTP_USER, variables.SMTP_PASS], requiredCredentialCount: 3, mode: variables.SMTP_PASS ? 'live' : 'mock' };
    case 'whatsapp_business': return { selected: true, credentialMaterial: [variables.WHATSAPP_ACCESS_TOKEN], requiredCredentialCount: 1, mode: variables.WHATSAPP_ACCESS_TOKEN ? 'live' : 'mock' };
    case 'google_business_profile': return { selected: true, credentialMaterial: [variables.GOOGLE_CLIENT_ID, variables.GOOGLE_CLIENT_SECRET], requiredCredentialCount: 2, mode: variables.GOOGLE_CLIENT_SECRET ? 'live' : 'mock' };
    case 'meta': return { selected: true, credentialMaterial: [variables.META_APP_ID, variables.META_APP_SECRET], requiredCredentialCount: 2, mode: variables.META_APP_SECRET ? 'live' : 'mock' };
    case 'retell': return { selected: true, credentialMaterial: [variables.RETELL_API_KEY, variables.RETELL_FROM_NUMBER], requiredCredentialCount: 2, mode: variables.RETELL_API_KEY ? (variables.RETELL_API_KEY.startsWith('mock') ? 'sandbox' : 'live') : 'mock' };
    case 'ollama': return { selected: aiSelected, credentialMaterial: [variables.OLLAMA_API_KEY ?? variables.OLLAMA_BASE_URL], requiredCredentialCount: 1, mode: variables.OLLAMA_BASE_URL ? 'sandbox' : 'mock' };
    case 'openai': return { selected: aiSelected, credentialMaterial: [variables.OPENAI_API_KEY], requiredCredentialCount: 1, mode: variables.OPENAI_API_KEY ? 'live' : 'mock' };
    case 'claude': return { selected: aiSelected, credentialMaterial: [variables.CLAUDE_API_KEY], requiredCredentialCount: 1, mode: variables.CLAUDE_API_KEY ? 'live' : 'mock' };
    default: return { selected: false, credentialMaterial: [], requiredCredentialCount: 1, mode: 'mock' };
  }
}

export function parseIntegrationFingerprintKey(raw: string | undefined): { version: string; secret: Buffer } | null {
  if (!raw) return null;
  const match = FINGERPRINT_KEY.exec(raw);
  if (!match) throw new Error('INTEGRATION_FINGERPRINT_SECRET must use vN:<canonical-32-byte-base64url>');
  const secret = Buffer.from(match[2]!, 'base64url');
  if (secret.length !== 32 || secret.toString('base64url') !== match[2] || new Set(secret).size < 16) {
    throw new Error('INTEGRATION_FINGERPRINT_SECRET must be a canonical high-entropy 256-bit key');
  }
  return { version: match[1]!, secret };
}

type DurableProviderRow = { id?: string; status: string; updatedAt?: Date } | null | undefined;
type ProviderRun = { status: string; createdAt: Date; responseSummary?: unknown; configurationFingerprint?: string | null } | null | undefined;

function evidenceFlag(summary: unknown, key: string): boolean {
  return Boolean(summary && typeof summary === 'object' && !Array.isArray(summary)
    && (summary as Record<string, unknown>)[key] === true);
}

export function providerConfigurationFingerprint(secret: string | undefined, input: {
  tenantId: string; provider: string; mode: string; implementation: string;
  credentialMaterial: string[]; durableRow?: DurableProviderRow;
}): string | null {
  const key = parseIntegrationFingerprintKey(secret);
  if (!key || input.credentialMaterial.length === 0) return null;
  const mac = createHmac('sha256', key.secret);
  mac.update('carecommand.integration.configuration.v1\0');
  for (const value of [input.tenantId, input.provider, input.mode, input.implementation,
    input.durableRow?.id ?? '', input.durableRow?.status ?? '', input.durableRow?.updatedAt?.toISOString() ?? '',
    ...input.credentialMaterial]) mac.update(value).update('\0');
  return `${key.version}:${mac.digest('hex')}`;
}

export function evaluateProviderReadiness(input: {
  provider: string;
  tenantId: string;
  mode: string;
  implementation: string;
  selected: boolean;
  credentialMaterial?: Array<string | null | undefined>;
  requiredCredentialCount?: number;
  durableRow?: DurableProviderRow;
  latestRun?: ProviderRun;
  fingerprintSecret?: string;
  now?: Date;
}) {
  const credentials = (input.credentialMaterial ?? []).filter((value): value is string => Boolean(value));
  const credentialPresent = credentials.length > 0;
  const configurationFingerprint = providerConfigurationFingerprint(input.fingerprintSecret, {
    tenantId: input.tenantId, provider: input.provider, mode: input.mode, implementation: input.implementation,
    credentialMaterial: credentials, durableRow: input.durableRow,
  });
  const durableStatus = input.durableRow?.status?.toUpperCase() ?? null;
  const latestStatus = input.latestRun?.status?.toLowerCase() ?? null;
  const durableRowFailure = durableStatus === 'ERROR' || durableStatus === 'DISCONNECTED';
  const currentConfigurationRun = configurationFingerprint !== null
    && input.latestRun?.configurationFingerprint === configurationFingerprint;
  const durableFailure = durableRowFailure
    || Boolean(currentConfigurationRun && latestStatus && FAILURE.has(latestStatus));
  // Configuration is selection + complete credential material. Provider or
  // network failures degrade health, but cannot truthfully erase configuration.
  const configured = input.selected && credentials.length >= (input.requiredCredentialCount ?? 1);
  const providerContacted = Boolean(currentConfigurationRun && input.latestRun
    && evidenceFlag(input.latestRun.responseSummary, 'providerContacted'));
  const verifiedEvidence = providerContacted && evidenceFlag(input.latestRun?.responseSummary, 'verified')
    && Boolean(latestStatus && SUCCESS.has(latestStatus))
    && currentConfigurationRun;
  const ageMs = input.latestRun ? (input.now ?? new Date()).getTime() - input.latestRun.createdAt.getTime() : Number.POSITIVE_INFINITY;
  const verified = configured && verifiedEvidence && ageMs >= 0 && ageMs <= PROVIDER_VERIFICATION_TTL_MS;
  const operational = configured && verified && !durableFailure;

  return {
    credentialPresent,
    configured,
    providerContacted,
    verified,
    operational,
    health: durableFailure ? 'degraded' as const : operational ? 'healthy' as const : configured ? 'unverified' as const : 'not_configured' as const,
    durableStatus,
    lastContactAt: providerContacted ? input.latestRun!.createdAt.toISOString() : null,
    verifiedUntil: verified ? new Date(input.latestRun!.createdAt.getTime() + PROVIDER_VERIFICATION_TTL_MS).toISOString() : null,
    configurationFingerprint,
  };
}

export function publicProviderReadiness<T extends ReturnType<typeof evaluateProviderReadiness>>(value: T) {
  const { configurationFingerprint, ...publicValue } = value;
  void configurationFingerprint;
  return publicValue;
}

export function configurationCheckResponse<T extends {
  key: string;
  configured: boolean;
  credentialPresent: boolean;
  operational: boolean;
}>(selected: T) {
  return {
    checkResult: {
      providerKey: selected.key,
      configured: selected.configured,
      credentialPresent: selected.credentialPresent,
      providerContacted: false,
      verified: false,
      operational: false,
      status: selected.configured ? 'configured' as const : 'not_configured' as const,
    },
    currentReadiness: selected,
  };
}
