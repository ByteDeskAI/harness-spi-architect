import { DomainUriHandler, LocalRegistryUriHandler, RegistryUriHandler } from '../runtime/lib/uri-resolver.mts';
import { validateStaticRegistry } from '../runtime/lib/registry-builder.mts';
import { fetchRegistryProviders } from '../runtime/lib/contracts-lifecycle.mts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ContractUriResolver,
  fetchContractFromUri,
  fetchTckFromUri,
  fetchVersionsFromUri,
  resolveContractUri,
  fetchJsonFromResolvedLocation as fetchJson,
} from '../runtime/lib/uri-resolver.mts';
import { createCatalogClient } from '../runtime/lib/catalog-client.mts';
import { FixtureRepo } from './fixture-repo.mts';
import { planPluginConstruction } from '../runtime/lib/construct.mts';

const id = 'local/weather@1',
  version = '1.0.0',
  source = 'https://catalog.invalid/.well-known/harness-spi.json';
function fixture(t: TestContext) {
  const r = new FixtureRepo(t);
  const env = { ...r.env, HARNESS_SPI_HOME: r.root };
  const opts = { env, cwd: r.root };
  return {
    r,
    opts,
    resolver: new ContractUriResolver(opts),
    file: (name: string) => pathToFileURL(join(r.root, name)).href,
  };
}

test('local installs validate epochs, rebuild missing indexes and select matching revisions', async (t) => {
  const { r, opts, resolver } = fixture(t);
  const dir = join(r.root, 'pkg');
  for (const input of ['{', { id: 'invalid' }, { id, version: '2.0.0' }, { id, version: 'bad' }]) {
    r.put('pkg/contract.json', input);
    assert.equal(resolver.installLocal(dir).ok, false);
  }
  const base = 'local-contracts/local__weather@1';
  r.put('pkg/tck.json', { cases: [] });
  for (const v of [version, '1.3.0', version]) {
    r.put('pkg/contract.json', { id, version: v });
    assert.ok(resolver.installLocal(dir).ok);
  }
  assert.ok((await fetchTckFromUri(id, opts)).ok);
  const indexed = await fetchVersionsFromUri(id, opts);
  assert.ok(indexed.ok);
  assert.equal(indexed.versions?.length, 2);
  r.put(base + '/versions.json', '{');
  r.put(base + '/1.2.0/README', 'unfinished');
  const rebuilt = await resolver.fetchVersions(id);
  assert.ok(rebuilt.ok);
  assert.equal(rebuilt.latestStable, '1.3.0');
  const selected = await fetchContractFromUri(id, { ...opts, range: '^1.0.0' });
  assert.ok(selected.ok);
  assert.equal(selected.contract?.version, '1.3.0');
  assert.equal((await resolver.fetchContract(id, { range: '^2.0.0' })).ok, false);
  r.put('local-contracts/local__flat@1/contract.json', { id: 'local/flat@1', version });
  const flat = await resolver.fetchVersions('local/flat@1');
  assert.ok(flat.ok);
  assert.equal(flat.latest, version);
  assert.equal((await resolver.fetchVersions('local/absent@1')).ok, false);
});

test('registry specificity, disabled sources, domain routing and direct endpoints', async (t) => {
  const { r, opts, resolver, file } = fixture(t);
  const mirror = file('.well-known/harness-spi.json');
  const catalogs = [
    null,
    {},
    { enabled: false, source },
    { id: 'wild', source, scopes: ['', 'other', '*'] },
    { id: 'z', source, scopes: ['weather@1'] },
    { id: 'a', source: mirror, scopes: ['weather@1', 'wea*', 'no'] },
    { id: 'domain', source: mirror, domains: ['example.org'] },
    { id: 'remote', source },
    { source },
    { id: 'high', source, priority: 300 },
  ];
  r.put('config.json', { catalogs });
  for (const [ref, kind] of [
    ['spi://core/weather@1', 'local-mirror'],
    ['example.org/weather@1', 'local-domain-mirror'],
    ['http://localhost/v0.1/contracts/weather.json', 'remote-loopback'],
    ['https://example.org/v0.1/contracts/weather.json', 'remote-direct'],
  ] as const) {
    const resolved = resolveContractUri(ref, opts);
    assert.ok(resolved.ok, JSON.stringify(resolved));
    assert.equal(resolved.locationKind, kind);
  }
  for (const entry of [
    file('.'),
    source,
    { source: mirror, verifyIntegrity: false },
    { source, authTokenEnv: 'TOKEN' },
    'http://example.org',
  ]) {
    r.put('config.json', { domainResolvers: { 'example.org': entry } });
    const result = resolver.resolve('example.org/weather@1');
    assert.equal(result.ok, entry !== 'http://example.org');
  }
  const empty = new ContractUriResolver({ ...opts, handlers: [] });
  for (const ref of ['', 'nope', 'weather@1']) {
    assert.equal(empty.resolve(ref).ok, false);
    assert.equal((await empty.fetchContract(ref)).ok, false);
    assert.equal((await empty.fetchVersions(ref)).ok, false);
    assert.equal((await empty.fetchTck(ref)).ok, false);
  }
  assert.equal(resolver.resolve('file://remote.invalid/a').ok, false);
  r.put('config.json', { catalogs: [{ id: 'bad', source: 'http://example.org' }] });
  for (const result of await Promise.all([
    resolver.fetchVersions('weather@1'),
    resolver.fetchContract('weather@1'),
    resolver.fetchTck('weather@1'),
  ]))
    assert.equal(result.ok, false);
});

