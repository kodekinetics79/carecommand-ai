import { PrismaClient } from '../generated/prisma/client';
import { env } from '../config/env';
import { createPrismaPgAdapter } from './prismaPgAdapter';

let client: PrismaClient | null = null;
let postureVerified: Promise<void> | null = null;

function probeClient(): PrismaClient {
  if (!env.PROVIDER_PROBE_DATABASE_URL) throw new Error('PROVIDER_PROBE_WRITER_NOT_CONFIGURED');
  client ??= new PrismaClient({ adapter: createPrismaPgAdapter(env.PROVIDER_PROBE_DATABASE_URL) });
  return client;
}

export async function assertProviderProbeDatabaseRole(): Promise<void> {
  const db = probeClient();
  postureVerified ??= (async () => {
    const rows = await db.$queryRaw<Array<{
      current_user: string; session_user: string; rolsuper: boolean; rolbypassrls: boolean;
      rolcreatedb: boolean; rolcreaterole: boolean; rolreplication: boolean; rolinherit: boolean;
      owns_database: bigint; owns_public_schema: bigint; owns_public_relations: bigint; owns_public_routines: bigint;
      inbound_members: bigint; outbound_memberships: bigint; attestation_table_dml: boolean; generic_log_dml: boolean; function_execute: boolean;
      probe_schema_create: boolean; public_schema_create: boolean;
    }>>`
      SELECT current_user, session_user, r.rolsuper, r.rolbypassrls, r.rolcreatedb,
             r.rolcreaterole, r.rolreplication, r.rolinherit,
             (SELECT count(*) FROM pg_database d WHERE d.datname=current_database() AND d.datdba=r.oid) AS owns_database,
             (SELECT count(*) FROM pg_namespace n WHERE n.nspname='public' AND n.nspowner=r.oid) AS owns_public_schema,
             (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
               WHERE n.nspname='public' AND c.relowner=r.oid) AS owns_public_relations,
             (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
               WHERE n.nspname='public' AND p.proowner=r.oid) AS owns_public_routines,
             (SELECT count(*) FROM pg_auth_members m WHERE m.roleid=r.oid) AS inbound_members,
             (SELECT count(*) FROM pg_auth_members m WHERE m.member=r.oid) AS outbound_memberships,
             (has_table_privilege(current_user,'public."IntegrationVerificationAttestation"','INSERT')
               OR has_table_privilege(current_user,'public."IntegrationVerificationAttestation"','UPDATE')
               OR has_table_privilege(current_user,'public."IntegrationVerificationAttestation"','DELETE')) AS attestation_table_dml,
             (has_table_privilege(current_user,'public."IntegrationRunLog"','INSERT')
               OR has_table_privilege(current_user,'public."IntegrationRunLog"','UPDATE')
               OR has_table_privilege(current_user,'public."IntegrationRunLog"','DELETE')) AS generic_log_dml,
             has_function_privilege(current_user,'public.app_record_provider_probe_attestation(uuid,uuid,text,text,text,uuid,boolean,boolean,text)','EXECUTE') AS function_execute,
             has_schema_privilege(current_user,'public','CREATE') AS probe_schema_create,
             EXISTS (
               SELECT 1 FROM pg_namespace n, LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) acl
               WHERE n.nspname='public' AND acl.grantee=0 AND acl.privilege_type='CREATE'
             ) AS public_schema_create
      FROM pg_roles r WHERE r.rolname=current_user
    `;
    const role = rows[0];
    if (!role || role.current_user !== 'app_provider_probe' || role.session_user !== 'app_provider_probe'
      || role.rolsuper || role.rolbypassrls || role.rolcreatedb || role.rolcreaterole || role.rolreplication || role.rolinherit
      || role.owns_database !== 0n || role.owns_public_schema !== 0n || role.owns_public_relations !== 0n
      || role.owns_public_routines !== 0n || role.inbound_members !== 0n || role.outbound_memberships !== 0n
      || role.attestation_table_dml || role.generic_log_dml || !role.function_execute
      || role.probe_schema_create || role.public_schema_create) {
      throw new Error('PROVIDER_PROBE_DATABASE_ROLE_UNSAFE');
    }
  })();
  return postureVerified;
}

export async function recordProviderProbeAttestation(input: {
  tenantId: string; branchId?: string | null; provider: string; providerMode: 'sandbox' | 'live';
  status: 'pending' | 'success' | 'error'; pendingAttestationId?: string | null;
  providerContacted: boolean; verified: boolean; configurationFingerprint: string;
}): Promise<string> {
  await assertProviderProbeDatabaseRole();
  const rows = await probeClient().$queryRaw<Array<{ id: string }>>`
    SELECT app_record_provider_probe_attestation(
      ${input.tenantId}::uuid, ${input.branchId ?? null}::uuid, ${input.provider}, ${input.providerMode},
      ${input.status}, ${input.pendingAttestationId ?? null}::uuid,
      ${input.providerContacted}, ${input.verified}, ${input.configurationFingerprint}
    ) AS id
  `;
  if (!rows[0]?.id) throw new Error('PROVIDER_PROBE_ATTESTATION_NOT_RECORDED');
  return rows[0].id;
}

/** Idempotent process-lifecycle close for the dedicated probe pool. */
export async function disconnectProviderProbeDb(): Promise<void> {
  const activeClient = client;
  client = null;
  postureVerified = null;
  if (activeClient) await activeClient.$disconnect();
}

export const disconnectProviderProbeDbForTest = disconnectProviderProbeDb;
