import type { Prisma } from '../generated/prisma/client';

export type LockedAppointmentPaymentState = {
  id: string;
  tenantId: string;
  branchId: string;
  patientId: string | null;
  status: string;
  deletedAt: Date | null;
};

/**
 * One transaction-scoped serialization boundary for every operation that can
 * create, preserve, replace, or revoke appointment payment authority.
 */
export async function acquireAppointmentPaymentAuthorityFence(
  tx: Prisma.TransactionClient,
  tenantId: string,
  appointmentId: string,
): Promise<void> {
  const key = `appointment-payment-authority:${tenantId}:${appointmentId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

export async function lockAppointmentPaymentState(
  tx: Prisma.TransactionClient,
  tenantId: string,
  appointmentId: string,
): Promise<LockedAppointmentPaymentState | null> {
  await acquireAppointmentPaymentAuthorityFence(tx, tenantId, appointmentId);
  const rows = await tx.$queryRaw<LockedAppointmentPaymentState[]>`
    SELECT id, "tenantId", "branchId", "patientId", status, "deletedAt"
    FROM "Appointment"
    WHERE id = ${appointmentId}::uuid AND "tenantId" = ${tenantId}::uuid
    FOR UPDATE
  `;
  return rows[0] ?? null;
}

export function appointmentCanHoldPaymentAuthority(
  appointment: LockedAppointmentPaymentState | null,
): appointment is LockedAppointmentPaymentState {
  return Boolean(appointment && !appointment.deletedAt && appointment.status !== 'CANCELED');
}