test('signed mirrors reject malformed keys, missing signatures and modified artifacts', async (t) => {
  const { r, file, opts } = fixture(t);
  const uri = file('v0.1/a.json'),
    integrityUri = file('v0.1/integrity.json');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = { ...publicKey.export({ format: 'jwk' }), kid: 'mirror' };
  r.put('v0.1/a.json', { id });
  r.put('v0.1/integrity.json', { files: { '/v0.1/a.json': 'wrong' } });
  const signature = sign(null, Buffer.from(r.read('v0.1/integrity.json')), privateKey).toString('base64url');
  for (const [keys, payload, error] of [
    [[key], '{', /signature|sig/i],
    [[key], { kid: 'absent', signature }, /matching/i],
    [[key], {}, /sig/i],
    [[{ ...key, kty: 'bad' }], { signature }, /verification/i],
    [[key], { sig: 'bad' }, /verification/i],
    [[key], { kid: 'mirror', signature }, /mismatch/i],
  ] as const) {
    r.put('.well-known/harness-spi.json', { jwks: { keys } });
    r.put('v0.1/integrity.sig.json', payload);
    const result = await fetchJson(uri, { integrityUri, ...opts });
    assert.ok(!result.ok);
    assert.match(result.error, error);
  }
  r.put('v0.1/a.json', '{');
  for (const ref of [uri, null, 'http://example.org'])
    assert.equal((await fetchJson(ref, { verifyIntegrity: false, ...opts })).ok, false);
});

test('provider imports accept both wire styles and deduplicate after filtering', async (t) => {
  const { r, opts, file } = fixture(t);
  r.put('config.json', { catalogs: [{ source: file('.well-known/harness-spi.json') }] });
  const client = createCatalogClient(opts);
  const name = 'v0.1/providers/index.json';
  r.put(name, '{');
  assert.equal((await client.listProviders()).ok, false);
  const provider = {
    provider_id: 'cloud',
    contract_id: id,
    contract_version: version,
    plugin_name: 'weather',
    plugin_version: version,
    repository_url: source,
    tck_passed: true,
    tck_checks_passed: 2,
    tck_checks_total: 2,
    tck_sha256: 'hash',
    publisher_handle: 'org',
    created_at: 'now',
    updated_at: 'later',
    marketplace: 'public',
    summary: 'forecast',
    trust: 'local',
  };
  const modern = Object.fromEntries(
    Object.entries(provider).map(([key, value]) => [
      key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
      value,
    ])
  );
  r.put(name, {
    items: [
      {},
      { id: 'empty' },
      { id: 'outside', contract: 'other' },
      provider,
      provider,
      { ...modern, providerId: 'new' },
      { id: 'untrusted', contract: id },
    ],
  });
  const result = await client.listProviders({ contract: id, trust: 'local' });
  assert.ok(result.ok);
  assert.equal(result.count, 2);
  for (const item of result.items) {
    assert.equal(item.tckChecksPassed, 2);
    assert.equal(item.pluginName, 'weather');
    assert.equal(item.publisherHandle, 'org');
  }
  r.put('v0.1/search-index.json', '{');
  assert.equal((await client.searchFramework()).ok, false);
  r.put('local-contracts/x/1.0.0/contract.json', { id, version });
  r.put('local-contracts/x/1.1.0/contract.json', {
    id,
    version: '1.1.0',
    tags: ['sunny'],
    features: { required: ['forecast'], optional: ['rain'] },
    synonyms: ['sunshine'],
    supportedTransports: ['exec'],
  });
  r.put('local-contracts/z/contract.json', { id: 'bad' });
  const search = await client.searchFramework({ q: 'sunshine' });
  assert.equal(search.results[0]?.id, id);
  for (const request of [
    client.getPattern('missing'),
    client.getSchema('missing'),
    client.getTemplate('missing'),
    client.listIndexSection('missing'),
    client.getBaseObject('../../../../outside'),
    client.getConstructionBundle({ contractId: 'invalid' }),
    client.getConstructionBundle({ contractId: 'local/absent@1' }),
  ])
    assert.equal((await request).ok, false);
  r.put('v0.1/integrity.json', {
    files: { '/v0.1/providers/index.json': 'bad', '/v0.1/search-index.json': 'bad' },
  });
  const checked = createCatalogClient(opts);
  const rejected = await checked.listProviders();
  assert.ok(!rejected.ok);
  assert.equal(rejected.code, 'INTEGRITY_MISMATCH');
  assert.equal((await checked.searchFramework()).ok, false);
});

