import { createHmac } from 'node:crypto';
import { encryptSecret } from '../../lib/security';
import { fixtureDb } from './fixtureDb';

export async function connectStripe(tenantId: string, input: { secretKey: string; webhookSecret: string; status?: string }) {
  const configuration = { secretKey: encryptSecret(input.secretKey), webhookSecret: encryptSecret(input.webhookSecret) };
  const data = { displayName: 'Stripe', mode: 'sandbox', status: input.status ?? 'connected', configuration };
  return fixtureDb.paymentProviderConnection.upsert({
    where: { tenantId_providerKey: { tenantId, providerKey: 'stripe' } },
    create: { tenantId, providerKey: 'stripe', ...data },
    update: data,
  });
}

export async function connectLink(tenantId: string, input: { url?: string; displayName?: string; status?: string } = {}) {
  return fixtureDb.paymentProviderConnection.create({
    data: {
      tenantId,
      providerKey: 'link',
      displayName: input.displayName ?? 'Front Desk Pay',
      mode: 'live',
      status: input.status ?? 'connected',
      configuration: { url: input.url ?? 'https://pay.example/clinic-link' },
    },
  });
}

export function stripeSignature(body: string, secret: string, timestamp = Math.floor(Date.now() / 1000)) {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

export const stripeWebhookUrl = (tenantId: string) => `/v1/revenue-protection/webhooks/stripe/${tenantId}`;
