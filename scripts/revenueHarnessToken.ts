/** Mints a short-lived OWNER access token for an existing harness tenant. */
import 'dotenv/config';
import { createHmac } from 'node:crypto';
import { fixtureDb as db } from '../server/test/helpers/fixtureDb';

const slug = process.argv[2];
if (!slug) throw new Error('usage: tsx scripts/revenueHarnessToken.ts <tenant-slug>');

const tenant = await db.tenant.findUnique({ where: { slug } });
if (!tenant) throw new Error(`no tenant with slug ${slug}`);
const owner = await db.user.findFirst({ where: { tenantId: tenant.id, role: 'OWNER', active: true } });
if (!owner) throw new Error('no active OWNER for that tenant');

const secret = process.env.JWT_SECRET;
if (!secret) throw new Error('JWT_SECRET missing');
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const iat = Math.floor(Date.now() / 1000);
const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ userId: owner.id, tenantId: tenant.id, role: 'OWNER', type: 'access', iat, exp: iat + 3600 })}`;
console.log(`${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`);
process.exit(0);