test('authenticated catalogs revalidate ETags, recover cached data and respect offline mode', async (t) => {
  const { r, opts } = fixture(t);
  const env = { ...opts.env, AUTH: 'fixture' };
  const catalogs = [{ id: 'one', source, authTokenEnv: 'AUTH', verifyIntegrity: false }];
  r.put('config.json', { catalogs });
  const client = createCatalogClient({ env });
  const seen: Headers[] = [];
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    seen.push(new Headers(init?.headers));
    if (!status) throw new Error('disconnected');
    if (status === 304) return new Response(null, { status });
    const path = new URL(url).pathname;
    if (path === '/v0.1/search')
      return Response.json({
        ok: true,
        results: [
          { id, score: 1 },
          { id: 'other', catalogId: 'override', score: 2 },
        ],
      });
    if (path.includes('versions.json')) return Response.json({ versions: [version, { version: '1.1.0' }] });
    if (path.includes('/tck/') && !path.endsWith('.tck.json')) return new Response('', { status: 404 });
    return Response.json({ id: 'weather@1', version, ok: true }, { headers: { etag: 'v1' } });
  });
  const url = 'https://catalog.invalid';
  const args = { env, authTokenEnv: 'AUTH', verifyIntegrity: false };
  assert.ok((await fetchJson(url, args)).ok);
  assert.ok((await client.getSchema('x.schema.json')).ok);
  assert.ok(seen.every((h) => h.get('authorization') === 'Bearer fixture'));
  assert.equal(
    (await client.searchFramework({ q: 'weather' })).results.find((item) => item.id === id)?.catalogId,
    'one'
  );
  assert.ok((await client.getConstructionBundle({ contractId: 'weather@1' })).ok);
  assert.ok((await client.getTckSuite('weather@1', { version })).ok);
  assert.ok((await client.getContract('weather@1', { range: '^1.0.0' })).ok);
  status = 304;
  const schema = await client.getSchema('x');
  assert.ok(schema.ok && schema.meta.revalidated304);
  const cached = await fetchJson(url, args);
  assert.ok(cached.ok && cached.meta.fromCache);
  assert.equal(seen.at(-1)?.get('if-none-match'), 'v1');
  status = 0;
  assert.ok((await client.getSchema('x')).ok);
  assert.equal((await client.getTemplate('unknown')).ok, false);
  const count = seen.length;
  r.put('config.json', { catalogs, catalogMode: 'local-only' });
  assert.ok((await fetchJson(url, args)).ok);
  assert.ok((await createCatalogClient({ env }).getSchema('x')).ok);
  assert.equal(seen.length, count);
});

test('invalid catalog sources fail discovery without network access', async (t) => {
  const { r, opts } = fixture(t);
  r.put('config.json', {
    catalogs: [
      { enabled: false },
      ...['broken', 'ftp://example.org', 'http://example.org'].map((source, i) => ({ source, id: String(i) })),
    ],
  });
  const result = await createCatalogClient(opts).discoverCatalogs();
  assert.equal(result.catalogs.length, 3);
  assert.ok(result.catalogs.every((c) => !c.ok && c.error));
});
test('registry fallback filters legacy attestations even when the server ignores filters', async (t) => {
  const { opts } = fixture(t);
  const record = {
    provider_id: 'weather',
    contract_id: id,
    contract_version: version,
    plugin_name: 'weather',
    plugin_version: version,
    repository_url: source,
    marketplace: null,
    tck_passed: true,
    tck_checks_passed: 3,
    tck_checks_total: 4,
    tck_sha256: 'digest',
    publisher_handle: 'example',
    trust: 'verified',
    summary: 'forecast',
    updated_at: 'today',
  };
  const normalized = Object.fromEntries(
    Object.entries(record).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), v])
  );
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(new URL(url).pathname);
    if (urls.length % 2) return Response.json({ error: 'unavailable' }, { status: 404 });
    return Response.json({
      providers: [
        null,
        {},
        { id: 'legacy', contract: id },
        record,
        { ...normalized, providerId: 'another' },
        { ...record, tck_passed: false },
      ],
    });
  });
  const args = { env: opts.env, registryUrl: 'https://registry.invalid' };
  const filtered = await fetchRegistryProviders({
    ...args,
    providerId: 'weather',
    trust: 'verified',
    contract: id,
    tckPassed: true,
  });
  assert.equal(filtered.count, 1);
  assert.equal(filtered.items[0]?.tckChecksPassed, 3);
  const all = await fetchRegistryProviders(args);
  assert.equal(all.count, 5);
  assert.equal(all.items[3]?.publisherHandle, 'example');
  assert.deepEqual(urls, [
    '/api/v0.1/providers',
    '/v0.1/providers/index.json',
    '/v0.1/providers/index.json',
    '/api/v0.1/providers',
  ]);
});

