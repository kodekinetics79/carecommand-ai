import {
  createCipheriv, createDecipheriv, createHmac, randomBytes,
  scrypt as scryptCallback, scryptSync, timingSafeEqual,
} from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { promisify } from 'node:util';
import { env } from '../config/env';

const scrypt = promisify(scryptCallback);

export function createPasswordHash(password: string) {
  return generatePasswordHash(password);
}

export async function generatePasswordHash(password: string) {
  const salt = randomBytes(16).toString('hex');
  const derived = await scrypt(password, salt, 64) as Buffer;
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash?: string | null) {
  if (!storedHash) return false;
  const [scheme, salt, derivedHex] = storedHash.split('$');
  if (scheme !== 'scrypt' || !salt || !derivedHex) return false;
  const expected = Buffer.from(derivedHex, 'hex');
  const actual = await scrypt(password, salt, expected.length) as Buffer;
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export interface RefreshTokenFamily { tenantId: string; userId: string; familyId: string }

function signRefreshPayload(payload: string) {
  return createHmac('sha256', env.JWT_REFRESH_SECRET).update(`refresh-family:${payload}`).digest('base64url');
}

// The signed prefix lets an already-rotated token still be traced to its account
// and sign-in, which the stored hash alone cannot do once it has been replaced.
export function createRefreshToken({ tenantId, userId, familyId }: RefreshTokenFamily) {
  const payload = `v2.${tenantId}.${userId}.${familyId}.${randomBytes(48).toString('base64url')}`;
  return `${payload}.${signRefreshPayload(payload)}`;
}

export function readRefreshTokenFamily(token: string): RefreshTokenFamily | null {
  const parts = token.split('.');
  if (parts.length !== 6 || parts[0] !== 'v2') return null;
  const [, tenantId, userId, familyId, , signature] = parts;
  const expected = Buffer.from(signRefreshPayload(parts.slice(0, 5).join('.')));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  return { tenantId, userId, familyId };
}

export function createCsrfToken() {
  return randomBytes(24).toString('base64url');
}

export function hashRefreshToken(token: string) {
  return createHmac('sha256', env.JWT_REFRESH_SECRET).update(token).digest('hex');
}

// --- Tenant network allow-list ---------------------------------------------
function parseIpRange(entry: string) {
  const [address, prefixText, ...rest] = entry.trim().split('/');
  const version = isIP(address);
  if (!version || rest.length > 0) return null;
  const bits = version === 4 ? 32 : 128;
  if (prefixText !== undefined && !/^\d{1,3}$/.test(prefixText)) return null;
  const prefix = prefixText === undefined ? bits : Number(prefixText);
  return prefix <= bits ? { address, prefix, type: version === 4 ? 'ipv4' as const : 'ipv6' as const } : null;
}

export function isIpRange(entry: string) {
  return parseIpRange(entry) !== null;
}

/**
 * Whether an address may use a workspace. No entries means no restriction. A
 * list with no usable entry admits nobody, rather than quietly meaning "anyone".
 */
export function isIpAllowed(ip: string, ranges: string[]) {
  if (ranges.length === 0) return true;
  const list = new BlockList();
  for (const range of ranges.map(parseIpRange)) {
    if (range) list.addSubnet(range.address, range.prefix, range.type);
  }
  const version = isIP(ip);
  return version !== 0 && list.check(ip, version === 4 ? 'ipv4' : 'ipv6');
}

export const NETWORK_NOT_ALLOWED_MESSAGE = 'Access to this workspace is not allowed from your network. Contact your administrator.';

// --- Password policy -------------------------------------------------------
export interface PasswordPolicyResult { ok: boolean; message?: string }

/**
 * Validate a password against the configured minimum length (and room for
 * stronger rules later). Returns a safe, non-sensitive message on failure.
 */
export function validatePassword(password: string, minLength = env.PASSWORD_MIN_LENGTH): PasswordPolicyResult {
  if (typeof password !== 'string' || password.length < minLength) {
    return { ok: false, message: `Password must be at least ${minLength} characters.` };
  }
  if (password.length > 200) {
    return { ok: false, message: 'Password is too long.' };
  }
  return { ok: true };
}

// --- Single-use, hashed-at-rest reset tokens -------------------------------
/** A high-entropy reset token (returned to the user once; never stored raw). */
export function createResetToken() {
  return randomBytes(32).toString('base64url');
}
/** HMAC of a reset token for storage/lookup — the raw token is never persisted. */
export function hashResetToken(token: string) {
  return createHmac('sha256', env.JWT_SECRET).update(`reset:${token}`).digest('hex');
}

// --- AES-256-GCM secret encryption (for MFA secrets at rest) ---------------
// Key: dedicated AUTH_ENCRYPTION_KEY if provided, else derived from JWT_SECRET.
// Stored format: gcm$<iv hex>$<authTag hex>$<ciphertext hex>.
//
// Derived ON FIRST USE, not at import. `scryptSync` is a deliberately slow KDF
// and it THROWS when handed undefined, so deriving at module scope made merely
// importing this file expensive and, in any process whose env carries neither
// key, fatal. That reached well beyond the code that encrypts anything: the
// reconciliation worker imports `retell` for one API call, `retell` imports
// `providerCredentials`, and that imported this — so the worker could not boot
// because of a key it never uses. A module should not fail to load over
// configuration it may never touch.
//
// Memoised, so the cost is still paid exactly once per process.
let encryptionKeyCache: Buffer | null = null;
function encryptionKey(): Buffer {
  if (encryptionKeyCache) return encryptionKeyCache;
  // `??`, not `||`, and the guard matches it: an explicitly empty
  // AUTH_ENCRYPTION_KEY derived a usable key before this change and must keep
  // doing so. Moving derivation later must not quietly move the boundary of
  // what counts as configured.
  const material = env.AUTH_ENCRYPTION_KEY ?? env.JWT_SECRET;
  if (material === undefined || material === null) {
    throw new Error('security: AUTH_ENCRYPTION_KEY or JWT_SECRET is required to encrypt or decrypt secrets');
  }
  encryptionKeyCache = scryptSync(material, 'carecommand-auth-enc', 32);
  return encryptionKeyCache;
}

export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `gcm$${iv.toString('hex')}$${tag.toString('hex')}$${ciphertext.toString('hex')}`;
}

export function decryptSecret(stored: string): string | null {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'gcm') return null;
  try {
    const [, ivHex, tagHex, dataHex] = parts;
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** Constant-time string compare for non-hash equality checks. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * One quoted CSV field. A leading = + - @ tab or CR makes a spreadsheet treat
 * the cell as a formula, so those are prefixed with an apostrophe.
 */
export function csvCell(value: unknown): string {
  const text = value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
  const inert = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${inert.replaceAll('"', '""')}"`;
}
