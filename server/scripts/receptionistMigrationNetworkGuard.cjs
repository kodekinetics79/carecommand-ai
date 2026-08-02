'use strict';

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { syncBuiltinESMExports } = require('node:module');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const blocked = new Set();

class ReceptionistMigrationNetworkBlockedError extends Error {
  constructor(transport) {
    super(`External network blocked by receptionist migration guard (${transport})`);
    this.name = 'ReceptionistMigrationNetworkBlockedError';
  }
}

function hostname(target) {
  if (target instanceof URL) return target.hostname;
  if (typeof target === 'string') {
    try { return new URL(target).hostname; } catch { return target; }
  }
  if (target && typeof target === 'object') return target.hostname || target.host || 'localhost';
  return 'localhost';
}

function loopback(target) {
  return LOOPBACK_HOSTS.has(String(hostname(target)).trim().toLowerCase());
}

function block(transport) {
  blocked.add(transport);
  throw new ReceptionistMigrationNetworkBlockedError(transport);
}

function socketHost(args) {
  if (args[0] && typeof args[0] === 'object') return hostname(args[0]);
  if (typeof args[0] === 'number') return typeof args[1] === 'string' ? args[1] : 'localhost';
  // String-first socket calls are Unix-domain paths, which are local.
  return 'localhost';
}

const originalHttpRequest = http.request.bind(http);
const originalHttpsRequest = https.request.bind(https);
const originalNetConnect = net.connect.bind(net);
const originalNetCreateConnection = net.createConnection.bind(net);
const originalTlsConnect = tls.connect.bind(tls);
const originalDnsLookup = dns.lookup.bind(dns);

http.request = (...args) => loopback(args[0]) ? originalHttpRequest(...args) : block('http');
http.get = (...args) => { const request = http.request(...args); request.end(); return request; };
https.request = (...args) => loopback(args[0]) ? originalHttpsRequest(...args) : block('https');
https.get = (...args) => { const request = https.request(...args); request.end(); return request; };
net.connect = (...args) => loopback(socketHost(args)) ? originalNetConnect(...args) : block('net');
net.createConnection = (...args) => loopback(socketHost(args)) ? originalNetCreateConnection(...args) : block('net');
tls.connect = (...args) => loopback(socketHost(args)) ? originalTlsConnect(...args) : block('tls');
dns.lookup = (...args) => loopback(args[0]) ? originalDnsLookup(...args) : block('dns');
for (const method of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse']) {
  const original = dns[method].bind(dns);
  dns[method] = (...args) => loopback(args[0]) ? original(...args) : block('dns');
}
syncBuiltinESMExports();

if (process.env.RECEPTIONIST_MIGRATION_NETWORK_GUARD_SELF_TEST === 'true') {
  const probes = [
    () => dns.lookup('external-network.invalid', () => undefined),
    () => http.get('http://external-network.invalid/rehearsal'),
    () => https.get('https://external-network.invalid/rehearsal'),
    () => net.connect({ host: '203.0.113.1', port: 443 }),
    () => tls.connect({ host: '203.0.113.1', port: 443 }),
  ];
  for (const probe of probes) {
    try {
      probe();
      throw new Error('Receptionist migration network guard probe escaped');
    } catch (error) {
      if (!(error instanceof ReceptionistMigrationNetworkBlockedError)) throw error;
    }
  }
  const proof = [...blocked].sort().join(',');
  if (proof !== 'dns,http,https,net,tls') throw new Error(`Incomplete receptionist migration network guard proof: ${proof}`);
  process.env.RECEPTIONIST_MIGRATION_NETWORK_GUARD_PROVEN = proof;
  // Keep stdout machine-readable for Prisma migrate-diff and receipt parsers.
  process.stderr.write(`[receptionist-migration-network-guard] blocked=${proof}\n`);
}
