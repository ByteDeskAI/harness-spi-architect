import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { unlinkSync, chmodSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { FixtureRepo } from './fixture-repo.mts';
import { startCatalogServer } from '../runtime/server/node-server.mts';
import { WritableFsCatalogStore } from '../runtime/server/writable-store.mts';
import { initContractScaffold } from '../runtime/lib/contracts-lifecycle.mts';
import { generateLockfile, verifyLockfile } from '../runtime/lib/lockfile.mts';
import { ContractUriResolver } from '../runtime/lib/uri-resolver.mts';
import { SpiCatalogClient } from '../runtime/lib/catalog-client.mts';
import { validateStaticRegistry } from '../runtime/lib/registry-builder.mts';
import { SpiContainer } from '../runtime/lib/container.mts';
import { validateOutputSchema, runTckVerification } from '../runtime/lib/tck.mts';
import { FailFastDenyStrategy } from '../runtime/lib/strategies.mts';
import { fetchJsonFromResolvedLocation } from '../runtime/lib/uri-resolver.mts';
import { digest } from '../lib/workspace.mts';

test('server accepts repeated headers and reports interrupted request streams', async (t) => {
  const r = new FixtureRepo(t);
  const svc = await startCatalogServer({ catalogDir: r.root, writable: true, port: 0 });
  t.after(() => svc.close());
  function request(method?: string, failure?: unknown): Promise<[number, string]> {
    return new Promise((resolve) => {
      const req = Object.assign(new EventEmitter(), {
        method,
        headers: { vary: ['one', 'two'], absent: undefined },
      });
      let status = 0;
      svc.server.emit('request', req, {
        writeHead(code: number) {
          status = code;
        },
        end(body: string) {
          resolve([status, body]);
        },
      });
      if (failure) req.emit('error', failure);
      else if (method) {
        req.emit('data', '{}');
        req.emit('end');
      }
    });
  }
  for (const failure of [new Error('reset'), 'reset'])
    assert.deepEqual(await request('POST', failure), [500, JSON.stringify({ ok: false, error: 'reset' })]);
  assert.equal((await request())[0], 200);
  assert.equal((await request('POST'))[0], 401);
});

test('writable registry tolerates missing snapshots during backfills and withdrawals', (t) => {
  const r = new FixtureRepo(t);
  const store = new WritableFsCatalogStore({ dataDir: r.root, adminToken: 'test' });
  const auth = store.authenticate('test');
  assert.ok(auth.ok);
  assert.equal(store.listProviders().count, 0);
  const contractId = 'weather@1';
  function publish(version: string) {
    const { contract, tck } = initContractScaffold({ contractId, version, dir: join(r.root, version) });
    assert.ok(auth.ok);
    const out = store.publishContract({ contract, tck }, auth);
    assert.ok(out.ok, JSON.stringify(out));
  }
  publish('1.1.0');
  publish('1.0.0');
  const remove = (name: string) => unlinkSync(join(r.root, 'v0.1', name));
  remove('contracts/weather@1/1.1.0/contract.json');
  remove('tck/index.json');
  publish('1.2.0');
  for (const v of ['1.2.0', '1.1.0', '1.0.0']) {
    if (v === '1.0.0') remove('contracts/weather@1.json');
    assert.ok(store.yankContractVersion(contractId, v, { reason: 'retired' }, auth).ok);
  }
});

test('registry validator retains each artifact name when a decoder throws a non-error', (t) => {
  const r = new FixtureRepo(t);
  const names = [
    'integrity.json',
    'integrity.sig.json',
    'contracts/index.json',
    'tck/index.json',
    'providers/index.json',
    'search-index.json',
  ];
  for (const name of names) r.put('v0.1/' + name, 'invalid');
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', (raw: string) => {
    if (raw === 'invalid') throw 'decode failed';
    return parse(raw);
  });
  r.put('.well-known/harness-spi.json', 'invalid');
  assert.ok(validateStaticRegistry(r.root).errors.some((e) => e.includes('harness-spi.json: decode failed')));
  r.put('.well-known/harness-spi.json', { jwks: { keys: [] } });
  const { errors } = validateStaticRegistry(r.root);
  for (const name of names)
    assert.ok(
      errors.some((e) => e.includes(name + ': decode failed')),
      errors.join('\n')
    );
});

