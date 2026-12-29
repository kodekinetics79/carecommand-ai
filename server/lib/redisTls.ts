import { isIP } from 'node:net';
import type { ConnectionOptions } from 'node:tls';

/**
 * TLS options for a Redis connection, or undefined for plaintext.
 *
 * TLS is on for `rediss://` URLs, or when REDIS_TLS is set: some managed
 * providers require TLS but hand out a `redis://` URL.
 */
export function redisTls(redisUrl: string, forceTls: boolean): ConnectionOptions | undefined {
  const { protocol, hostname } = new URL(redisUrl);
  if (protocol !== 'rediss:' && !forceTls) return undefined;
  // The server name (SNI) is a host name only, never an IP address.
  return isIP(hostname) ? {} : { servername: hostname };
}
