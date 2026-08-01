import type { Prisma } from '../generated/prisma/client';

export type PatientIdentity = {
  externalRef?: string | null;
  firstName: string;
  lastName: string;
  dateOfBirth?: Date | null;
  email?: string | null;
  phone?: string | null;
};

export const PATIENT_CANONICAL_TEXT_SQL_FUNCTION = 'carecommand_canonical_patient_text';
export const PATIENT_CANONICAL_PHONE_SQL_FUNCTION = 'carecommand_canonical_patient_phone';

const canonicalDate = (value?: Date | null) => value ? value.toISOString().slice(0, 10) : null;

type CanonicalPatientIdentity = {
  externalRef: string | null;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string | null;
  dateOfBirth: string | null;
};

/** PostgreSQL is the sole canonicalization authority for locks and indexes. */
export async function canonicalPatientIdentity(
  tx: Prisma.TransactionClient,
  identity: PatientIdentity,
): Promise<CanonicalPatientIdentity> {
  const rows = await tx.$queryRaw<Array<Omit<CanonicalPatientIdentity, 'dateOfBirth'>>>`SELECT
    carecommand_canonical_patient_text(${identity.externalRef ?? null}::text) AS "externalRef",
    carecommand_canonical_patient_text(${identity.firstName}::text) AS "firstName",
    carecommand_canonical_patient_text(${identity.lastName}::text) AS "lastName",
    carecommand_canonical_patient_text(${identity.email ?? null}::text) AS email,
    carecommand_canonical_patient_phone(${identity.phone ?? null}::text) AS phone`;
  const canonical = rows[0];
  if (!canonical) throw new Error('patient_identity_canonicalization_failed');
  return { ...canonical, dateOfBirth: canonicalDate(identity.dateOfBirth) };
}

function keysFromCanonicalIdentity(tenantId: string, identity: CanonicalPatientIdentity): string[] {
  const name = `${identity.firstName}|${identity.lastName}`;
  const keys = [
    identity.externalRef ? `external:${identity.externalRef}` : null,
    identity.email ? `email-name:${identity.email}|${name}` : null,
    identity.phone ? `phone-name:${identity.phone}|${name}` : null,
    identity.dateOfBirth ? `dob-name:${identity.dateOfBirth}|${name}` : null,
  ].filter((key): key is string => Boolean(key));
  return [...new Set(keys)].sort().map(key => `patient.identity:${tenantId}:${key}`);
}

export async function patientIdentityKeys(
  tx: Prisma.TransactionClient,
  tenantId: string,
  identity: PatientIdentity,
): Promise<string[]> {
  return keysFromCanonicalIdentity(tenantId, await canonicalPatientIdentity(tx, identity));
}

export async function lockPatientIdentities(
  tx: Prisma.TransactionClient,
  tenantId: string,
  identities: PatientIdentity[],
): Promise<void> {
  const keys: string[] = [];
  for (const identity of identities) keys.push(...await patientIdentityKeys(tx, tenantId, identity));
  const orderedKeys = [...new Set(keys)].sort();
  await tx.$executeRaw`SELECT set_config('lock_timeout', '5000ms', true)`;
  for (const key of orderedKeys) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
  }
}

export async function findPatientIdentityCollision(
  tx: Prisma.TransactionClient,
  tenantId: string,
  identity: PatientIdentity,
  excludeId?: string,
): Promise<boolean> {
  const canonical = await canonicalPatientIdentity(tx, identity);
  const { email, phone, externalRef, firstName, lastName } = canonical;
  const dob = canonical.dateOfBirth;
  const rows = await tx.$queryRaw<Array<{ externalRef: string | null; firstName: string; lastName: string; dateOfBirth: Date | null; email: string | null; phone: string | null }>>`
    SELECT "externalRef", "firstName", "lastName", "dateOfBirth", email, phone
    FROM "Patient"
    WHERE "tenantId" = ${tenantId}::uuid
      AND (${excludeId ?? null}::uuid IS NULL OR id <> ${excludeId ?? null}::uuid)
      AND (
        (${externalRef}::text IS NOT NULL AND carecommand_canonical_patient_text("externalRef") = ${externalRef})
        OR (
          "deletedAt" IS NULL AND (
            (${email}::text IS NOT NULL AND carecommand_canonical_patient_text(email) = ${email}
                AND carecommand_canonical_patient_text("firstName") = ${firstName} AND carecommand_canonical_patient_text("lastName") = ${lastName})
            OR (${phone}::text IS NOT NULL AND carecommand_canonical_patient_phone(phone) = ${phone}
                AND carecommand_canonical_patient_text("firstName") = ${firstName} AND carecommand_canonical_patient_text("lastName") = ${lastName})
            OR (${dob}::date IS NOT NULL AND "dateOfBirth" = ${dob}::date
                AND carecommand_canonical_patient_text("firstName") = ${firstName} AND carecommand_canonical_patient_text("lastName") = ${lastName})
          )
        )
      )
    LIMIT 1
  `;
  return rows.length > 0;
}
