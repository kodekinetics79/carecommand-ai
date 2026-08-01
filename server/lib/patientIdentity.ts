import type { Prisma } from '../generated/prisma/client';

export type PatientIdentity = {
  externalRef?: string | null;
  firstName: string;
  lastName: string;
  dateOfBirth?: Date | null;
  email?: string | null;
  phone?: string | null;
};

export const canonicalPatientText = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
export const canonicalPatientPhone = (value?: string | null) => value?.replace(/\D/g, '') || null;
const canonicalDate = (value?: Date | null) => value ? value.toISOString().slice(0, 10) : null;

export function patientIdentityKeys(tenantId: string, identity: PatientIdentity): string[] {
  const name = `${canonicalPatientText(identity.firstName)}|${canonicalPatientText(identity.lastName)}`;
  const keys = [
    identity.externalRef ? `external:${canonicalPatientText(identity.externalRef)}` : null,
    identity.email ? `email-name:${canonicalPatientText(identity.email)}|${name}` : null,
    canonicalPatientPhone(identity.phone) ? `phone-name:${canonicalPatientPhone(identity.phone)}|${name}` : null,
    canonicalDate(identity.dateOfBirth) ? `dob-name:${canonicalDate(identity.dateOfBirth)}|${name}` : null,
  ].filter((key): key is string => Boolean(key));
  return [...new Set(keys)].sort().map(key => `patient.identity:${tenantId}:${key}`);
}

export async function lockPatientIdentities(
  tx: Prisma.TransactionClient,
  tenantId: string,
  identities: PatientIdentity[],
): Promise<void> {
  const keys = [...new Set(identities.flatMap(identity => patientIdentityKeys(tenantId, identity)))].sort();
  await tx.$executeRaw`SELECT set_config('lock_timeout', '5000ms', true)`;
  for (const key of keys) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
  }
}

export async function findPatientIdentityCollision(
  tx: Prisma.TransactionClient,
  tenantId: string,
  identity: PatientIdentity,
  excludeId?: string,
): Promise<boolean> {
  const email = identity.email ? canonicalPatientText(identity.email) : null;
  const phone = canonicalPatientPhone(identity.phone);
  const externalRef = identity.externalRef ? canonicalPatientText(identity.externalRef) : null;
  const dob = canonicalDate(identity.dateOfBirth);
  const firstName = canonicalPatientText(identity.firstName);
  const lastName = canonicalPatientText(identity.lastName);
  const rows = await tx.$queryRaw<Array<{ externalRef: string | null; firstName: string; lastName: string; dateOfBirth: Date | null; email: string | null; phone: string | null }>>`
    SELECT "externalRef", "firstName", "lastName", "dateOfBirth", email, phone
    FROM "Patient"
    WHERE "tenantId" = ${tenantId}::uuid
      AND (${excludeId ?? null}::uuid IS NULL OR id <> ${excludeId ?? null}::uuid)
      AND (
        (${externalRef}::text IS NOT NULL AND lower(btrim("externalRef")) = ${externalRef})
        OR (
          "deletedAt" IS NULL AND (
            (${email}::text IS NOT NULL AND lower(btrim(email)) = ${email}
                AND lower(btrim("firstName")) = ${firstName} AND lower(btrim("lastName")) = ${lastName})
            OR (${phone}::text IS NOT NULL AND regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') = ${phone}
                AND lower(btrim("firstName")) = ${firstName} AND lower(btrim("lastName")) = ${lastName})
            OR (${dob}::date IS NOT NULL AND "dateOfBirth" = ${dob}::date
                AND lower(btrim("firstName")) = ${firstName} AND lower(btrim("lastName")) = ${lastName})
          )
        )
      )
    LIMIT 1
  `;
  return rows.length > 0;
}
