import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExecWorkerPool } from '../runtime/lib/exec-pool.mts';
import { fetchJsonFromResolvedLocation } from '../runtime/lib/uri-resolver.mts';

test('a provider reply wins over a delayed pipe failure and worker error', async (t) => {
  const pool = new ExecWorkerPool();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const worker = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: () => true,
  });
  const spawn = t.mock.method(childProcess, 'spawn', () => worker);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    pool.closeAll();
  });
  t.mock.method(stdin, 'write', (_line: string, _encoding: string, done: (error: Error) => void) => {
    queueMicrotask(() => {
      stdout.write('{"id":"late","ok":true,"result":42}\n');
      done(new Error('late write failure'));
      worker.emit('error', new Error('worker stopped'));
    });
    return true;
  });
  const result = await pool.invoke({
    config: { command: 'fixture', pool: true },
    descriptor: {
      contract: 'example@1',
      contractVersion: '1.0.0',
      id: 'demo',
      spiVersion: '0.2',
      transport: 'exec',
      features: ['read'],
    },
    envelope: { id: 'late', contract: 'example@1', spi: '0.2', op: 'read', params: {} },
    env: {},
    timeoutMs: 2000,
    keepAliveMs: 2000,
  });
  assert.equal(result.result, 42);
  assert.equal(spawn.mock.callCount(), 1);
});

test('a catalog outage without a cached result surfaces the original fetch failure', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'catalog-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async (): Promise<Response> => {
    throw new Error('offline fixture');
  });
  for (const query of [null, { page: 1 }]) {
    const result = await fetchJsonFromResolvedLocation('https://example.org/contract.json', {
      env: { HOME: home, HARNESS_SPI_HOME: home },
      query,
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /offline fixture/);
  }
});
