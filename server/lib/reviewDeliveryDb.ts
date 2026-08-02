import { PrismaClient, type Prisma } from '../generated/prisma/client';
import { env } from '../config/env';
import { createPrismaPgAdapter } from './prismaPgAdapter';
import { assertReviewRolePosture, type ReviewDbKind, type ReviewRolePosture } from './reviewDeliveryRolePosture';

const clients = new Map<ReviewDbKind, PrismaClient>();
let disconnecting: Promise<void> | null = null;

function clientFor(kind: ReviewDbKind): PrismaClient {
  const existing = clients.get(kind);
  if (existing) return existing;
  const url = kind === 'worker' ? env.WORKER_DATABASE_URL : env.WEBHOOK_DATABASE_URL;
  // Development fallback fails closed at the database role-posture assertion.
  // Pilot/enterprise configuration validation requires both dedicated URLs.
  const client = new PrismaClient({ adapter: createPrismaPgAdapter(url ?? env.DATABASE_URL) });
  clients.set(kind, client);
  return client;
}

async function applyReviewRoleContext(
  tx: Prisma.TransactionClient,
  tenantId: string,
  kind: ReviewDbKind,
): Promise<void> {
  const expected = kind === 'worker' ? 'app_worker' : 'app_webhook';
  const other = kind === 'worker' ? 'app_webhook' : 'app_worker';
  const actor = kind === 'worker' ? 'worker:review-request-delivery' : 'webhook:twilio-review-delivery';
  const actorRole = kind === 'worker' ? 'WORKER' : 'WEBHOOK';
  await tx.$executeRaw`
    SELECT set_config('app.current_tenant_id',${tenantId},true),
      set_config('app.current_actor_id',${actor},true),
      set_config('app.current_actor_role',${actorRole},true),
      set_config('app.current_context_source',${kind},true),
      set_config('app.current_request_id','',true),
      set_config('app.current_correlation_id','',true),
      set_config('app.current_support_reason','',true),
      set_config('app.current_support_expires_at','',true),
      set_config('app.current_support_session_id','',true)`;
  const rows = await tx.$queryRaw<ReviewRolePosture[]>`
    SELECT current_user AS "currentPrincipal",session_user AS "sessionPrincipal",
      r.rolcanlogin AS "canLogin",r.rolsuper AS superuser,r.rolbypassrls AS "bypassRls",
      r.rolcreatedb AS "createDb",r.rolcreaterole AS "createRole",r.rolreplication AS replication,
      r.rolinherit AS "inheritsPrivileges",
      pg_has_role(current_user,${expected},'member') AS "expectedMember",
      pg_has_role(current_user,'app_rls','member') AS "appRlsMember",
      pg_has_role(current_user,${other},'member') AS "crossMember",
      pg_get_userbyid(n.nspowner)=current_user AS "ownsPublicSchema",
      EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace cn ON cn.oid=c.relnamespace
        WHERE cn.nspname='public' AND pg_get_userbyid(c.relowner)=current_user) AS "ownsPublicRelation",
      pg_get_userbyid(d.datdba)=current_user AS "ownsCurrentDatabase",
      EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace pn ON pn.oid=p.pronamespace
        WHERE pn.nspname='public' AND pg_get_userbyid(p.proowner)=current_user) AS "ownsPublicRoutine",
      (SELECT count(*)::int FROM pg_auth_members m WHERE m.member=r.oid) AS "outboundMemberships",
      (SELECT count(*)::int FROM pg_auth_members m JOIN pg_roles parent ON parent.oid=m.roleid
        WHERE m.member=r.oid AND parent.rolname=${expected}) AS "expectedOutboundMemberships",
      COALESCE((SELECT bool_and(m.inherit_option) FROM pg_auth_members m JOIN pg_roles parent ON parent.oid=m.roleid
        WHERE m.member=r.oid AND parent.rolname=${expected}),false) AS "expectedMembershipInherit",
      COALESCE((SELECT bool_or(m.set_option) FROM pg_auth_members m JOIN pg_roles parent ON parent.oid=m.roleid
        WHERE m.member=r.oid AND parent.rolname=${expected}),true) AS "expectedMembershipSet",
      (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid=r.oid) AS "inboundMembers"
    FROM pg_roles r JOIN pg_namespace n ON n.nspname='public' JOIN pg_database d ON d.datname=current_database()
    WHERE r.rolname=current_user`;
  assertReviewRolePosture(rows[0], kind);
}

async function runWithReviewContext<T>(
  kind: ReviewDbKind,
  tenantId: string,
  callback: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return clientFor(kind).$transaction(async tx => {
    await applyReviewRoleContext(tx, tenantId, kind);
    return callback(tx);
  }, { maxWait: 5_000, timeout: 12_000 });
}

export const runWithReviewWorkerContext = <T>(tenantId: string, callback: (tx: Prisma.TransactionClient) => Promise<T>) =>
  runWithReviewContext('worker', tenantId, callback);

export const runWithReviewWebhookContext = <T>(tenantId: string, callback: (tx: Prisma.TransactionClient) => Promise<T>) =>
  runWithReviewContext('webhook', tenantId, callback);

export async function disconnectReviewDeliveryDatabases(): Promise<void> {
  if (disconnecting) return disconnecting;
  disconnecting = (async () => {
    const active = [...clients.values()];
    clients.clear();
    await Promise.all(active.map(client => client.$disconnect()));
  })();
  try { await disconnecting; } finally { disconnecting = null; }
}
