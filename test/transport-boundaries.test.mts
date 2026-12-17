import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { FixtureRepo } from './fixture-repo.mts';
import { IpcTransport } from '../runtime/lib/transports.mts';
import { ExecWorkerPool, type ExecInvokeOptions } from '../runtime/lib/exec-pool.mts';
import { executeCliArgv } from '../runtime/scripts/harness-spi.mts';
import { runMcpServerRuntimeTck } from '../runtime/lib/codegen-core/mcp-server.mts';
import { ExecTransport, StateTransport } from '../runtime/lib/transports.mts';

const ctx = {
  descriptor: { id: 'demo', contract: 'weather@1', transport: 'ipc', spiVersion: '0.2', features: ['read'] },
  env: { HARNESS_SPI_SESSION_BINDING: 'a'.repeat(64) },
  op: 'read',
  context: {},
  params: {},
  defaultTimeoutMs: 2000,
} as const;
test('session IPC rejects uncorrelated replies and distinguishes safe retries', async (t) => {
  const ipc = new IpcTransport();
  const config = { protocol: 'unix', socketPath: 'fixture', sessionBound: true } as const;
  let socket = new PassThrough();
  t.mock.method(net, 'createConnection', () => socket);
  for (const code of ['wrong-id', 'SESSION_MISMATCH', 'UNAVAILABLE', 'broken']) {
    socket = new PassThrough();
    let request = '';
    t.mock.method(socket, 'write', (line: string) => {
      request = line;
      return true;
    });
    const response = ipc.invoke({ ...ctx, config });
    socket.emit('connect');
    const { spi, id } = JSON.parse(request);
    const line =
      code === 'broken'
        ? 'bad'
        : JSON.stringify({
            spi,
            id: code === 'wrong-id' ? 'other' : id,
            provider: 'demo',
            ok: false,
            error: { code, message: 'failed' },
          });
    socket.emit('data', line);
    socket.emit('data', '\n');
    socket.emit('connect');
    const out = await response;
    assert.equal(out.error?.code, ['wrong-id', 'broken'].includes(code) ? 'SCHEMA_MISMATCH' : code);
    assert.equal(Boolean(out.notDispatched), code === 'SESSION_MISMATCH');
  }
});

test('HTTPS transport reports nonstandard decoder failures', async (t) => {
  const res = new EventEmitter();
  t.mock.method(https, 'request', (_url: URL, _options: object, callback: (res: EventEmitter) => void) => {
    callback(res);
    return new PassThrough();
  });
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', (raw: string) => {
    if (raw === 'invalid') throw 'decode failed';
    return parse(raw);
  });
  const response = new IpcTransport().invoke({
    ...ctx,
    config: { protocol: 'https', endpoint: 'https://localhost' },
  });
  res.emit('data', Buffer.from('invalid'));
  res.emit('end');
  assert.equal((await response).error?.message, 'decode failed');
});

test('serve applies defaults and explicit locations without opening a network listener', async (t) => {
  const r = new FixtureRepo(t);
  t.mock.method(http, 'createServer', () =>
    Object.assign(new EventEmitter(), {
      listen(_port: number, _host: string, ready: () => void) {
        ready();
      },
      address: () => null,
    })
  );
  for (const args of [
    [],
    ['--host', 'localhost', '--port', '7777', '--catalog-dir', 'catalog', '--data-dir', 'data', '--writable'],
  ]) {
    const result = await executeCliArgv(['serve', ...args], {
      cwd: r.root,
      env: { ...r.env, HARNESS_SPI_ADMIN_TOKEN: 'fixture' },
    });
    assert.equal(
      JSON.parse(result.text ?? '').listening,
      args.length ? 'http://localhost:7777' : 'http://127.0.0.1:4173'
    );
  }
});

test('worker accepts environment overrides and returns help as text', (t) => {
  const r = new FixtureRepo(t);
  const out = r.run(
    'runtime/scripts/harness-spi.mts',
    ['worker-stdio'],
    JSON.stringify({ id: 'help', argv: ['--help'], envDelta: { HOME: r.root } }) + '\n'
  );
  assert.equal(out.status, 0, out.stderr);
  assert.match(JSON.parse(out.stdout).result.text, /harness-spi/i);
});