test('lock generation handles sparse resolution metadata and rejects a mismatched immutable revision', async (t) => {
  const r = new FixtureRepo(t);
  const env = { ...r.env, HARNESS_SPI_HOME: r.root, HARNESS_SPI_CATALOG_DIR: r.root };
  const opts = { workspaceRoot: r.root, env, contracts: ['weather@1'] };
  const resolver = ContractUriResolver.prototype;
  const fetch = t.mock.method(resolver, 'fetchContract', async () => ({ ok: false }));
  const client = new SpiCatalogClient({ env });
  const missing = await generateLockfile(opts);
  assert.ok(!missing.ok);
  assert.match(missing.error, /weather/);
  const bundle = await client.getConstructionBundle({ contractId: 'weather@1' });
  assert.ok(!bundle.ok);
  assert.match(bundle.error ?? '', /Failed to fetch/);
  fetch.mock.mockImplementation(async () => ({
    ok: true,
    contract: {},
    meta: { resolvedUri: 'https://catalog.invalid/weather' },
  }));
  const suite = t.mock.method(resolver, 'fetchTck', async () => ({ ok: false }));
  const sparse = await generateLockfile(opts);
  assert.ok(sparse.ok);
  assert.equal(sparse.lockfile.contracts['weather@1']?.tckSha256, null);
  r.put('config.json', { catalogMode: 'local-only' });
  assert.equal((await verifyLockfile(opts)).ok, false);
  suite.mock.mockImplementation(async () => ({ ok: true, suite: { checks: [] } }));
  const partial = await generateLockfile(opts);
  assert.ok(partial.ok);
  assert.equal(partial.lockfile.contracts['weather@1']?.tckUrl, null);
  assert.equal((await client.getConstructionBundle({ contractId: 'file:///missing.json' })).ok, true);
  fetch.mock.mockImplementationOnce(async () => ({
    ok: true,
    contract: { version: '1.0.0' },
    meta: { resolvedUri: 'https://catalog.invalid/weather' },
  }));
  fetch.mock.mockImplementationOnce(
    async () => ({ ok: false, code: 'INTEGRITY_MISMATCH' }),
    fetch.mock.callCount() + 1
  );
  const mismatch = await generateLockfile(opts);
  assert.ok(!mismatch.ok);
  assert.match(mismatch.error, /Integrity mismatch/);
});

test('composition checks separate failed contributors from a healthy subject even without suite metadata', async (t) => {
  const r = new FixtureRepo(t);
  const env = { ...r.env, HARNESS_SPI_HOME: r.root, HARNESS_SPI_CATALOG_DIR: r.root };
  const descriptorPath = join(r.root, 'desc');
  r.put('desc', {
    contract: 'weather@1',
    id: 'demo',
    transport: 'static',
    static: { read: {} },
    features: ['read'],
  });
  chmodSync(descriptorPath, 0o600);
  const kinds = ['pipeline-fail-fast-deny', 'pipeline-fail-closed', 'collection-isolation'];
  t.mock.method(SpiCatalogClient.prototype, 'getTckSuite', async () => ({
    ok: true,
    suite: {
      checks: [{ id: 'read', op: 'read', expectOk: true, validateOutputSchema: false }],
      compositionChecks: kinds.map((kind) => ({ id: kind, kind, op: 'read', title: kind })),
    },
  }));
  t.mock.method(SpiCatalogClient.prototype, 'getContract', async () => ({ ok: false }));
  assert.deepEqual(validateOutputSchema({}, undefined), []);
  const opts = {
    contractId: 'file://' + join(r.root, 'contract.json'),
    descriptorPath,
    env,
    workspaceRoot: r.root,
  };
  const invoke = t.mock.method(SpiContainer.prototype, 'invokeDescriptor', async () => ({ ok: true, result: {} }));
  const uri = await runTckVerification({ ...opts, runComposition: false });
  assert.equal(uri.tckUrl, null);
  const pass = await runTckVerification({ ...opts, contractId: 'weather@1' });
  assert.equal(pass.tckSource, 'catalog');
  assert.equal(pass.checks?.find((c) => c.id === 'collection-isolation')?.passed, true, JSON.stringify(pass));
  for (const error of [undefined, { code: 'PERMISSION_DENIED' as const, message: 'failure' }]) {
    invoke.mock.mockImplementation(async () => ({ ok: false, error }));
    const fail = await runTckVerification({ ...opts, contractId: 'weather@1' });
    assert.equal(fail.checks?.find((c) => c.id === 'collection-isolation')?.passed, false);
  }
});

