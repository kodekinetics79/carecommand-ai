import { describe, expect, it, vi } from 'vitest';
import { Pool, Query, type PoolClient } from 'pg';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { serializePgClientQueries } from '../lib/prismaPgAdapter';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function productionTypeScriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.name === 'generated' || entry.name === 'test') return [];
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return productionTypeScriptFiles(absolute);
    return entry.isFile() && entry.name.endsWith('.ts') ? [absolute] : [];
  });
}

function transactionPromiseAllViolations(): string[] {
  const transactionCallbacks = /^(?:.+\.)?\$transaction$|^runWith(?:Trusted|Job|Webhook)?TenantContext$/;
  const violations: string[] = [];
  for (const filename of productionTypeScriptFiles(path.resolve('server'))) {
    const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ['Promise.all', 'Promise.allSettled'].includes(node.expression.getText(source))) {
        let ancestor: ts.Node | undefined = node.parent;
        while (ancestor) {
          const hasTransactionParameter = (ts.isArrowFunction(ancestor)
            || ts.isFunctionExpression(ancestor)
            || ts.isFunctionDeclaration(ancestor)
            || ts.isMethodDeclaration(ancestor))
            && ancestor.parameters.some(parameter => parameter.name.getText(source) === 'tx');
          const isDirectTransactionCallback = (ts.isArrowFunction(ancestor) || ts.isFunctionExpression(ancestor))
            && ts.isCallExpression(ancestor.parent)
            && ancestor.parent.arguments.some(argument => argument === ancestor)
            && transactionCallbacks.test(ancestor.parent.expression.getText(source));
          if (hasTransactionParameter || isDirectTransactionCallback) {
            const location = source.getLineAndCharacterOfPosition(node.getStart(source));
            violations.push(`${path.relative(process.cwd(), filename)}:${location.line + 1}`);
            break;
          }
          ancestor = ancestor.parent;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

function databaseUrl(): string {
  const value = process.env.DATABASE_MIGRATION_URL;
  if (!value) throw new Error('DATABASE_MIGRATION_URL is required for PostgreSQL adapter integration tests');
  return value;
}

describe('Prisma PostgreSQL client query serialization', () => {
  it('never invokes the underlying pg client while an earlier query is active', async () => {
    const gates = [deferred<string>(), deferred<string>(), deferred<string>()];
    let active = 0;
    let maximumActive = 0;
    const underlying = vi.fn(async (index: number) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      try {
        return await gates[index].promise;
      } finally {
        active -= 1;
      }
    });
    const client = { query: underlying } as unknown as PoolClient;
    serializePgClientQueries(client);

    const first = Reflect.apply(client.query, client, [0]) as Promise<string>;
    const second = Reflect.apply(client.query, client, [1]) as Promise<string>;
    const third = Reflect.apply(client.query, client, [2]) as Promise<string>;
    await vi.waitFor(() => expect(underlying).toHaveBeenCalledTimes(1));
    gates[0].resolve('first');
    await vi.waitFor(() => expect(underlying).toHaveBeenCalledTimes(2));
    gates[1].resolve('second');
    await vi.waitFor(() => expect(underlying).toHaveBeenCalledTimes(3));
    gates[2].resolve('third');

    await expect(Promise.all([first, second, third])).resolves.toEqual(['first', 'second', 'third']);
    expect(maximumActive).toBe(1);
  });

  it('continues the queue after a failed query and is safe to install twice', async () => {
    const failure = new Error('synthetic query failure');
    const underlying = vi.fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce('recovered');
    const client = { query: underlying } as unknown as PoolClient;
    serializePgClientQueries(client);
    serializePgClientQueries(client);

    const first = Reflect.apply(client.query, client, ['first']) as Promise<unknown>;
    const second = Reflect.apply(client.query, client, ['second']) as Promise<unknown>;

    await expect(first).rejects.toBe(failure);
    await expect(second).resolves.toBe('recovered');
    expect(underlying).toHaveBeenCalledTimes(2);
  });

  it('does not start parallel queries inside application transaction callbacks', () => {
    expect(transactionPromiseAllViolations()).toEqual([]);
  });

  it('queues real Promise-form physical queries without a pg reentrancy warning', async () => {
    const pool = new Pool({ connectionString: databaseUrl(), max: 1 });
    const client = await pool.connect();
    serializePgClientQueries(client);
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      if (warning.message.includes('client.query() when the client is already executing')) warnings.push(warning);
    };
    process.on('warning', onWarning);
    try {
      const results = await Promise.all([
        client.query<{ value: number }>('SELECT 1::int AS value, pg_sleep(0.02)'),
        client.query<{ value: number }>('SELECT 2::int AS value, pg_sleep(0.02)'),
        client.query<{ value: number }>('SELECT 3::int AS value, pg_sleep(0.02)'),
      ]);
      await new Promise(resolve => setImmediate(resolve));
      expect(results.map(result => result.rows[0].value)).toEqual([1, 2, 3]);
      expect(warnings).toEqual([]);
    } finally {
      process.off('warning', onWarning);
      client.release();
      await pool.end();
    }
  });

  it('preserves native callback and Submittable return/event semantics', async () => {
    const pool = new Pool({ connectionString: databaseUrl(), max: 1 });
    const client = await pool.connect();
    serializePgClientQueries(client);
    try {
      const callbackResult = new Promise<number>((resolve, reject) => {
        const returned = client.query<{ value: number }>('SELECT 41::int AS value', (error, result) => {
          if (error) reject(error);
          else resolve(result.rows[0].value);
        });
        expect(returned).toBeUndefined();
      });
      await expect(callbackResult).resolves.toBe(41);

      const query = new Query<{ value: number }>('SELECT 42::int AS value');
      const rows: number[] = [];
      const ended = new Promise<void>((resolve, reject) => {
        query.on('row', row => rows.push(row.value));
        query.on('error', reject);
        query.on('end', () => resolve());
      });
      expect(client.query(query)).toBe(query);
      await ended;
      expect(rows).toEqual([42]);
    } finally {
      client.release();
      await pool.end();
    }
  });

  it('keeps pg-pool callback dispatch inside its synchronous error boundary', async () => {
    const pool = new Pool({ connectionString: databaseUrl(), max: 1 });
    const syntheticFailure = new Error('synthetic synchronous PoolClient.query failure');
    pool.on('connect', client => {
      const nativeQuery = client.query;
      client.query = ((...args: unknown[]) => {
        if (args[0] === 'SELECT synthetic_sync_failure') throw syntheticFailure;
        return Reflect.apply(nativeQuery, client, args);
      }) as PoolClient['query'];
      serializePgClientQueries(client);
    });
    try {
      await expect(pool.query('SELECT synthetic_sync_failure')).rejects.toBe(syntheticFailure);
      await expect(pool.query<{ value: number }>('SELECT 7::int AS value')).resolves.toMatchObject({ rows: [{ value: 7 }] });
    } finally {
      await pool.end();
    }
  });

  it('uses the queued adapter factory for every repository Prisma client', () => {
    const directAdapterUsers = productionTypeScriptFiles(path.resolve('server'))
      .concat(productionTypeScriptFiles(path.resolve('prisma')))
      .filter(filename => !filename.endsWith(path.join('server', 'lib', 'prismaPgAdapter.ts')))
      .filter(filename => readFileSync(filename, 'utf8').includes('@prisma/adapter-pg'))
      .map(filename => path.relative(process.cwd(), filename));
    expect(directAdapterUsers).toEqual([]);
  });
});