test('runtime TCK ignores unsolicited stdio lines and flags empty lists and terminated CLI commands', async (t) => {
  const r = new FixtureRepo(t);
  const empty = await runMcpServerRuntimeTck({ mcpRpc: async () => null });
  assert.match(empty.checks.find((c) => c.id === 'mcp.tools-list')?.details ?? '', /empty/);
  r.put(
    'rpc',
    `#!/usr/bin/env node
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
const {id}=JSON.parse(line);
console.log('');
console.log(JSON.stringify({id:'notification'}));
console.log(JSON.stringify({id:999}));
console.log(JSON.stringify({id,result:{tools:[],structuredContent:{ok:true}}}));
})`
  );
  r.put('cli', '#!/usr/bin/env node\nprocess.kill(process.pid,"SIGTERM")\n');
  const report = await runMcpServerRuntimeTck({
    mcpCommand: { command: join(r.root, 'rpc'), env: r.env },
    cliCommand: { command: join(r.root, 'cli'), env: r.env },
    sampleCalls: [
      { id: 'only', mcpName: 'read', input: {} },
      { id: 'both', mcpName: 'read', input: {}, cliArgv: ['read'] },
    ],
  });
  assert.equal(report.checks.find((c) => c.id === 'mcp.tools-call.only')?.ok, true);
  assert.ok(report.checks.some((c) => c.id.includes('both') && !c.ok));
});

function workerFixture() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: () => true,
  });
}
function request(id: string): ExecInvokeOptions {
  return {
    config: { command: 'fixture', pool: true },
    descriptor: { ...ctx.descriptor, transport: 'exec' },
    envelope: { id, contract: 'weather@1', spi: '0.2', op: 'read', params: {} },
    env: {},
    timeoutMs: 2000,
    keepAliveMs: 2000,
  };
}

test('shutdown rejects active and queued work without replaying any call', async (t) => {
  const pool = new ExecWorkerPool();
  const worker = workerFixture();
  const spawn = t.mock.method(childProcess, 'spawn', () => worker);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    pool.closeAll();
  });
  const first = pool.invoke(request('first'));
  worker.stdout.write('\n{"id":"first","ok":true,"result":42}\n');
  assert.equal((await first).result, 42);
  const active = pool.invoke(request('second'));
  const queued = pool.invoke(request('third'));
  assert.equal(pool.getStats().pendingRequests, 2);
  pool.closeAll();
  for (const result of await Promise.all([active, queued])) assert.match(result.error?.message ?? '', /shutdown/);
  assert.equal(spawn.mock.callCount(), 1);
});

