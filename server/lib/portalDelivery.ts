import { appendFile } from 'node:fs/promises';

import { env } from '../config/env';
import { sendMessage, type SendResult } from './commsProvider';
import { db } from './db';

export interface PortalTokenDelivery {
  tenantId: string;
  patientId: string;
  accountId: string;
  token: string;
  email?: string | null;
  phone?: string | null;
  purpose: 'request-link' | 'signup' | 'staff-approval';
}

// The clinic's name and, when the public app address is known, a link that
// signs the patient in. The token rides in the URL fragment, which is never sent
// to a server or written to an access log.
async function signInMessage(tenantId: string, token: string): Promise<{ subject: string; body: string }> {
  // A lookup failure must not stop someone signing in.
  const clinic = await db.tenant.findUnique({ where: { id: tenantId }, select: { name: true, slug: true } }).catch(() => null);
  const name = clinic?.name.replace(/\s+/g, ' ').trim() || 'your clinic';
  const link = clinic && env.PUBLIC_APP_URL
    ? `${new URL('/client/login', env.PUBLIC_APP_URL)}?clinic=${encodeURIComponent(clinic.slug)}#token=${encodeURIComponent(token)}`
    : null;
  return {
    subject: `Sign in to ${name}`,
    body: [
      link ? `Sign in to ${name}:\n${link}\n\nOr enter this code: ${token}` : `Sign in to ${name}.\n\nEnter this code: ${token}`,
      'This expires in 15 minutes and works once. Do not forward or share it.',
    ].join('\n\n'),
  };
}

/** Deliver a raw portal token only through an explicit test sink or provider. */
export async function deliverPortalToken(input: PortalTokenDelivery): Promise<SendResult> {
  if (env.PORTAL_TOKEN_OUTBOX_PATH) {
    try {
      await appendFile(
        env.PORTAL_TOKEN_OUTBOX_PATH,
        `${JSON.stringify({ tenantId: input.tenantId, accountId: input.accountId, token: input.token, channel: input.email ? 'email' : 'sms', purpose: input.purpose, createdAt: new Date().toISOString() })}\n`,
        { encoding: 'utf8' },
      );
      return { ok: true, status: 'sent', mode: 'mock_dev', providerMessageId: `test-outbox:${input.accountId}` };
    } catch {
      // Delivery is part of authentication. A broken local/E2E sink must be
      // represented as a failed delivery, never an exception that skips the
      // caller's pending-token cleanup path.
      return { ok: false, status: 'failed', mode: 'mock_dev', failureReason: 'portal_outbox_write_failed' };
    }
  }

  const channel = input.email ? 'email' : input.phone ? 'sms' : null;
  const destination = input.email ?? input.phone;
  if (!channel || !destination) {
    return { ok: false, status: 'setup_required', mode: 'setup_required', failureReason: 'portal_destination_missing' };
  }
  try {
    const { subject, body } = await signInMessage(input.tenantId, input.token);
    return await sendMessage(
      channel,
      destination,
      subject,
      body,
      `portal-${input.purpose}-${input.accountId}`,
      { tenantId: input.tenantId, patientId: input.patientId },
    );
  } catch {
    // Provider adapters are expected to return SendResult failures, but this
    // outer guard keeps authentication fail-closed if a provider regresses.
    return { ok: false, status: 'failed', mode: 'live', failureReason: 'portal_provider_exception' };
  }
}
