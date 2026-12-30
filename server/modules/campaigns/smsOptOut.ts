import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { env } from '../../config/env';
import { db } from '../../lib/db';
import { providerConfig } from '../../lib/providerCredentials';
import { canonicalDncDestination, lockDncDestinationFence } from '../../lib/receptionist/dncFence';
import { runWithWebhookTenantContext } from '../../lib/tenantContext';

// Inbound SMS. Campaign texts say "Reply STOP"; this is what receives it.
// Point the Twilio number's "A message comes in" webhook (HTTP POST) at
// PUBLIC_API_URL + /v1/crm/webhooks/sms/inbound — the signature covers that
// exact URL.

// The whole message must be a keyword, so "please stop by at 3" is not one.
const STOP_KEYWORDS = new Set(['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'revoke', 'optout']);
const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

function validSignature(token: string, url: string, params: URLSearchParams, header: string): boolean {
  const data = [...params.keys()].sort().reduce((acc, key) => acc + key + params.getAll(key).join(''), url);
  const expected = Buffer.from(createHmac('sha1', token).update(data, 'utf8').digest('base64'));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export const smsInboundRoutes: FastifyPluginAsync = async app => {
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => {
    done(null, new URLSearchParams(body as string));
  });

  app.post('/webhooks/sms/inbound', async (request, reply) => {
    const token = providerConfig('sms').values.authToken;
    if (!token) return reply.code(503).send({ error: 'WEBHOOK_NOT_CONFIGURED' });
    const header = request.headers['x-twilio-signature'];
    const url = `${env.PUBLIC_API_URL.replace(/\/$/, '')}${request.url}`;
    const params = request.body;
    if (!(params instanceof URLSearchParams) || typeof header !== 'string' || !validSignature(token, url, params, header)) {
      request.log.warn({ ip: request.ip }, 'Inbound SMS signature verification failed');
      return reply.code(403).send({ error: 'INVALID_SIGNATURE' });
    }

    const keyword = (params.get('Body') ?? '').toLowerCase().replace(/[^a-z]/g, '');
    const phone = canonicalDncDestination(params.get('From') ?? '');
    if (STOP_KEYWORDS.has(keyword) && phone) {
      const rows = await db.$queryRaw<Array<{ tenant_id: string }>>`
        SELECT tenant_id::text FROM app_resolve_sms_optout_tenants(${phone.slice(1)})`;
      // A failure here returns 5xx so the provider records and can retry it.
      for (const { tenant_id: tenantId } of rows) {
        await runWithWebhookTenantContext(tenantId, async tx => {
          await lockDncDestinationFence(tx, tenantId, [phone]);
          const existing = await tx.receptionistOptOut.findFirst({
            where: { tenantId, contactPhone: phone, channel: { in: ['ALL', 'SMS'] }, revokedAt: null },
            select: { id: true },
          });
          if (existing) return;
          await tx.receptionistOptOut.create({ data: { tenantId, contactPhone: phone, channel: 'SMS', reason: 'inbound_sms_stop' } });
          await tx.auditEvent.create({ data: { tenantId, action: 'crm.sms.opt_out', resource: 'receptionistOptOut', userAgent: 'sms-inbound-webhook', requestId: request.id } });
        }, 'webhook:sms-inbound');
      }
      if (!rows.length) request.log.warn('Inbound SMS opt-out matched no patient or lead');
    }
    return reply.type('text/xml').send(EMPTY_TWIML);
  });
};
