import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { db } from '../../lib/db';
import { env } from '../../config/env';
import { issuePortalSession, createMagicToken, hashPortalToken, requirePortalAccess, portalAudit, portalConfig } from '../../lib/portalAuth';
import { enterTenantContext } from '../../lib/tenantContext';
import { resolveIngressTenant } from '../../lib/tenantIngressResolvers';
import { deliverPortalToken } from '../../lib/portalDelivery';
import {
  lockPortalAccountForRequestLink,
  lockPortalAccountForRequestLinkPromotion,
  lockPortalContactFence,
  portalContactsAreUnique,
  resolveExclusivePortalIdentity,
} from '../../lib/portalIdentityFence';
import { lockActivePatient, patientMutationBusyPayload } from '../../lib/patientLifecycle';

// Generic response used for every request-link outcome to prevent account
// enumeration (we never reveal whether an email/phone matched an account).
const GENERIC = { status: 'ok', message: 'If an account exists for that clinic, a sign-in link has been sent.' };
const GENERIC_SIGNUP = { status: 'ok', message: 'Thanks — if your details match a patient record we have sent a sign-in code. Otherwise your clinic will review your request shortly.' };
const PENDING_MAGIC_LOGIN = 'pending_magic_login';

// Production always requires a confirmed provider delivery. The explicit
// outbox is a local/E2E credential sink and follows the same pending->active
// state machine so a failed write can never leave a usable credential behind.
function tokenDeliveryRequired(): boolean {
  return env.NODE_ENV === 'production' || Boolean(env.PORTAL_TOKEN_OUTBOX_PATH);
}

