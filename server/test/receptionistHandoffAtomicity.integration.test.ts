import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';

const { fixtureDb: db } = await import('./helpers/fixtureDb');
const { runBookingHandoff } = await import('../modules/receptionist/handoff');
const { receptionistCallLifecycleLockKey } = await import('../lib/receptionist/callLifecycleLock');

const tenantIds: string[] = [];

async function fixture() {
  const tenantId = randomUUID();
  const retellCallId = `call_${randomUUID()}`;
  tenantIds.push(tenantId);
  await db.tenant.create({ data: { id: tenantId, name: 'Handoff atomicity', slug: `handoff-${tenantId.slice(0, 8)}` } });
  const branch = await db.branch.create({ data: { tenantId, name: 'Main', location: 'Main' } });
  const clinic = await db.receptionistClinic.create({ data: { tenantId, name: 'Main clinic', phone: `+1${tenantId.replace(/\D/g, '').padEnd(10, '1').slice(0, 10)}` } });
  const campaign = await db.receptionistOutboundCampaign.create({ data: {
    tenantId, clinicId: clinic.id, name: 'Pilot handoff', script: 'Collect scheduling request.',
    requiredFields: ['firstName', 'lastName', 'phone'], defaultBranchId: branch.id,
  } });
  const callLog = await db.receptionistCallLog.create({ data: {
    tenantId, clinicId: clinic.id, outboundCampaignId: campaign.id, retellCallId, callerPhone: '+16465550100',
  } });
  return { tenantId, retellCallId, callLog };
}

const payload = { first_name: 'Alex', last_name: 'Caller', phone: '+16465550100', preferred_service: 'Consultation' };

function invoke(t: Awaited<ReturnType<typeof fixture>>) {
  return runBookingHandoff(t.retellCallId, payload);
}

afterAll(async () => {
  for (const tenantId of tenantIds) await db.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  await db.$disconnect();
});

describe('AI receptionist analysis handoff atomicity', () => {
  it('rolls back request, lead, evidence, and claim on an audit trigger failure, then retries exactly once', async () => {
    const t = await fixture();
    const triggerName = `reject_handoff_audit_${t.tenantId.replace(/-/g, '')}`;
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION ${triggerName}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."tenantId" = '${t.tenantId}'::uuid AND NEW.action = 'receptionist.appointmentRequest.created' THEN
          RAISE EXCEPTION 'synthetic handoff audit failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER ${triggerName} BEFORE INSERT ON "AuditEvent"
      FOR EACH ROW EXECUTE FUNCTION ${triggerName}();
    `);
    try {
      await expect(invoke(t)).rejects.toThrow(/synthetic handoff audit failure/);
      expect(await db.appointmentRequest.count({ where: { tenantId: t.tenantId } })).toBe(0);
      expect(await db.lead.count({ where: { tenantId: t.tenantId } })).toBe(0);
      expect(await db.idempotencyKey.count({ where: { tenantId: t.tenantId, scope: 'receptionist.booking' } })).toBe(0);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${triggerName} ON "AuditEvent"; DROP FUNCTION IF EXISTS ${triggerName}();`);
    }

    const result = await invoke(t);
    const replay = await invoke(t);
    expect(result).toMatchObject({ handled: true, status: 'PENDING_REVIEW' });
    expect(replay).toMatchObject({ appointmentRequestId: result.appointmentRequestId, reason: 'duplicate_webhook' });
    expect(await db.appointmentRequest.count({ where: { tenantId: t.tenantId, callLogId: t.callLog.id } })).toBe(1);
    expect(await db.lead.count({ where: { tenantId: t.tenantId, source: 'ai_receptionist' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'receptionist.appointmentRequest.created' } })).toBe(1);
    expect(await db.businessEvent.count({ where: { tenantId: t.tenantId, eventType: 'receptionist.appointmentRequest.created' } })).toBe(1);
    const claim = await db.idempotencyKey.findUniqueOrThrow({ where: { scope_key: { scope: 'receptionist.booking', key: t.retellCallId } } });
    expect(claim.resultId).toBe(result.appointmentRequestId);
  });

  it('does not leave an in-progress claim after call-lock timeout and succeeds on retry after session reset', async () => {
    const t = await fixture();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let acquired!: () => void;
    const ready = new Promise<void>(resolve => { acquired = resolve; });
    const blocker = db.$transaction(async tx => {
      const key = receptionistCallLifecycleLockKey(t.tenantId, t.retellCallId);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
      acquired();
      await held;
    }, { timeout: 10_000 });
    await ready;
    await expect(invoke(t)).rejects.toThrow(/lock timeout/i);
    expect(await db.appointmentRequest.count({ where: { tenantId: t.tenantId } })).toBe(0);
    expect(await db.idempotencyKey.count({ where: { tenantId: t.tenantId, scope: 'receptionist.booking' } })).toBe(0);
    release();
    await blocker;

    const retry = await invoke(t);
    expect(retry).toMatchObject({ handled: true, status: 'PENDING_REVIEW' });
    const lockTimeout = await db.$queryRaw<Array<{ value: string }>>`SELECT current_setting('lock_timeout') AS value`;
    expect(lockTimeout[0]?.value).toBe('0');
    expect(await db.auditEvent.count({ where: { tenantId: t.tenantId, action: 'receptionist.appointmentRequest.created' } })).toBe(1);
  }, 15_000);
});
