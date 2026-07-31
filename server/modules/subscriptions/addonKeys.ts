import type { Prisma, PrismaClient, SubscriptionAddon } from '../../generated/prisma/client';

type SubscriptionCatalogClient = PrismaClient | Prisma.TransactionClient;

export class InvalidSubscriptionAddonKeysError extends Error {
  readonly code: 'duplicate_addon_keys' | 'unknown_addon';
  readonly addonKeys: string[];

  constructor(code: 'duplicate_addon_keys' | 'unknown_addon', addonKeys: string[]) {
    const description = code === 'duplicate_addon_keys' ? 'Duplicate add-on keys' : 'Unknown or inactive add-on keys';
    super(`${description}: ${addonKeys.join(', ')}`);
    this.name = 'InvalidSubscriptionAddonKeysError';
    this.code = code;
    this.addonKeys = addonKeys;
  }
}

/**
 * Canonicalize an add-on selection for storage, comparison, response payloads,
 * and audit evidence. Duplicates are rejected instead of silently changing the
 * caller's requested commercial selection.
 */
export function normalizeSubscriptionAddonKeys(addonKeys: string[]): string[] {
  const normalized = addonKeys.map(key => key.trim());
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const key of normalized) {
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  if (duplicates.size > 0) {
    throw new InvalidSubscriptionAddonKeysError('duplicate_addon_keys', [...duplicates].sort());
  }
  return normalized.sort();
}

/** Resolve an exact set of normalized keys against the currently active catalog. */
export async function resolveActiveSubscriptionAddons(
  addonKeys: string[],
  client: SubscriptionCatalogClient,
): Promise<{ addonKeys: string[]; addons: SubscriptionAddon[] }> {
  const normalizedKeys = normalizeSubscriptionAddonKeys(addonKeys);
  if (normalizedKeys.length === 0) return { addonKeys: [], addons: [] };

  const addons = await client.subscriptionAddon.findMany({
    where: { key: { in: normalizedKeys }, active: true },
    orderBy: { key: 'asc' },
  });
  const activeKeys = new Set(addons.map(addon => addon.key));
  const invalidKeys = normalizedKeys.filter(key => !activeKeys.has(key));
  if (invalidKeys.length > 0) {
    throw new InvalidSubscriptionAddonKeysError('unknown_addon', invalidKeys);
  }
  return { addonKeys: normalizedKeys, addons };
}
