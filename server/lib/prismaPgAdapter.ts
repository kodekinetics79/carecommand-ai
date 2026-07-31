import { PrismaPg } from '@prisma/adapter-pg';
import { Pool, type PoolClient } from 'pg';

const serializedClient = Symbol('carecommand.serializedPgClient');

type SerializedPoolClient = PoolClient & {
  [serializedClient]?: boolean;
};

/**
 * Prisma can issue the child reads for one relation join concurrently. An
 * interactive transaction pins those reads to one pg client, while pg 9 will
 * no longer queue overlapping client.query() calls for callers. Install an
 * explicit per-connection promise queue so both Prisma-generated joins and
 * application transaction callbacks have defined, forward-compatible order.
 */
export function serializePgClientQueries(client: PoolClient): void {
  const serialized = client as SerializedPoolClient;
  if (serialized[serializedClient]) return;
  serialized[serializedClient] = true;

  const query = client.query;
  let tail: Promise<unknown> = Promise.resolve();
  client.query = ((...args: unknown[]) => {
    const config = args[0];
    const usesCallback = typeof args[1] === 'function' || typeof args[2] === 'function';
    const isSubmittable = Boolean(config && typeof config === 'object' && 'submit' in config && typeof config.submit === 'function');
    // pg-pool deliberately invokes PoolClient.query with a callback inside a
    // synchronous try/catch, and Submittable queries return the query object so
    // callers can cancel/listen to it. Those native control-flow contracts must
    // remain untouched. Prisma transactions use only the Promise overload.
    if (usesCallback || isSubmittable || config == null) {
      return Reflect.apply(query, client, args);
    }
    const execute = () => Reflect.apply(query, client, args) as Promise<unknown>;
    const result = tail.then(execute, execute);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }) as PoolClient['query'];
}

/** Build the only supported Prisma PostgreSQL adapter for application code. */
export function createPrismaPgAdapter(connectionString: string | undefined): PrismaPg {
  if (!connectionString) throw new Error('A PostgreSQL connection string is required');
  const pool = new Pool({ connectionString });
  pool.on('connect', serializePgClientQueries);
  return new PrismaPg(pool, { disposeExternalPool: true });
}