test('duplicate catalog records retain source priority and broken indexes report decoder errors', async (t) => {
  const r = new FixtureRepo(t);
  const env = {
    ...r.env,
    HARNESS_SPI_HOME: r.root,
    HARNESS_SPI_CATALOG_DIR: r.root,
    HARNESS_SPI_CATALOG_URL: 'file://' + join(r.root, '.well-known/harness-spi.json'),
  };
  r.put('.well-known/harness-spi.json', {});
  for (const kind of ['contracts', 'base-objects', 'patterns'])
    r.put('v0.1/' + kind + '/index.json', { items: [{ id: 'same' }, { id: 'same' }] });
  const client = new SpiCatalogClient({ env });
  const result = await client.discoverCatalogs();
  assert.equal(result.contracts.length, 1);
  assert.equal(result.contracts[0]?.catalogId, 'env-local');
  for (const name of ['providers/index', 'search-index', 'bad']) r.put('v0.1/' + name + '.json', 'broken');
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', (raw: string) => {
    if (raw === 'broken') throw 'corrupt';
    return parse(raw);
  });
  for (const failure of [
    await client.fetchJsonAcrossCatalogs('v0.1/bad.json'),
    await client.searchFramework({ q: 'weather' }),
    await client.listProviders(),
  ]) {
    assert.ok(!failure.ok);
    assert.match(failure.error ?? '', /corrupt/);
  }
});

test('composition TCK detects a defective strategy that invokes the subject before denial', async (t) => {
  const r = new FixtureRepo(t);
  const env = { ...r.env, HARNESS_SPI_HOME: r.root, HARNESS_SPI_CATALOG_DIR: r.root };
  r.put('subject.json', { id: 'subject', transport: 'static', contract: 'weather@1', features: ['read'] });
  t.mock.method(SpiCatalogClient.prototype, 'getTckSuite', async () => ({
    ok: true,
    suite: {
      checks: [],
      compositionChecks: [{ id: 'deny', kind: 'pipeline-fail-fast-deny', title: 'deny', op: 'read' }],
    },
  }));
  t.mock.method(SpiCatalogClient.prototype, 'getContract', async () => ({ ok: false }));
  const strategy = FailFastDenyStrategy.prototype;
  const execute = strategy.execute;
  t.mock.method(strategy, 'execute', function (this: FailFastDenyStrategy, ctx: Parameters<typeof execute>[0]) {
    return execute.call(this, { ...ctx, candidates: [...ctx.candidates].reverse() });
  });
  for (const outcome of [
    { ok: true, result: {} },
    { ok: false },
    { ok: false, error: { message: 'unavailable' } },
  ]) {
    const mock = t.mock.method(SpiContainer.prototype, 'invokeDescriptor', async () => outcome);
    const result = await runTckVerification({
      env,
      descriptorPath: join(r.root, 'subject.json'),
      contractId: 'weather@1',
    });
    assert.equal(result.checks?.find((c) => c.id === 'deny')?.passed, false);
    assert.equal(mock.mock.callCount(), 1);
    mock.mock.restore();
  }
});

test('offline lock verification distinguishes a cached artifact from inaccessible local and remote files', async (t) => {
  const r = new FixtureRepo(t);
  const opts = { env: { ...r.env, HARNESS_SPI_HOME: r.root }, workspaceRoot: r.root };
  const uri = 'https://weather.invalid/contract.json';
  const raw = '{"id":"weather@1"}';
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(raw));
  const record = { contract: 'weather@1', resolvedUri: uri, contractSha256: digest(raw) };
  r.put('harness-spi.lock.json', { contracts: { 'weather@1': record } });
  assert.ok((await fetchJsonFromResolvedLocation(uri, { env: opts.env, verifyIntegrity: false })).ok);
  const calls = fetch.mock.callCount();
  r.put('config.json', { catalogMode: 'local-only' });
  assert.ok((await verifyLockfile(opts)).ok);
  assert.equal(fetch.mock.callCount(), calls);
  r.put('config.json', { catalogMode: 'http-only' });
  fetch.mock.restore();
  t.mock.method(globalThis, 'fetch', async () => {
    throw 'offline';
  });
  assert.deepEqual((await verifyLockfile(opts)).missing, ['weather@1']);
});

test('conditional fetches without an ETag reuse the original response body', async (t) => {
  const r = new FixtureRepo(t);
  const env = {
    ...r.env,
    HARNESS_SPI_HOME: r.root,
    HARNESS_SPI_CATALOG_URL: 'https://weather.invalid/.well-known/harness-spi.json',
  };
  const seen = new Set<string>();
  t.mock.method(globalThis, 'fetch', async (url: URL | string) => {
    if (seen.has(String(url))) return new Response(null, { status: 304 });
    seen.add(String(url));
    return Response.json({ name: 'first' });
  });
  const client = new SpiCatalogClient({ env });
  for (let attempt = 0; attempt < 2; attempt++) {
    const resource = await client.fetchJsonAcrossCatalogs('/record.json', { skipIntegrityCheck: true });
    assert.ok(resource.ok);
    assert.deepEqual(resource.data, { name: 'first' });
    const other = await fetchJsonFromResolvedLocation('https://weather.invalid/other.json', {
      env,
      verifyIntegrity: false,
    });
    assert.ok(other.ok);
    assert.deepEqual(other.data, { name: 'first' });
  }
});
