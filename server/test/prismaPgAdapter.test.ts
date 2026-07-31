import { describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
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
          if ((ts.isArrowFunction(ancestor) || ts.isFunctionExpression(ancestor))
            && ts.isCallExpression(ancestor.parent)
            && ancestor.parent.arguments.some(argument => argument === ancestor)
            && transactionCallbacks.test(ancestor.parent.expression.getText(source))) {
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
});
