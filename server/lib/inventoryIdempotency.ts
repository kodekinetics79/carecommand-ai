import { createHmac, timingSafeEqual } from 'node:crypto';

export type InventoryKey = { version: string; secret: Buffer };

const VERSION = /^v[1-9][0-9]{0,5}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;

export function parseInventoryKeyring(raw: string | undefined, activeVersion?: string): InventoryKey[] {
  if (!raw) return [];
  if (raw !== raw.trim()) throw new Error('Inventory idempotency keyring must not contain surrounding whitespace');
  const entries = raw.split(',');
  if (entries.length > 4) throw new Error('Inventory idempotency keyring supports at most four versions');
  if (!activeVersion || !VERSION.test(activeVersion)) throw new Error('INVENTORY_IDEMPOTENCY_ACTIVE_VERSION must name one vN key');
  const versions = new Set<string>();
  const secrets = new Set<string>();
  const parsed = entries.map((part): InventoryKey => {
    if (part !== part.trim()) throw new Error('Inventory idempotency keyring entries must not contain whitespace');
    const [version, encoded, ...extra] = part.split(':');
    if (!VERSION.test(version ?? '') || !KEY.test(encoded ?? '') || extra.length) {
      throw new Error('INVENTORY_IDEMPOTENCY_KEYRING must use vN:<base64url-secret> entries');
    }
    const secret = Buffer.from(encoded, 'base64url');
    if (secret.length !== 32) throw new Error('Inventory idempotency keys must contain exactly 256 bits');
    if (secret.toString('base64url') !== encoded) throw new Error('Inventory idempotency keys must use canonical unpadded base64url');
    if (new Set(secret).size < 16) throw new Error('Inventory idempotency keys must be generated from high-entropy random bytes');
    if (versions.has(version) || secrets.has(encoded)) throw new Error('Inventory idempotency key versions and secrets must be unique');
    versions.add(version);
    secrets.add(encoded);
    return { version, secret };
  });
  const active = parsed.find(key => key.version === activeVersion);
  if (!active) throw new Error('INVENTORY_IDEMPOTENCY_ACTIVE_VERSION is absent from the keyring');
  return [active, ...parsed.filter(key => key !== active)];
}

export function isHighEntropyIdempotencyKey(value: string): boolean {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) return true;
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === 32 && decoded.toString('base64url') === value;
}

function hmac(key: InventoryKey, domain: string, parts: string[]): string {
  const mac = createHmac('sha256', key.secret);
  mac.update(`carecommand.inventory.${domain}.v1\0`);
  for (const part of parts) mac.update(part).update('\0');
  return mac.digest('hex');
}

export function inventoryKeyDigest(key: InventoryKey, tenantId: string, branchId: string, rawKey: string): string {
  return hmac(key, 'key', [tenantId, branchId, rawKey]);
}

export function inventoryRequestDigest(key: InventoryKey, tenantId: string, branchId: string, canonicalRequest: string): string {
  return hmac(key, 'request', [tenantId, branchId, canonicalRequest]);
}

export function inventoryEvidenceDigest(key: InventoryKey, tenantId: string, branchId: string, opaqueEvidenceCode: string): string {
  return hmac(key, 'legacy-evidence', [tenantId, branchId, opaqueEvidenceCode]);
}

export function digestMatches(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
