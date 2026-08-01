import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const FORBIDDEN_ENV_KEY = /(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY|WEBHOOK_SECRET|CLIENT_SECRET|TRANSACTION_KEY|SMTP_PASS|PRIVATE_KEY|NPM_TOKEN)$/;
const ALLOWED_LOCAL_SECRET_KEYS = new Set(['JWT_SECRET', 'JWT_REFRESH_SECRET']);
type FetchHandler = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class RehearsalExternalNetworkBlockedError extends Error {
  constructor(readonly transport: string, readonly target: string) {
    super(`External network blocked by backend control rehearsal fence (${transport})`);
    this.name = 'RehearsalExternalNetworkBlockedError';
  }
}

export const receptionistBackendControlNetworkEvidence = {
  forbiddenEnvironmentKeys: Object.keys(process.env)
    .filter(key => FORBIDDEN_ENV_KEY.test(key) && !ALLOWED_LOCAL_SECRET_KEYS.has(key))
    .sort(),
  blockedTransports: new Set<string>(),
  mockedProviderFetches: 0,
};

export function assertReceptionistBackendControlEnvironmentSanitized(stage: string): void {
  const forbidden = Object.keys(process.env)
    .filter(key => FORBIDDEN_ENV_KEY.test(key) && !ALLOWED_LOCAL_SECRET_KEYS.has(key))
    .sort();
  if (forbidden.length) {
    throw new Error(`Sanitized rehearsal process received forbidden secret environment keys after ${stage}: ${forbidden.join(',')}`);
  }
}
assertReceptionistBackendControlEnvironmentSanitized('network-fence preload');

function hostnameFromTarget(target: unknown): string {
  if (target instanceof URL) return target.hostname;
  if (typeof target === 'string') {
    try { return new URL(target).hostname; } catch { return target; }
  }
  if (target && typeof target === 'object') {
    const options = target as { hostname?: string; host?: string; href?: string };
    if (options.href) return hostnameFromTarget(options.href);
    return options.hostname ?? options.host ?? 'localhost';
  }
  return 'localhost';
}

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function block(transport: string, target: unknown): never {
  receptionistBackendControlNetworkEvidence.blockedTransports.add(transport);
  throw new RehearsalExternalNetworkBlockedError(transport, hostnameFromTarget(target));
}

let providerFetchHandler: FetchHandler | null = null;

export function setReceptionistBackendControlProviderFetchHandler(handler: FetchHandler | null): void {
  providerFetchHandler = handler;
}

const fencedFetch: typeof fetch = async (input, init) => {
  const hostname = hostnameFromTarget(input);
  if (hostname === 'synthetic-provider.invalid' && providerFetchHandler) {
    receptionistBackendControlNetworkEvidence.mockedProviderFetches += 1;
    return providerFetchHandler(input, init);
  }
  return block('fetch', input);
};
Object.defineProperty(globalThis, 'fetch', { value: fencedFetch, writable: false, configurable: false });

const originalHttpRequest = http.request.bind(http);
const originalHttpsRequest = https.request.bind(https);
const originalNetConnect = net.connect.bind(net);
const originalNetCreateConnection = net.createConnection.bind(net);
const originalTlsConnect = tls.connect.bind(tls);
const originalDnsLookup = dns.lookup.bind(dns);
let fencedUndiciAttempt: (() => unknown) | null = null;

function hostFromSocketArgs(args: unknown[]): string {
  const first = args[0];
  if (first && typeof first === 'object') return hostnameFromTarget(first);
  if (typeof first === 'number') return typeof args[1] === 'string' ? args[1] : 'localhost';
  // A string first argument is a local Unix-domain socket path.
  return 'localhost';
}

