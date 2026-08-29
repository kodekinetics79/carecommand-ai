/**
 * Revenue module pilot harness.
 *
 * Provisions ONE isolated tenant with real, recorded money — completed and
 * no-show appointments carrying catalog value, succeeded and refunded payment
 * transactions, a collected deposit, an open payment request, provider
 * availability — then prints a signed OWNER token. Every figure the Revenue
 * module renders for this tenant must be traceable to a row created here.
 *
 * Isolated by construction: a fresh tenant per run, so a shared dev database
 * that has accumulated thousands of rows cannot make an assertion pass or fail
 * by accident.
 */
import 'dotenv/config';
import { randomUUID, createHmac } from 'node:crypto';
import { fixtureDb as db } from '../server/test/helpers/fixtureDb';
import { recomputeEntitlements } from '../server/lib/entitlements';

const now = new Date();
const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
function daysAgo(n: number) { return new Date(now.getTime() - n * 86_400_000); }
function at(base: Date, hour: number) { const d = new Date(base); d.setUTCHours(hour, 0, 0, 0); return d; }

async function main() {
  const tenantId = randomUUID();
  const slug = `revharness-${tenantId.slice(0, 8)}`;
  await db.tenant.create({ data: { id: tenantId, name: `Revenue Harness ${slug}`, slug } });

  const plan = await db.subscriptionPlan.findUnique({ where: { key: 'enterprise' } });
  if (!plan) throw new Error('enterprise plan missing — seed the subscription catalog first');
  await db.tenantSubscription.create({ data: { tenantId, planId: plan.id, status: 'ACTIVE', startedAt: new Date() } });
  await recomputeEntitlements(tenantId, db);

  const branch = await db.branch.create({ data: { tenantId, name: 'Harness Downtown', location: 'Downtown', timezone: 'America/New_York' } });
  const owner = await db.user.create({ data: { tenantId, role: 'OWNER', active: true, email: `owner-${slug}@harness.test`, displayName: 'Harness Owner' } });
  const clinician = await db.user.create({ data: { tenantId, branchId: branch.id, role: 'PROVIDER', active: true, email: `doc-${slug}@harness.test`, displayName: 'Dr Harness Ada' } });
  const provider = await db.providerProfile.create({ data: { tenantId, branchId: branch.id, userId: clinician.id, specialty: 'Dermatology' } });

  // Availability: Mon-Fri 09:00-17:00 => the utilization denominator.
  for (const dayOfWeek of [1, 2, 3, 4, 5]) {
    await db.providerAvailability.create({ data: { tenantId, branchId: branch.id, providerProfileId: provider.id, dayOfWeek, startMinute: 540, endMinute: 1020, slotMinutes: 30, active: true } });
  }

  const service = await db.serviceCatalogItem.create({ data: { tenantId, name: 'Skin Consultation', category: 'dermatology', defaultDurationMinutes: 30, defaultAppointmentValue: 220, active: true } });
  const patients = [];
  for (let i = 0; i < 4; i++) {
    patients.push(await db.patient.create({ data: { tenantId, branchId: branch.id, firstName: `Pat${i}`, lastName: `Harness`, email: `pat${i}-${slug}@harness.test`, phone: `+1555${String(i).padStart(7, '0')}` } }));
  }

  // Delivered value: 3 COMPLETED @220. Lost value: 1 NO_SHOW @220.
  const appts = [];
  for (let i = 0; i < 3; i++) {
    appts.push(await db.appointment.create({ data: {
      tenantId, branchId: branch.id, patientId: patients[i].id, providerProfileId: provider.id,
      serviceCatalogItemId: service.id, service: 'Skin Consultation', channel: 'EMAIL',
      startsAt: at(daysAgo(3 + i), 14), endsAt: at(daysAgo(3 + i), 15), status: 'COMPLETED', value: 220,
    } }));
  }
  await db.appointment.create({ data: {
    tenantId, branchId: branch.id, patientId: patients[3].id, providerProfileId: provider.id,
    serviceCatalogItemId: service.id, service: 'Skin Consultation', channel: 'EMAIL',
    startsAt: at(daysAgo(2), 16), endsAt: at(daysAgo(2), 17), status: 'NO_SHOW', value: 220,
  } });

  // Money actually received: 220 + 220 succeeded, 50 refunded => net 390.
  const req1 = await db.paymentRequest.create({ data: { tenantId, branchId: branch.id, patientId: patients[0].id, appointmentId: appts[0].id, amount: 220, status: 'collected', reason: 'Consultation', mode: 'mock' } });
  await db.paymentTransaction.create({ data: { tenantId, branchId: branch.id, patientId: patients[0].id, appointmentId: appts[0].id, paymentRequestId: req1.id, amount: 220, status: 'succeeded', mode: 'mock', receivedAt: daysAgo(3) } });
  await db.paymentTransaction.create({ data: { tenantId, branchId: branch.id, patientId: patients[1].id, appointmentId: appts[1].id, amount: 220, status: 'succeeded', mode: 'mock', receivedAt: daysAgo(2) } });
  await db.paymentTransaction.create({ data: { tenantId, branchId: branch.id, patientId: patients[1].id, amount: 50, status: 'refunded', mode: 'mock', receivedAt: daysAgo(1) } });
  // Open AR: one genuinely-open request.
  await db.paymentRequest.create({ data: { tenantId, branchId: branch.id, patientId: patients[2].id, amount: 130, status: 'pending', reason: 'Balance', mode: 'mock', dueAt: now } });
  // A manually-collected deposit with NO linked transaction => must add to net.
  await db.depositRequirement.create({ data: { tenantId, branchId: branch.id, patientId: patients[3].id, status: 'collected', requiredAmount: 40, collectedAmount: 40, reason: 'No-show deposit', mode: 'mock', collectedAt: daysAgo(2) } });

  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET missing');
  // @fastify/jwt is registered with a bare HS256 secret (server/plugins/auth.ts:25),
  // so a hand-signed token is byte-identical to one the app would mint. Signing here
  // rather than adding a jsonwebtoken dependency for a harness script.
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ userId: owner.id, tenantId, role: 'OWNER', type: 'access', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 7200 })}`;
  const token = `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;

  console.log(JSON.stringify({
    tenantId, slug, branchId: branch.id, providerProfileId: provider.id, token,
    expected: {
      netCollected: 220 + 220 - 50 + 40,   // 430: transactions net + unlinked manual deposit
      openAR: 130,
      depositsCollected: 40,
      deliveredValueThisPeriod: 660,       // 3 x 220 COMPLETED
      lostValue: 220,                      // 1 x 220 NO_SHOW
      serviceMix: { 'Skin Consultation': 660 },
    },
  }, null, 2));
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