test('scheme handlers reject mismatched inputs and resolve org mirrors without a network', async (t) => {
  const { file, opts, resolver, r } = fixture(t);
  for (const handler of [new LocalRegistryUriHandler(), new DomainUriHandler(), new RegistryUriHandler()]) {
    assert.equal(handler.resolve('invalid', opts).ok, false);
  }
  assert.equal(resolveContractUri('').ok, false);
  for (const fn of [fetchContractFromUri, fetchTckFromUri, fetchVersionsFromUri])
    assert.equal((await fn('')).ok, false);
  assert.equal((await resolver.fetchVersions(file('other.json'))).ok, false);
  const env = {
    ...opts.env,
    HARNESS_SPI_CATALOG_URL: file('.well-known/harness-spi.json'),
    HARNESS_SPI_DOMAIN_MAP: 'null',
  };
  const org = resolver.resolve('@org/weather@1', { env });
  assert.ok(org.ok);
  assert.equal(org.locationKind, 'local-mirror');
  const domain = resolver.resolve('example.org/weather@1', { env });
  assert.ok(domain.ok);
  assert.equal(domain.authority, 'example.org');
  r.put('config.json', { catalogs: [{ id: 'invalid', source: 'http://example.org', priority: 1 }] });
  const first = { ...opts.env, HARNESS_SPI_CATALOG_DIR: r.root };
  for (const result of await Promise.all([
    resolver.fetchVersions('weather@1', { env: first }),
    resolver.fetchTck('weather@1', { env: first }),
  ])) {
    assert.equal(result.ok, false);
    assert.equal('code' in result && result.code, 'PERMISSION_DENIED');
  }
});

test('registry validation reports malformed indexes independently and rejects escaping endpoints', (t) => {
  const { r } = fixture(t);
  const wk = '.well-known/harness-spi.json';
  r.put(wk, '{');
  assert.match(validateStaticRegistry(r.root).errors.join(' '), /Invalid .*well-known/);
  r.put(wk, { jwks: { keys: [] }, endpoints: { llms: '../outside' } });
  for (const name of [
    'contracts/index',
    'providers/index',
    'tck/index',
    'search-index',
    'integrity',
    'integrity.sig',
  ])
    r.put('v0.1/' + name + '.json', '{');
  const errors = validateStaticRegistry(r.root).errors.join(' ');
  for (const path of [
    'contracts/index',
    'providers/index',
    'tck/index',
    'search-index',
    'integrity',
    'integrity.sig',
  ])
    assert.ok(errors.includes('Invalid /v0.1/' + path), errors);
});

test('remote integrity errors stop TCK, domain and schema fallbacks', async (t) => {
  const { r, opts, resolver } = fixture(t);
  const env = { ...opts.env, AUTH: 'fixture' };
  r.put('config.json', {
    catalogs: [
      { id: 'primary', source, domains: ['example.org'], authTokenEnv: 'AUTH' },
      { id: 'default', source, authTokenEnv: 'AUTH' },
    ],
  });
  const headers: Headers[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    headers.push(new Headers(init?.headers));
    const path = new URL(url).pathname;
    if (path.endsWith('harness-spi.json'))
      return Response.json({ jwks: { keys: [{}] }, endpoints: { contracts: '/contracts' } });
    if (path.endsWith('integrity.sig.json')) return new Response('{');
    if (path.endsWith('integrity.json'))
      return Response.json({ files: { '/v0.1/schemas/x.schema.json': 'wrong' } });
    return Response.json({ id });
  });
  const raw = await fetchJson('https://catalog.invalid/item', { env, authTokenEnv: 'AUTH' });
  assert.ok(!raw.ok);
  assert.equal(raw.code, 'INTEGRITY_MISMATCH');
  assert.equal(headers.length, 4);
  assert.ok(headers.every((h) => h.get('authorization') === 'Bearer fixture'));
  for (const result of await Promise.all([
    resolver.fetchTck('weather@1', { env, version }),
    resolver.fetchContract('example.org/weather@1', { env }),
  ]))
    assert.equal('code' in result && result.code, 'INTEGRITY_MISMATCH', JSON.stringify(result));
  const schema = await createCatalogClient({ env }).getSchema('x');
  assert.ok(!schema.ok);
  assert.equal(schema.code, 'INTEGRITY_MISMATCH');
});