(http as unknown as { request: (...args: unknown[]) => unknown }).request = (...args: unknown[]) => (
  isLoopbackHost(hostnameFromTarget(args[0])) ? originalHttpRequest(...args as Parameters<typeof http.request>) : block('http', args[0])
);
(http as unknown as { get: (...args: unknown[]) => unknown }).get = (...args: unknown[]) => {
  const request = (http as unknown as { request: (...values: unknown[]) => ReturnType<typeof http.request> }).request(...args);
  request.end();
  return request;
};
(https as unknown as { request: (...args: unknown[]) => unknown }).request = (...args: unknown[]) => (
  isLoopbackHost(hostnameFromTarget(args[0])) ? originalHttpsRequest(...args as Parameters<typeof https.request>) : block('https', args[0])
);
(https as unknown as { get: (...args: unknown[]) => unknown }).get = (...args: unknown[]) => {
  const request = (https as unknown as { request: (...values: unknown[]) => ReturnType<typeof https.request> }).request(...args);
  request.end();
  return request;
};
(net as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => (
  isLoopbackHost(hostFromSocketArgs(args)) ? originalNetConnect(...args as Parameters<typeof net.connect>) : block('net', args[0])
);
(net as unknown as { createConnection: (...args: unknown[]) => unknown }).createConnection = (...args: unknown[]) => (
  isLoopbackHost(hostFromSocketArgs(args)) ? originalNetCreateConnection(...args as Parameters<typeof net.createConnection>) : block('net', args[0])
);
(tls as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => (
  isLoopbackHost(hostFromSocketArgs(args)) ? originalTlsConnect(...args as Parameters<typeof tls.connect>) : block('tls', args[0])
);
(dns as unknown as { lookup: (...args: unknown[]) => unknown }).lookup = (...args: unknown[]) => (
  isLoopbackHost(String(args[0])) ? originalDnsLookup(...args as Parameters<typeof dns.lookup>) : block('dns', args[0])
);

for (const method of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse'] as const) {
  const original = dns[method].bind(dns) as (...args: unknown[]) => unknown;
  (dns as unknown as Record<string, (...args: unknown[]) => unknown>)[method] = (...args: unknown[]) => (
    isLoopbackHost(String(args[0])) ? original(...args) : block('dns', args[0])
  );
}
for (const method of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse'] as const) {
  if (typeof dns.promises[method] === 'function') {
    const original = dns.promises[method].bind(dns.promises) as (...args: unknown[]) => unknown;
    (dns.promises as unknown as Record<string, (...args: unknown[]) => unknown>)[method] = (...args: unknown[]) => (
      isLoopbackHost(String(args[0])) ? original(...args) : block('dns', args[0])
    );
  }
}
syncBuiltinESMExports();

try {
  const require = createRequire(import.meta.url);
  const undici = require('undici') as Record<string, unknown>;
  for (const method of ['fetch', 'request', 'stream', 'pipeline', 'connect']) {
    if (typeof undici[method] === 'function') undici[method] = (...args: unknown[]) => block('undici', args[0]);
  }
  if (typeof undici.request === 'function') {
    fencedUndiciAttempt = () => (undici.request as (target: string) => unknown)('https://external-network.invalid/rehearsal');
  }
} catch {
  // Node's global fetch remains fenced even if a standalone undici export is
  // unavailable in a future dependency layout.
}

export async function proveReceptionistBackendControlNetworkFence(): Promise<readonly string[]> {
  const attempts: Array<() => unknown | Promise<unknown>> = [
    () => fetch('https://external-network.invalid/rehearsal'),
    () => http.get('http://external-network.invalid/rehearsal'),
    () => https.get('https://external-network.invalid/rehearsal'),
    () => net.connect({ host: '203.0.113.1', port: 443 }),
    () => tls.connect({ host: '203.0.113.1', port: 443 }),
    () => dns.lookup('external-network.invalid', () => undefined),
    ...(fencedUndiciAttempt ? [fencedUndiciAttempt] : []),
  ];
  for (const attempt of attempts) {
    try {
      await attempt();
      throw new Error('External network attempt unexpectedly escaped the rehearsal fence');
    } catch (error) {
      if (!(error instanceof RehearsalExternalNetworkBlockedError)) throw error;
    }
  }
  return [...receptionistBackendControlNetworkEvidence.blockedTransports].sort();
}
