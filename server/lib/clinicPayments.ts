// A clinic's own payment settings decide how it takes money. The platform's
// Stripe key is never used for it. No response or log may carry `configuration`.
import { env } from '../config/env';
import { db } from './db';
import { decryptSecret } from './security';
import type { Prisma, PrismaClient } from '../generated/prisma/client';

export type ClinicPayments =
  | { kind: 'stripe'; connectionId: string; secretKey: string }
  | { kind: 'link'; connectionId: string; displayName: string; url: string }
  | { kind: 'mock' }
  | { kind: 'none' };

export interface PaymentProviderStatus {
  provider: ClinicPayments['kind'];
  name: string;
  mode: 'mock' | 'sandbox' | 'live' | 'unconfigured';
  configured: boolean;
  mock: boolean;
  setupRequired: boolean;
}

export const PAYMENTS_NOT_SET_UP = 'Card payments are not set up for this clinic. Contact CareCommand support to switch them on.';

type ConnectionReader = Pick<PrismaClient, 'paymentProviderConnection'> | Prisma.TransactionClient;

const field = (configuration: Prisma.JsonValue, key: string): string | null => {
  if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) return null;
  const value = configuration[key];
  return typeof value === 'string' && value ? value : null;
};

const secretField = (configuration: Prisma.JsonValue, key: string): string | null => {
  const stored = field(configuration, key);
  return stored ? decryptSecret(stored) : null;
};

export async function loadClinicPayments(tenantId: string, client: ConnectionReader = db): Promise<ClinicPayments> {
  const row = await client.paymentProviderConnection.findFirst({
    where: { tenantId, status: 'connected', providerKey: { in: ['stripe', 'link'] } },
    orderBy: { updatedAt: 'desc' },
  });
  // Settings that exist but cannot be used mean "not set up", never the demo provider.
  if (row?.providerKey === 'stripe') {
    const secretKey = secretField(row.configuration, 'secretKey');
    return secretKey ? { kind: 'stripe', connectionId: row.id, secretKey } : { kind: 'none' };
  }
  if (row?.providerKey === 'link') {
    const url = field(row.configuration, 'url');
    return url ? { kind: 'link', connectionId: row.id, displayName: row.displayName, url } : { kind: 'none' };
  }
  if (env.PAYMENT_PROVIDER !== 'mock') return { kind: 'none' };
  // Turned off is a decision: it must not turn into demo payments.
  const turnedOff = await client.paymentProviderConnection.findFirst({
    where: { tenantId, status: 'disabled', providerKey: { in: ['stripe', 'link'] } },
    select: { id: true },
  });
  return turnedOff ? { kind: 'none' } : { kind: 'mock' };
}

/**
 * The clinic's Stripe key, switched on or not, to ask Stripe about money it has
 * already taken. Never use it to take a new payment: loadClinicPayments does that.
 */
export async function readStripeSecretKey(tenantId: string, client: ConnectionReader = db): Promise<string | null> {
  const row = await client.paymentProviderConnection.findFirst({
    where: { tenantId, providerKey: 'stripe' },
    select: { configuration: true },
  });
  return row ? secretField(row.configuration, 'secretKey') : null;
}

/**
 * The secret Stripe signs this clinic's events with. Read whether or not the
 * connection is still switched on, so money already in flight is recorded.
 */
export async function readStripeWebhookSecret(tenantId: string, client: ConnectionReader = db): Promise<string | null> {
  const row = await client.paymentProviderConnection.findFirst({
    where: { tenantId, providerKey: 'stripe' },
    select: { configuration: true },
  });
  return row ? secretField(row.configuration, 'webhookSecret') : null;
}

export function stripeKeyMode(secretKey: string): 'sandbox' | 'live' {
  return /^(sk|rk)_test_/.test(secretKey) || env.NODE_ENV !== 'production' ? 'sandbox' : 'live';
}

export function paymentStatusOf(payments: ClinicPayments): PaymentProviderStatus {
  const base = { provider: payments.kind, configured: true, mock: false, setupRequired: false };
  switch (payments.kind) {
    case 'stripe': return { ...base, name: 'Stripe', mode: stripeKeyMode(payments.secretKey) };
    case 'link': return { ...base, name: payments.displayName, mode: 'live' };
    case 'mock': return { ...base, name: 'Demo payments', mode: 'mock', mock: true };
    default: return { ...base, name: 'Card payments', mode: 'unconfigured', configured: false, setupRequired: true };
  }
}

export async function paymentProviderStatus(tenantId: string, client: ConnectionReader = db): Promise<PaymentProviderStatus> {
  return paymentStatusOf(await loadClinicPayments(tenantId, client));
}

export const connectionIdOf = (payments: ClinicPayments): string | undefined =>
  'connectionId' in payments ? payments.connectionId : undefined;
