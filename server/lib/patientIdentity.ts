import type { Prisma } from '../generated/prisma/client';

export type PatientIdentity = {
  externalRef?: string | null;
  firstName: string;
  lastName: string;
  dateOfBirth?: Date | null;
  email?: string | null;
  phone?: string | null;
};

// Keep this contract byte-for-byte aligned with the immutable PostgreSQL
// functions introduced in 20260801131000. NFKC is applied before whitespace
// folding so compatibility spaces/characters and full-width digits agree.
const CANONICAL_WHITESPACE = new Set<number>([
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x0085, 0x00a0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008,
  0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
]);
const foldPatientWhitespace = (value: string) => {
  let result = '';
  let separatorPending = false;
  for (const character of value) {
    if (CANONICAL_WHITESPACE.has(character.codePointAt(0)!)) {
      separatorPending = result.length > 0;
    } else {
      if (separatorPending) result += ' ';
      result += character;
      separatorPending = false;
    }
  }
  return result;
};
export const PATIENT_CANONICAL_TEXT_SQL_FUNCTION = 'carecommand_canonical_patient_text';
export const PATIENT_CANONICAL_PHONE_SQL_FUNCTION = 'carecommand_canonical_patient_phone';

export const canonicalPatientText = (value: string) => foldPatientWhitespace(value.normalize('NFKC')).toLowerCase();
export const canonicalPatientPhone = (value?: string | null) => {
  if (value == null) return null;
  const digits = value.normalize('NFKC').replace(/[^0-9]/g, '');
  return digits || null;
};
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