test('TCK fallback uses floating suites only after missing revisions and checks mirror integrity', async (t) => {
  const { r, opts } = fixture(t);
  const env = { ...opts.env, HARNESS_SPI_CATALOG_DIR: r.root };
  const client = createCatalogClient({ env });
  const path = 'v0.1/tck/weather@1.tck.json';
  assert.equal((await client.getTckSuite('weather@1', { version })).ok, false);
  r.put(path, { version });
  const result = await client.getTckSuite('weather@1', { version });
  assert.ok(result.ok && result.meta?.fallbackFloating);
  r.put('v0.1/integrity.json', { files: { ['/' + path]: 'wrong' } });
  assert.equal((await client.getTckSuite('weather@1', { version })).code, 'INTEGRITY_MISMATCH');
});
test('catalog discovery tolerates sparse manifests and distinguishes bad responses from failed projections', async (t) => {
  const { r, opts } = fixture(t);
  r.put('config.json', { catalogs: [{ id: 'official', source, verifyIntegrity: false }] });
  const client = createCatalogClient(opts);
  let mode = 'sparse';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const location = new URL(url);
    if (location.pathname.endsWith('harness-spi.json'))
      return Response.json(
        mode === 'sparse'
          ? {}
          : {
              endpoints: { contracts: '/custom' },
              capabilities: { read: true },
              integrity: { manifestSha256: 'digest' },
            }
      );
    if (mode === 'missing') return new Response('', { status: 404 });
    if (location.pathname.endsWith('/bundle')) return Response.json({ ok: false, error: 'bundle rejected' });
    if (location.pathname.includes('/contracts/weather')) return Response.json({ id: 'weather@1', version });
    if (location.pathname.includes('/schemas/')) return new Response('{');
    if (location.pathname.endsWith('/search')) return Response.json({ ok: true, results: [] });
    if (location.search) return new Response('', { status: 404 });
    return Response.json({});
  });
  for (mode of ['sparse', 'missing']) {
    const discovered = await client.discoverCatalogs();
    assert.ok(discovered.ok);
    assert.deepEqual(discovered.contracts, []);
  }
  mode = 'sparse';
  const bad = await client.getSchema('');
  assert.ok(!bad.ok);
  assert.match(bad.error, /Invalid JSON/);
  assert.ok((await client.searchFramework()).ok);
  const bundle = await client.getConstructionBundle({ contractId: 'weather@1' });
  assert.ok(!bundle.ok);
  assert.equal(bundle.error, 'bundle rejected');
  const base = await client.getBaseObject('example', { fields: 'id' });
  assert.ok(base.ok);
  assert.equal(base.meta.source, 'http');
});

test('construction plans use the contract channel for sparse bundles and preserve projected metadata', async (t) => {
  const { opts } = fixture(t);
  const env = { ...opts.env, HARNESS_SPI_CATALOG_URL: source, HARNESS_SPI_SKIP_INTEGRITY: '1' };
  const contractId = 'weather@1';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/bundle'))
      return Response.json({ ok: true, contract: { cardinality: 'singleton', failMode: 'closed' } });
    if (path.includes('/base-objects/')) return Response.json({ id: 'codec' });
    return Response.json({});
  });
  for (const role of ['consumer', 'provider'] as const) {
    const result = await planPluginConstruction({ ...opts, env, contractId, role, transport: 'static' });
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.plan.contractVersion, version);
    assert.equal(result.plan.contract, contractId);
    assert.deepEqual(result.plan.features, []);
    assert.deepEqual(result.plan.files, []);
    assert.deepEqual(result.plan.aiHints, {});
  }
  const projected = await createCatalogClient({ env }).getBaseObject('codec', { lang: 'go' });
  assert.ok(projected.ok);
  assert.equal(projected.meta.source, 'http-projected');
});
