import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from './db';
import { FEATURE_KEYS, ENTITLED_STATUSES } from '../modules/subscriptions/catalog';
import type { Prisma, PrismaClient } from '../generated/prisma/client';

// ===========================================================================
// Tenant feature entitlements. Resolves a tenant's plan + active add-ons into
// TenantFeatureEntitlement rows for fast guard lookups, and provides the
// backend feature guard. Every query is scoped by tenantId (these tables are
// RLS-ready but not RLS-enabled yet).
// ===========================================================================

export interface ResolvedEntitlement { featureKey: string; enabled: boolean; source: string; limitValue: number | null }

/** Recompute and persist a tenant's entitlements from its subscription + add-ons. */
export async function recomputeEntitlements(
  tenantId: string,
  client: PrismaClient | Prisma.TransactionClient = db,
): Promise<ResolvedEntitlement[]> {
  const subscription = await client.tenantSubscription.findUnique({
    where: { tenantId },
    include: { plan: { include: { features: true } }, addons: { where: { active: true }, include: { addon: true } } },
  });

  const resolved = new Map<string, ResolvedEntitlement>();
  const entitled = subscription && ENTITLED_STATUSES.includes(subscription.status);
  if (subscription && entitled) {
    for (const feature of subscription.plan.features) {
      if (feature.included) resolved.set(feature.featureKey, { featureKey: feature.featureKey, enabled: true, source: 'plan', limitValue: feature.limitValue });
    }
    for (const tenantAddon of subscription.addons) {
      const featureKey = tenantAddon.addon.featureKey;
      if (!featureKey) continue;
      const existing = resolved.get(featureKey);
      // Extra Location add-ons raise the multi_location limit; other add-ons
      // simply enable their feature.
      const isLocationBump = tenantAddon.addon.key === 'extra_location';
      const limitValue = isLocationBump
        ? (existing?.limitValue ?? 0) + tenantAddon.quantity
        : existing?.limitValue ?? null;
      resolved.set(featureKey, { featureKey, enabled: true, source: existing?.source ?? 'addon', limitValue });
    }
  }

  const rows: ResolvedEntitlement[] = [];
  for (const key of FEATURE_KEYS) {
    const ent = resolved.get(key) ?? { featureKey: key, enabled: false, source: 'plan', limitValue: null };
    await client.tenantFeatureEntitlement.upsert({
      where: { tenantId_featureKey: { tenantId, featureKey: key } },
      update: { enabled: ent.enabled, source: ent.source, limitValue: ent.limitValue },
      create: { tenantId, featureKey: key, enabled: ent.enabled, source: ent.source, limitValue: ent.limitValue },
    });
    rows.push(ent);
  }
  return rows;
}

/** Fast entitlement check for a single feature. */
export async function isFeatureEnabled(
  tenantId: string,
  featureKey: string,
  client: PrismaClient | Prisma.TransactionClient = db,
): Promise<boolean> {
  const ent = await client.tenantFeatureEntitlement.findUnique({ where: { tenantId_featureKey: { tenantId, featureKey } } });
  return Boolean(ent?.enabled);
}

/**
 * Backend feature guard preHandler. Returns a 403 `feature_locked` response when
 * the tenant's plan/add-ons do not include the feature — enforcement is at the
 * API, never frontend-only.
 */
export function requireFeature(featureKey: string) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await isFeatureEnabled(request.auth.tenantId, featureKey))) {
      return reply.code(403).send({
        error: 'feature_locked',
        feature: featureKey,
        message: `This feature (${featureKey}) is not included in your current plan. Upgrade your plan or add the add-on to enable it.`,
      });
    }
  };
}

export interface LocationAllowance {
  /** Locations this tenant may have in total. */
  limit: number;
  /** Locations it already has. */
  used: number;
  allowed: boolean;
  /** Why, in words a clinic administrator can act on. */
  reason: string;
}

/**
 * How many clinic locations a tenant may operate.
 *
 * The `multi_location` feature carries a limitValue (Growth 2, Command 5,
 * Enterprise unlimited) and an "Extra Location" add-on that increments it — and
 * until now NOTHING read either. A Starter tenant could create unlimited
 * locations while the Subscription page showed the feature padlocked and told
 * the customer in writing that "feature access is enforced by the backend, not
 * just the UI". That sentence is on the page where we ask for money.
 *
 * Semantics: every tenant may operate ONE location without the feature —
 * `multi_location` governs the second and beyond, so enforcing it can never
 * strand a single-site clinic.
 */
export async function resolveLocationAllowance(
  tenantId: string,
  client: PrismaClient | Prisma.TransactionClient = db,
): Promise<LocationAllowance> {
  const [entitlement, used] = await Promise.all([
    client.tenantFeatureEntitlement.findUnique({
      where: { tenantId_featureKey: { tenantId, featureKey: 'multi_location' } },
    }),
    client.branch.count({ where: { tenantId } }),
  ]);

  // Not entitled: a single location, which is what a Starter clinic buys.
  if (!entitlement?.enabled) {
    return {
      limit: 1, used, allowed: used < 1,
      reason: used < 1
        ? 'Your plan includes one location.'
        : 'Your plan includes one location. Additional locations need a plan that includes Multi-Location, or an Extra Location add-on.',
    };
  }

  // Entitled with no limit recorded: unlimited (Enterprise).
  if (entitlement.limitValue === null) {
    return { limit: Number.POSITIVE_INFINITY, used, allowed: true, reason: 'Your plan includes unlimited locations.' };
  }

  const limit = entitlement.limitValue;
  return {
    limit, used, allowed: used < limit,
    reason: used < limit
      ? `Your plan includes ${limit} locations; ${used} in use.`
      : `Your plan includes ${limit} locations and all ${used} are in use. Add an Extra Location add-on or move to a higher plan.`,
  };
}