export const portalAuthRoutes: FastifyPluginAsync = async app => {
  // --- Request a magic sign-in link --------------------------------------
  app.post('/request-link', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async request => {
    const body = z.object({
      clinicSlug: z.string().trim().min(2).max(80),
      email: z.string().email().trim().toLowerCase().optional(),
      phone: z.string().trim().max(40).optional(),
    }).refine(v => v.email || v.phone, { message: 'Provide an email or phone.' }).parse(request.body);

    const tenant = await resolveIngressTenant('tenant_slug', body.clinicSlug);
    if (!tenant) return GENERIC;
    enterTenantContext({ tenantId: tenant.tenantId, actorId: 'portal:request-link', actorRole: 'PUBLIC_PORTAL', source: 'portal', requestId: request.id });

    const t = createMagicToken();
    const deliveryRequired = tokenDeliveryRequired();
    let issued;
    try {
      issued = await db.$transaction(async tx => {
      // The submitted contact match, account status, patient activity,
      // cooldown, credential creation, and audit all share the same account
      // row fence as profile reconciliation. A stale destination can therefore
      // never mint after a committed contact correction.
      await lockPortalContactFence(tx, { tenantId: tenant.tenantId, emails: [body.email], phones: [body.phone] });
      const identity = await resolveExclusivePortalIdentity(tx, { tenantId: tenant.tenantId, email: body.email, phone: body.phone });
      if (!identity || !await lockActivePatient(tx, { tenantId: tenant.tenantId, patientId: identity.patientId })) return null;
      const account = await lockPortalAccountForRequestLink(tx, {
        tenantId: tenant.tenantId, email: body.email, phone: body.phone,
      }, 'request_link_issuance');
      if (!account || account.patientId !== identity.patientId) return null;
      // Pending provider deliveries participate in the cooldown too; otherwise
      // a second request could mint while the first delivery is in flight.
      const recent = await tx.patientPortalToken.findFirst({
        where: {
          tenantId: tenant.tenantId, accountId: account.id,
          type: { in: ['magic_login', PENDING_MAGIC_LOGIN] }, usedAt: null,
          expiresAt: { gt: new Date() }, createdAt: { gt: new Date(Date.now() - portalConfig.RESEND_COOLDOWN_MS) },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (recent) {
        return { account, created: false } as const;
      }
      await tx.patientPortalToken.create({
        data: {
          tenantId: tenant.tenantId,
          accountId: account.id,
          tokenHash: t.hash,
          type: deliveryRequired ? PENDING_MAGIC_LOGIN : 'magic_login',
          expiresAt: new Date(Date.now() + portalConfig.MAGIC_TTL_MINUTES * 60_000),
        },
      });
      await portalAudit(tenant.tenantId, 'portal.login.requested', account.id, request, { channel: body.email ? 'email' : 'sms', reused: false }, { critical: true, tx });
      return { account, created: true } as const;
      });
    } catch (error) {
      // Public authentication ingress remains enumeration-safe even when a
      // patient archive/profile mutation temporarily owns the lifecycle lock.
      if (patientMutationBusyPayload(error)) return GENERIC;
      throw error;
    }
    if (!issued) return GENERIC;
    if (!issued.created) {
      // Preserve the existing cooldown outcome: an observability write cannot
      // turn a generic, non-mutating response into an account-existence oracle.
      await portalAudit(tenant.tenantId, 'portal.login.requested', issued.account.id, request, { channel: body.email ? 'email' : 'sms', reused: true });
      return GENERIC;
    }
    const { account } = issued;

    if (deliveryRequired) {
      const deliveryAuthorized = await db.$transaction(async tx => {
        await lockPortalContactFence(tx, { tenantId: tenant.tenantId, emails: [body.email], phones: [body.phone] });
        const identity = await resolveExclusivePortalIdentity(tx, { tenantId: tenant.tenantId, email: body.email, phone: body.phone });
        if (identity?.patientId !== account.patientId || !await lockActivePatient(tx, { tenantId: tenant.tenantId, patientId: account.patientId })) return false;
        return Boolean(await lockPortalAccountForRequestLinkPromotion(tx, {
          tenantId: tenant.tenantId, patientId: account.patientId, accountId: account.id, email: body.email, phone: body.phone,
        }, 'delivery_preflight'));
      });
      if (!deliveryAuthorized) {
        await db.$transaction(async tx => {
          await tx.patientPortalToken.deleteMany({ where: { accountId: account.id, tokenHash: t.hash, type: PENDING_MAGIC_LOGIN, usedAt: null } });
          await portalAudit(tenant.tenantId, 'portal.login.identity_changed', account.id, request, { credentialActivated: false, delivered: false }, { critical: true, tx });
        });
        return GENERIC;
      }
      const delivery = await deliverPortalToken({ tenantId: tenant.tenantId, patientId: account.patientId, accountId: account.id, token: t.raw, email: body.email ?? null, phone: body.email ? null : body.phone ?? null, purpose: 'request-link' });
      if (!delivery.ok) {
        await db.$transaction(async tx => {
          await tx.patientPortalToken.deleteMany({ where: { accountId: account.id, tokenHash: t.hash, type: PENDING_MAGIC_LOGIN, usedAt: null } });
          await portalAudit(tenant.tenantId, 'portal.login.delivery_failed', account.id, request, { mode: delivery.mode, status: delivery.status }, { critical: true, tx });
        });
        return GENERIC;
      }
      try {
        await db.$transaction(async tx => {
          await lockPortalContactFence(tx, { tenantId: tenant.tenantId, emails: [body.email], phones: [body.phone] });
          const identity = await resolveExclusivePortalIdentity(tx, { tenantId: tenant.tenantId, email: body.email, phone: body.phone });
          const activePatient = await lockActivePatient(tx, { tenantId: tenant.tenantId, patientId: account.patientId });
          const currentAccount = activePatient && identity?.patientId === account.patientId ? await lockPortalAccountForRequestLinkPromotion(tx, {
            tenantId: tenant.tenantId, patientId: account.patientId, accountId: account.id,
            email: body.email, phone: body.phone,
          }) : null;
          const destinationUnique = currentAccount ? await portalContactsAreUnique(tx, {
            tenantId: tenant.tenantId, accountId: currentAccount.id, email: body.email, phone: body.phone,
          }) : false;
          if (!currentAccount || !activePatient || !destinationUnique) {
            await tx.patientPortalToken.deleteMany({ where: { accountId: account.id, tokenHash: t.hash, type: PENDING_MAGIC_LOGIN, usedAt: null } });
            await portalAudit(tenant.tenantId, 'portal.login.identity_changed', account.id, request, { credentialActivated: false }, { critical: true, tx });
            return false;
          }
          const promoted = await tx.patientPortalToken.updateMany({ where: { accountId: account.id, tokenHash: t.hash, type: PENDING_MAGIC_LOGIN, usedAt: null }, data: { type: 'magic_login' } });
          if (promoted.count !== 1) throw new Error('portal pending credential promotion failed');
          await portalAudit(tenant.tenantId, 'portal.login.delivered', account.id, request, { mode: delivery.mode }, { critical: true, tx });
          return true;
        });
      } catch (error) {
        // The credential remains pending (and therefore unverifiable) if the
        // final audit/activation transaction cannot commit.
        request.log.error({ err: error }, 'portal credential activation failed after delivery');
      }
      return GENERIC;
    }

    // Local development/test without a delivery sink surfaces the credential;
    // production can never enter this branch.
    return { ...GENERIC, devToken: t.raw, devNote: 'Dev/test only — no delivery sink configured.' };
  });

  // --- Self-signup (mobile app): clinic-scoped contact match → OTP -------
  // The app collects clinic + email/phone. We only ever bind a new account to
  // an EXISTING patient that uniquely matches that contact, then send an OTP to
  // that same contact (possession proves identity). Any other case (0 or >1
  // matches) is queued for staff review — never auto-granted. Anti-enumeration:
  // the response is identical regardless of outcome (devToken is dev-only).
  app.post('/signup', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async request => {
    const body = z.object({
      clinicSlug: z.string().trim().min(2).max(80),
      email: z.string().email().trim().toLowerCase().optional(),
      phone: z.string().trim().max(40).optional(),
    }).refine(v => v.email || v.phone, { message: 'Provide an email or phone.' }).parse(request.body);

    const tenant = await resolveIngressTenant('tenant_slug', body.clinicSlug);
    if (!tenant) return GENERIC_SIGNUP;
    enterTenantContext({ tenantId: tenant.tenantId, actorId: 'portal:signup', actorRole: 'PUBLIC_PORTAL', source: 'portal', requestId: request.id });
    const queueReview = async (matchCount: number, reason: string) => {
      await db.$transaction(async tx => {
        await lockPortalContactFence(tx, { tenantId: tenant.tenantId, emails: [body.email], phones: [body.phone] });
        let pending = await tx.portalAccessRequest.findFirst({
          where: { tenantId: tenant.tenantId, email: body.email ?? null, phone: body.phone ?? null, status: 'pending' },
          select: { id: true },
        });
        pending ??= await tx.portalAccessRequest.create({ data: { tenantId: tenant.tenantId, email: body.email ?? null, phone: body.phone ?? null, status: 'pending', matchCount }, select: { id: true } });
        await portalAudit(tenant.tenantId, 'portal.signup.review_queued', pending.id, request, { matchCount, reason }, { critical: true, tx });
      });
    };

    {
      const t = createMagicToken();
      const deliveryRequired = tokenDeliveryRequired();
      let issued;
      try {
        issued = await db.$transaction(async tx => {
        await lockPortalContactFence(tx, { tenantId: tenant.tenantId, emails: [body.email], phones: [body.phone] });
        const identity = await resolveExclusivePortalIdentity(tx, { tenantId: tenant.tenantId, email: body.email, phone: body.phone });
        if (!identity) return { account: null, created: false, disabled: false, reviewRequired: true, matchCount: 0 } as const;
        const activePatient = await lockActivePatient(tx, { tenantId: tenant.tenantId, patientId: identity.patientId });
        if (!activePatient) return { account: null, created: false, disabled: true, reviewRequired: false } as const;
        const currentMatch = await tx.patient.findFirst({
          where: {
            id: identity.patientId, tenantId: tenant.tenantId, deletedAt: null,
            ...(body.email ? { email: body.email } : {}), ...(body.phone ? { phone: body.phone } : {}),
          },
          select: { id: true, dateOfBirth: true },
        });
        const currentCutoff = new Date();
        currentCutoff.setUTCFullYear(currentCutoff.getUTCFullYear() - 18);
        if (!currentMatch?.dateOfBirth || currentMatch.dateOfBirth > currentCutoff) {
          return { account: null, created: false, disabled: false, reviewRequired: true, matchCount: 1 } as const;
        }
        const existingAccount = await tx.patientPortalAccount.findUnique({ where: { tenantId_patientId: { tenantId: tenant.tenantId, patientId: identity.patientId } } });
        const contactMismatch = existingAccount && ((body.email !== undefined && existingAccount.email !== body.email) || (body.phone !== undefined && existingAccount.phone !== body.phone));
        if (contactMismatch) return { account: null, created: false, disabled: false, reviewRequired: true } as const;
        if (!await portalContactsAreUnique(tx, { tenantId: tenant.tenantId, accountId: existingAccount?.id, email: body.email, phone: body.phone })) {
          return { account: null, created: false, disabled: false, reviewRequired: true } as const;
        }
        const account = await tx.patientPortalAccount.upsert({
          where: { tenantId_patientId: { tenantId: tenant.tenantId, patientId: identity.patientId } },
          create: { tenantId: tenant.tenantId, patientId: identity.patientId, email: body.email ?? null, phone: body.phone ?? null, status: 'invited' },
          update: {},
        });
        if (account.status === 'disabled') return { account, created: false, disabled: true, reviewRequired: false } as const;
        const recent = await tx.patientPortalToken.findFirst({ where: { accountId: account.id, type: { in: ['magic_login', PENDING_MAGIC_LOGIN] }, usedAt: null, expiresAt: { gt: new Date() }, createdAt: { gt: new Date(Date.now() - portalConfig.RESEND_COOLDOWN_MS) } }, orderBy: { createdAt: 'desc' } });
        if (!recent) {
          await tx.patientPortalToken.create({ data: { tenantId: tenant.tenantId, accountId: account.id, tokenHash: t.hash, type: deliveryRequired ? PENDING_MAGIC_LOGIN : 'magic_login', expiresAt: new Date(Date.now() + portalConfig.MAGIC_TTL_MINUTES * 60_000) } });
        }
        // Binding a signup to a patient and minting a credential is one audited
        // transaction. Audit failure rolls both operations back.
        await portalAudit(tenant.tenantId, 'portal.signup.matched', account.id, request, { channel: body.email ? 'email' : 'sms', reused: Boolean(recent) }, { critical: true, tx });
        return { account, created: !recent, disabled: false, reviewRequired: false } as const;
        });
      } catch (error) {
        if (patientMutationBusyPayload(error)) return GENERIC_SIGNUP;
        throw error;
      }
      if ('reviewRequired' in issued && issued.reviewRequired) {
        await queueReview(('matchCount' in issued ? issued.matchCount : undefined) ?? 1, 'portal_identity_exclusivity_review_required');
        return GENERIC_SIGNUP;
      }
      if (issued.disabled || !issued.created || !issued.account) return GENERIC_SIGNUP;

      if (deliveryRequired) {
        const deliveryAuthorized = await db.$transaction(async tx => {
          await lockPortalContactFence(tx, { tenantId: tenant.tenantId, emails: [body.email], phones: [body.phone] });
          const identity = await resolveExclusivePortalIdentity(tx, { tenantId: tenant.tenantId, email: body.email, phone: body.phone });
          if (identity?.patientId !== issued.account!.patientId || !await lockActivePatient(tx, { tenantId: tenant.tenantId, patientId: issued.account!.patientId })) return false;
          return Boolean(await lockPortalAccountForRequestLinkPromotion(tx, {
            tenantId: tenant.tenantId, patientId: issued.account!.patientId, accountId: issued.account!.id, email: body.email, phone: body.phone,
          }, 'delivery_preflight'));
        });
        if (!deliveryAuthorized) {
          await db.$transaction(async tx => {
            await tx.patientPortalToken.deleteMany({ where: { accountId: issued.account!.id, tokenHash: t.hash, type: PENDING_MAGIC_LOGIN, usedAt: null } });
            await portalAudit(tenant.tenantId, 'portal.signup.identity_changed', issued.account!.id, request, { credentialActivated: false, delivered: false }, { critical: true, tx });
          });
          return GENERIC_SIGNUP;
        }
        const delivery = await deliverPortalToken({ tenantId: tenant.tenantId, patientId: issued.account.patientId, accountId: issued.account.id, token: t.raw, email: body.email ?? null, phone: body.email ? null : body.phone ?? null, purpose: 'signup' });
        if (!delivery.ok) {
          await db.$transaction(async tx => {
            await tx.patientPortalToken.deleteMany({ where: { accountId: issued.account.id, tokenHash: t.hash, type: PENDING_MAGIC_LOGIN, usedAt: null } });
            await portalAudit(tenant.tenantId, 'portal.signup.delivery_failed', issued.account.id, request, { mode: delivery.mode, status: delivery.status }, { critical: true, tx });
          });
          return GENERIC_SIGNUP;
        }
        try {
          await db.$transaction(async tx => {
            await lockPortalContactFence(tx, { tenantId: tenant.tenantId, emails: [body.email], phones: [body.phone] });
            const identity = await resolveExclusivePortalIdentity(tx, { tenantId: tenant.tenantId, email: body.email, phone: body.phone });
            const activePatient = await lockActivePatient(tx, { tenantId: tenant.tenantId, patientId: issued.account!.patientId });
            const currentAccount = activePatient && identity?.patientId === issued.account!.patientId ? await lockPortalAccountForRequestLinkPromotion(tx, {
              tenantId: tenant.tenantId, patientId: issued.account!.patientId, accountId: issued.account!.id,
              email: body.email, phone: body.phone,
            }) : null;
            const destinationUnique = currentAccount ? await portalContactsAreUnique(tx, {
              tenantId: tenant.tenantId, accountId: currentAccount.id, email: body.email, phone: body.phone,
            }) : false;
            if (!currentAccount || !destinationUnique) {
              await tx.patientPortalToken.deleteMany({ where: { accountId: issued.account!.id, tokenHash: t.hash, type: PENDING_MAGIC_LOGIN, usedAt: null } });
              await portalAudit(tenant.tenantId, 'portal.signup.identity_changed', issued.account!.id, request, { credentialActivated: false }, { critical: true, tx });
              return;
            }
            const promoted = await tx.patientPortalToken.updateMany({ where: { accountId: issued.account!.id, tokenHash: t.hash, type: PENDING_MAGIC_LOGIN, usedAt: null }, data: { type: 'magic_login' } });
            if (promoted.count !== 1) throw new Error('portal pending signup credential promotion failed');
            await portalAudit(tenant.tenantId, 'portal.signup.delivered', issued.account.id, request, { mode: delivery.mode }, { critical: true, tx });
          });
        } catch (error) {
          request.log.error({ err: error }, 'portal signup credential activation failed after delivery');
        }
        return GENERIC_SIGNUP;
      }
      return { ...GENERIC_SIGNUP, devToken: t.raw, devNote: 'Dev/test only — no delivery sink configured.' };
    }
  });

  // --- Verify a magic token → issue a session ----------------------------
  app.post('/verify', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    const { token } = z.object({ token: z.string().min(10).max(200) }).parse(request.body);
    const tokenHash = hashPortalToken(token);
    const resolved = await resolveIngressTenant('portal_token_hash', tokenHash);
    if (!resolved) return reply.code(401).send({ error: 'invalid_token', message: 'This sign-in link is invalid.' });
    enterTenantContext({ tenantId: resolved.tenantId, actorId: 'portal:verify', actorRole: 'PUBLIC_PORTAL', source: 'portal', requestId: request.id });
    const row = await db.patientPortalToken.findFirst({ where: { id: resolved.resourceId, tokenHash } });
    if (!row || row.type !== 'magic_login') return reply.code(401).send({ error: 'invalid_token', message: 'This sign-in link is invalid.' });
    if (row.usedAt) return reply.code(401).send({ error: 'token_used', message: 'This link has already been used.' });
    if (row.expiresAt < new Date()) return reply.code(401).send({ error: 'token_expired', message: 'This link has expired. Request a new one.' });
    enterTenantContext({ tenantId: row.tenantId, actorId: row.accountId, actorRole: 'PATIENT_PORTAL', source: 'portal', requestId: request.id });

    const now = new Date();
    const outcome = await db.$transaction(async tx => {
      // Re-read all authorization inputs inside the write transaction. The
      // conditional token consume, account activation, and critical audit are
      // indivisible: any failure rolls the credential back to unused.
      const currentToken = await tx.patientPortalToken.findFirst({ where: { id: row.id, tenantId: row.tenantId, accountId: row.accountId, tokenHash, type: 'magic_login' } });
      if (!currentToken || currentToken.usedAt) return { error: 'token_used' as const };
      if (currentToken.expiresAt <= now) return { error: 'token_expired' as const };
      const observedAccount = await tx.patientPortalAccount.findFirst({ where: { id: row.accountId, tenantId: row.tenantId } });
      if (!observedAccount || !['invited', 'active'].includes(observedAccount.status)) return { error: 'account_disabled' as const };

      // A magic link is authority for the destination that received it, not a
      // permanent binding to whichever patient owned that destination when it
      // was issued. Fence the canonical contacts, lock/re-read the account,
      // and prove that every destination still resolves to this one patient.
      // This closes the issuance-to-redemption identity race atomically.
      await lockPortalContactFence(tx, { tenantId: row.tenantId, emails: [observedAccount.email], phones: [observedAccount.phone] });
      const account = await lockPortalAccountForRequestLinkPromotion(tx, {
        tenantId: row.tenantId,
        patientId: observedAccount.patientId,
        accountId: observedAccount.id,
        email: observedAccount.email,
        phone: observedAccount.phone,
      }, 'token_verification');
      const identity = account ? await resolveExclusivePortalIdentity(tx, {
        tenantId: account.tenantId,
        email: account.email,
        phone: account.phone,
      }) : null;
      const activePatientLock = account && identity?.patientId === account.patientId
        ? await lockActivePatient(tx, { tenantId: account.tenantId, patientId: account.patientId })
        : null;
      if (!account || !identity || identity.patientId !== account.patientId || !activePatientLock) {
        await tx.patientPortalToken.updateMany({
          where: { tenantId: row.tenantId, accountId: row.accountId, type: { in: ['magic_login', PENDING_MAGIC_LOGIN] }, usedAt: null },
          data: { usedAt: now },
        });
        await portalAudit(row.tenantId, 'portal.login.identity_changed', row.accountId, request, {
          tokenInvalidated: true,
        }, { critical: true, tx });
        return { error: 'invalid_token' as const };
      }
      if (account.lockedUntil && account.lockedUntil > now) return { error: 'account_locked' as const };
      const activePatient = await tx.patient.findFirstOrThrow({
        where: { id: account.patientId, tenantId: account.tenantId, deletedAt: null },
        select: { firstName: true },
      });

      const consumed = await tx.patientPortalToken.updateMany({
        where: { id: currentToken.id, tenantId: currentToken.tenantId, accountId: currentToken.accountId, tokenHash, type: 'magic_login', usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (consumed.count !== 1) return { error: 'token_used' as const };
      const activated = await tx.patientPortalAccount.updateMany({
        where: { id: account.id, tenantId: account.tenantId, patientId: account.patientId, status: { in: ['invited', 'active'] } },
        data: { status: 'active', lastLoginAt: now, failedLoginCount: 0, lockedUntil: null },
      });
      if (activated.count !== 1) return { error: 'account_disabled' as const };
      const sessionToken = await issuePortalSession(app, account, tx);
      await portalAudit(account.tenantId, 'portal.login.success', account.id, request, undefined, { critical: true, tx });
      return { account, displayName: activePatient.firstName, sessionToken } as const;
    });

    if ('error' in outcome) {
      await portalAudit(row.tenantId, 'portal.login.failed', row.accountId, request, { reason: outcome.error });
      if (outcome.error === 'account_disabled') return reply.code(403).send({ error: 'account_disabled', message: 'This account is disabled.' });
      if (outcome.error === 'account_locked') return reply.code(423).send({ error: 'account_locked', message: 'Account temporarily locked. Try again later.' });
      if (outcome.error === 'token_expired') return reply.code(401).send({ error: 'token_expired', message: 'This link has expired. Request a new one.' });
      if (outcome.error === 'invalid_token') return reply.code(401).send({ error: 'invalid_token', message: 'This sign-in link is invalid.' });
      return reply.code(401).send({ error: 'token_used', message: 'This link has already been used.' });
    }

    return { token: outcome.sessionToken, displayName: outcome.displayName, expiresInMinutes: portalConfig.SESSION_TTL_MINUTES };
  });

  // --- Current portal session --------------------------------------------
  app.get('/me', { preHandler: requirePortalAccess() }, async request => {
    const p = request.portal!;
    const [patient, tenant] = await Promise.all([
      db.patient.findFirst({ where: { id: p.patientId, tenantId: p.tenantId, deletedAt: null }, select: { firstName: true, lastName: true } }),
      db.tenant.findUnique({ where: { id: p.tenantId }, select: { name: true } }),
    ]);
    if (!patient) return app.httpErrors.unauthorized('This portal account is no longer active.');
    return { displayName: `${patient.firstName} ${patient.lastName}`.trim() || 'Patient', email: p.email, clinicName: tenant?.name ?? 'Your clinic' };
  });

  // --- Logout: revoke the server-side session before acknowledging --------
  app.post('/logout', { preHandler: requirePortalAccess() }, async request => {
    const p = request.portal!;
    await db.$transaction(async tx => {
      const revoked = await tx.patientPortalToken.updateMany({
        where: { tenantId: p.tenantId, accountId: p.accountId, tokenHash: p.sessionIdHash, type: 'session', usedAt: null },
        data: { usedAt: new Date() },
      });
      if (revoked.count !== 1) throw app.httpErrors.unauthorized('This session has already ended.');
      await portalAudit(p.tenantId, 'portal.logout', p.accountId, request, { reason: 'user-initiated' }, { critical: true, tx });
    });
    return { loggedOut: true };
  });
};
