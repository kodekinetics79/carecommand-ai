import { env } from './env';
import { getTraceIds } from '../lib/traceContext';
import { scrubUrlAttribute } from '../lib/spanRedaction';

// Shared Fastify/pino logger options. Centralised so the redaction policy is
// applied identically by the HTTP app and any other logger we construct, and so
// it can be unit-tested. Fastify's default request serializer does not log
// headers, but we redact defensively in case a serializer/route ever logs
// `req.headers`, cookies, or webhook signatures — keeping secrets/PHI-adjacent
// material out of logs (a HIPAA non-negotiable).

export const REDACTED = '[redacted]';

export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-cc-signature"]',
  'req.headers["stripe-signature"]',
  'req.headers["x-retell-signature"]',
  'req.headers["x-platform-token"]',
  'res.headers["set-cookie"]',
  // belt-and-braces for any object we log with these shapes
  'authorization',
  'password',
  'token',
  'refreshToken',
];

type RequestForLogging = {
  method?: unknown;
  url?: unknown;
  originalUrl?: unknown;
  hostname?: unknown;
  host?: unknown;
  ip?: unknown;
  remoteAddress?: unknown;
  socket?: { remoteAddress?: unknown; remotePort?: unknown };
};

/**
 * Logger-boundary request serializer. Public credentials can appear in a URL
 * path before a route is matched, including validation and 5xx failures, so
 * field redaction alone is insufficient. Only an allowlisted request shape is
 * emitted and every possible request-target value is scrubbed first.
 */
export function serializeRequestForLogs(request: RequestForLogging) {
  const rawTarget = typeof request.originalUrl === 'string'
    ? request.originalUrl
    : typeof request.url === 'string' ? request.url : '';
  return {
    method: typeof request.method === 'string' ? request.method : undefined,
    url: rawTarget ? scrubUrlAttribute('http.target', rawTarget) : undefined,
    hostname: typeof request.hostname === 'string' ? request.hostname
      : typeof request.host === 'string' ? request.host : undefined,
    remoteAddress: typeof request.ip === 'string' ? request.ip
      : typeof request.remoteAddress === 'string' ? request.remoteAddress
      : typeof request.socket?.remoteAddress === 'string' ? request.socket.remoteAddress : undefined,
    remotePort: typeof request.socket?.remotePort === 'number' ? request.socket.remotePort : undefined,
  };
}

export const loggerOptions = {
  level: env.LOG_LEVEL,
  redact: { paths: REDACT_PATHS, censor: REDACTED },
  serializers: {
    req: serializeRequestForLogs,
  },
  // Correlate the three pillars: stamp the active trace/span id onto every log
  // line so a log entry links straight to its distributed trace (and vice
  // versa). No-op when tracing is disabled — getTraceIds() returns nulls, which
  // pino omits. Named `trace_id`/`span_id` to match OTel log-correlation
  // conventions most backends key on.
  mixin() {
    const { traceId, spanId } = getTraceIds();
    return traceId ? { trace_id: traceId, span_id: spanId } : {};
  },
};