test('EOF providers and streaming siblings use distinct execution modes', async (t) => {
  const r = new FixtureRepo(t);
  const pool = new ExecWorkerPool();
  r.put('spi_kernel.py', 'data=sys.stdin.read()');
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const child = workerFixture();
    queueMicrotask(() => {
      child.stdout.write('{"ok":true,"result":42}\n');
      child.emit('close', 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    pool.closeAll();
  });
  for (const [file, source] of [
    ['read.py', 'sys.stdin.read()'],
    ['kernel.py', 'app.run_stdio()'],
    ['input.sh', 'read x; y=$(cat)'],
  ] as const) {
    r.put(file, source);
    const result = await pool.invoke({
      ...request(file),
      config: { command: 'fixture', args: ['relative', join(r.root, file)] },
    });
    assert.equal(result.result, 42);
  }
  assert.equal(pool.getStats().totalOneShotFallbacks, 3);
});

test('legacy transport requests default absent parameters and never invent a contract version', async (t) => {
  const r = new FixtureRepo(t);
  const sparse = JSON.parse(
    JSON.stringify({ ...ctx, descriptor: { ...ctx.descriptor, contract: 'legacy' }, params: undefined })
  );
  const ipc = new IpcTransport();
  const socket = new PassThrough();
  t.mock.method(net, 'createConnection', () => socket);
  const check = (line: string) => {
    const wire = JSON.parse(line);
    assert.deepEqual(wire.params, {});
    assert.equal(wire.contractVersion, undefined);
  };
  t.mock.method(socket, 'write', (line: string) => {
    check(line);
    return true;
  });
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', (raw: string) => {
    if (raw === 'invalid') throw 'decoder failed';
    return parse(raw);
  });
  const unix = ipc.invoke({ ...sparse, config: { protocol: 'unix', socketPath: 'fixture' } });
  socket.emit('connect');
  socket.emit('data', 'invalid\n');
  assert.equal((await unix).error?.message, 'decoder failed');
  const res = new EventEmitter();
  const req = new PassThrough();
  let body = '';
  req.on('data', (chunk) => {
    body += String(chunk);
  });
  t.mock.method(https, 'request', (_url: URL, _options: object, cb: (res: EventEmitter) => void) => {
    cb(res);
    return req;
  });
  const httpsReply = ipc.invoke({ ...sparse, config: { protocol: 'https', endpoint: 'https://localhost' } });
  check(body);
  res.emit('data', Buffer.from('{"ok":true}'));
  res.emit('end');
  assert.ok((await httpsReply).ok);
  const pool = new ExecWorkerPool();
  t.after(() => pool.closeAll());
  const invoke = t.mock.method(pool, 'invoke', async (opts: ExecInvokeOptions) => {
    check(JSON.stringify(opts.envelope));
    return { ok: true };
  });
  assert.ok((await new ExecTransport(pool).invoke({ ...sparse, config: { command: 'fixture' } })).ok);
  assert.equal(invoke.mock.callCount(), 1);
  const child = workerFixture();
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  let input = '';
  child.stdin.on('data', (chunk) => {
    input += String(chunk);
  });
  const bridge = ipc.invoke({
    ...sparse,
    config: { command: 'fixture', protocol: 'mcp-bridge', opToolMap: { read: 'fetch' } },
  });
  child.stdout.write('\n{"id":2,"result":{"structuredContent":42}}\n');
  child.emit('error', new Error('late'));
  assert.equal((await bridge).result, 42);
  assert.deepEqual(parse(input.trim().split('\n').at(-1) ?? '').params.arguments, {});
  r.put('state.json', { harnesses: { demo: { configDir: r.root } } });
  const homes = await new StateTransport().invoke({
    ...ctx,
    descriptor: { ...ctx.descriptor, contract: 'harness-discovery@1' },
    op: 'resolve-homes',
    config: { registryFile: join(r.root, 'state.json') },
  });
  assert.deepEqual(homes.result, { homes: { demo: r.root }, updatedAt: null });
});

test('worker write and decode exceptions preserve the first outcome in one-shot and pooled modes', async (t) => {
  const pool = new ExecWorkerPool();
  let child = workerFixture();
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    pool.closeAll();
  });
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', (raw: string) => {
    if (raw === 'bad') throw 'invalid payload';
    return parse(raw);
  });
  for (const pooled of [true, false]) {
    child = workerFixture();
    const result = pool.invoke({ ...request('read'), config: { command: 'fixture', pool: pooled } });
    child.stderr.write('log'.repeat(1024));
    child.stdout.write('bad\n');
    child.emit('close', 1);
    assert.match((await result).error?.message ?? '', /invalid payload/);
  }
  for (const replied of [false, true]) {
    child = workerFixture();
    t.mock.method(child.stdin, 'write', () => {
      if (replied) child.stdout.write('{"id":"read","ok":true,"result":9}\n');
      throw 'lost pipe';
    });
    const out = await pool.invoke(request('read'));
    if (replied) assert.equal(out.result, 9);
    else assert.equal(out.error?.message, 'lost pipe');
  }
});

test('a worker expiring during a call retries only the queued requests', async (t) => {
  const pool = new ExecWorkerPool();
  const child = workerFixture();
  let first = true;
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    if (first) {
      first = false;
      return child;
    }
    const replacement = workerFixture();
    queueMicrotask(() => {
      replacement.stdout.write('{"ok":true,"result":8}\n');
      replacement.emit('close', 0);
    });
    return replacement;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    pool.closeAll();
  });
  const active = pool.invoke({ ...request('active'), timeoutMs: 20 });
  const queued = pool.invoke(request('queued'));
  assert.equal((await active).error?.code, 'TIMEOUT');
  assert.equal((await queued).result, 8);
  assert.equal(pool.getStats().totalOneShotFallbacks, 1);
});
