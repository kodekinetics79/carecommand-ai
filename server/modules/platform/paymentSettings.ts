// A clinic's payment settings, entered by us on its behalf.
//
// Every route needs a live support session opened by the operator making the
// call. Secrets are write-only: a read says which are set, never what they are.
// As with the supplier console, the clinic's row is read and written by the
// tenant runtime role under an explicit platform-source tenant context, so
// row-level security stays the boundary.
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client';
import { db } from '../../lib/db';
import { platformDb } from '../../lib/platformDb';
import { runInTenantContext } from '../../lib/tenantContext';
import { runWithPlatformDatabaseRequest } from '../../lib/platformContextStore';
import { platformAuditEvent, requirePlatformAccess } from '../../lib/platformAuth';
import { encryptSecret } from '../../lib/security';

const params = z.object({ tenantId: z.string().uuid() });

const paymentLink = z.string().trim().max(2000).url().refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
}, 'The payment link must start with https:// and carry no user name or password');

const settings = z.discriminatedUnion('provider', [
  // Both values every time, so new keys never keep an old webhook secret.
  z.object({
    provider: z.literal('stripe'),
    secretKey: z.string().trim().regex(/^(sk|rk)_(test|live)_[A-Za-z0-9_]+$/, 'Enter a Stripe secret key (starts with sk_ or rk_)'),
    webhookSecret: z.string().trim().regex(/^whsec_[A-Za-z0-9+/=_-]+$/, 'Enter the webhook signing secret (starts with whsec_)'),
  }),
  z.object({
    provider: z.literal('link'),
    displayName: z.string().trim().min(1).max(80),
    url: paymentLink,
  }),
]);

const text = (configuration: Prisma.JsonValue | undefined, key: string): string | null => {
  if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) return null;
  const value = configuration[key];
  return typeof value === 'string' && value ? value : null;
};

async function view(tenantId: string) {
  const rows = await db.paymentProviderConnection.findMany({ where: { tenantId, providerKey: { in: ['stripe', 'link'] } } });
  const stripe = rows.find(row => row.providerKey === 'stripe');
  const link = rows.find(row => row.providerKey === 'link');
  const active = rows.find(row => row.status === 'connected')?.providerKey ?? null;
  return {
    active,
    stripe: {
      secretKeySet: Boolean(text(stripe?.configuration, 'secretKey')),
      webhookSecretSet: Boolean(text(stripe?.configuration, 'webhookSecret')),
    },
    link: { displayName: link?.displayName ?? null, url: text(link?.configuration, 'url') },
    // The clinic adds this address in its own Stripe account.
    webhookPath: `/v1/revenue-protection/webhooks/stripe/${tenantId}`,
  };
}

// A link made under the old settings pays the old destination, so stop handing
// it out. The request stays open: a payment on the old link is still recorded.
const expireOpenLinks = (client: Pick<typeof db, 'paymentRequest'>, tenantId: string) =>
  client.paymentRequest.updateMany({
    where: { tenantId, status: { in: ['pending', 'link_sent', 'failed'] }, paymentUrl: { not: null } },
    data: { linkExpiresAt: new Date() },
  });

async function save(tenantId: string, input: z.infer<typeof settings>) {
  const row = input.provider === 'stripe'
    ? {
        displayName: 'Stripe',
        mode: /^(sk|rk)_live_/.test(input.secretKey) ? 'live' : 'sandbox',
        configuration: { secretKey: encryptSecret(input.secretKey), webhookSecret: encryptSecret(input.webhookSecret) },
      }
    : { displayName: input.displayName, mode: 'live', configuration: { url: input.url } };
  const data = { ...row, status: 'connected', connectedAt: new Date() };

  return db.$transaction(async tx => {
    await tx.paymentProviderConnection.updateMany({
      where: { tenantId, providerKey: { not: input.provider }, status: 'connected' },
      data: { status: 'disabled' },
    });
    await expireOpenLinks(tx, tenantId);
    return tx.paymentProviderConnection.upsert({
      where: { tenantId_providerKey: { tenantId, providerKey: input.provider } },
      create: { tenantId, providerKey: input.provider, ...data },
      update: data,
    });
  });
}

export const platformPaymentSettingsRoutes: FastifyPluginAsync = async app => {
  app.addHook('onRequest', (_request, _reply, done) => runWithPlatformDatabaseRequest(done));
  const guard = { preHandler: requirePlatformAccess('PLATFORM_ADMIN') };

  /** Runs `run` in the clinic's context, or answers 403 without a live support session. */
  async function withSupportSession<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    run: (tenantId: string) => Promise<T>,
  ) {
    const { tenantId } = params.parse(request.params);
    const platformUserId = request.platformUser?.id;
    const session = platformUserId && await platformDb.supportAccessSession.findFirst({
      where: { tenantId, platformUserId, endedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true },
    });
    if (!session) {
      return reply.code(403).send({ error: 'support_session_required', message: 'Open a support session for this clinic first.' });
    }
    return runInTenantContext({
      tenantId,
      actorId: platformUserId,
      actorRole: request.platformUser?.role ?? 'PLATFORM_ADMIN',
      source: 'platform',
      requestId: request.id,
    }, () => run(tenantId));
  }

  app.get('/tenants/:tenantId/payment-settings', guard, (request, reply) =>
    withSupportSession(request, reply, view));

  app.put('/tenants/:tenantId/payment-settings', guard, (request, reply) =>
    withSupportSession(request, reply, async tenantId => {
      const input = settings.parse(request.body);
      const row = await save(tenantId, input);
      // Never the secrets: only enough to tell where patient money was sent.
      const where = input.provider === 'link' ? { displayName: input.displayName, url: input.url } : { mode: row.mode };
      await platformAuditEvent(request, 'tenant.paymentSettings.saved', { type: 'paymentSettings', id: row.id, tenantId }, { provider: input.provider, ...where });
      return view(tenantId);
    }));

  app.delete('/tenants/:tenantId/payment-settings', guard, (request, reply) =>
    withSupportSession(request, reply, async tenantId => {
      // Stored secrets stay, so events for money already in flight still verify.
      await db.paymentProviderConnection.updateMany({ where: { tenantId, status: 'connected' }, data: { status: 'disabled' } });
      await expireOpenLinks(db, tenantId);
      await platformAuditEvent(request, 'tenant.paymentSettings.disabled', { type: 'paymentSettings', tenantId });
      return view(tenantId);
    }));
};
