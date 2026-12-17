import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ContractUriResolver,
  RegistryUriHandler,
  fetchJsonFromResolvedLocation as read,
  type RawUriFetchFailure,
} from '../runtime/lib/uri-resolver.mts';
import type { ContractUriResolution, ResolvedContractUri } from '../runtime/lib/types.mts';
import { createCatalogClient } from '../runtime/lib/catalog-client.mts';
import { FixtureRepo } from './fixture-repo.mts';

const id = 'weather@1',
  version = '1.0.0',
  source = 'https://weather.invalid/.well-known/harness-spi.json';
function setup(t: TestContext) {
  const repo = new FixtureRepo(t);
  const env = { ...repo.env, HARNESS_SPI_HOME: repo.root };
  const opts = { cwd: repo.root, env };
  return {
    repo,
    opts,
    file: (path: string) => pathToFileURL(join(repo.root, path)).href,
    resolver: new ContractUriResolver(opts),
  };
}
class Routes extends RegistryUriHandler {
  routes: ContractUriResolution[] = [];
  override resolveCandidates(): ContractUriResolution[] {
    return this.routes;
  }
  override fetchJson(): RawUriFetchFailure {
    return { ok: false, error: 'revoked', code: 'PERMISSION_DENIED' };
  }
}
test('registry extensions distinguish no routes, denied fallback, and unsupported version discovery', async (t) => {
  const { opts, resolver } = setup(t);
  const base = resolver.resolve(id);
  assert.ok(base.ok);
  const handler = new Routes();
  const routed = new ContractUriResolver({ ...opts, handlers: [handler] });
  assert.equal(routed.resolve(id).ok, false);
  for (const result of await Promise.all([
    routed.fetchVersions(id),
    routed.fetchContract(id),
    routed.fetchTck(id),
  ]))
    assert.match(result.error ?? '', /Cannot resolve/);
  handler.routes = [base];
  assert.equal((await routed.fetchVersions(id)).error, 'revoked');
  const limited: ResolvedContractUri = {
    ...base,
    resolvedVersionsUri: null,
    resolvedTckUri: null,
    contractId: null,
  };
  handler.routes = [limited];
  assert.match((await routed.fetchTck(id)).error ?? '', /not found/);
  handler.routes = [
    { ...limited, requestedVersion: version },
    { ok: false, error: 'missing' },
  ];
  assert.equal((await routed.fetchTck(id)).ok, false);
  handler.routes = [
    { ...limited, contractId: id, requestedVersion: version },
    { ok: false, error: 'missing' },
  ];
  assert.equal((await routed.fetchTck(id)).ok, false);
  handler.routes = [
    limited,
    { ok: false, error: 'missing' },
    { ok: false, code: 'PERMISSION_DENIED', error: 'blocked' },
  ];
  assert.equal((await routed.fetchTck(id)).error, 'blocked');
  assert.equal((await routed.fetchVersions(id)).error, 'blocked');
});
test('file-backed routes handle incomplete version metadata and re-resolve after range selection', async (t) => {
  const { opts, file, repo, resolver } = setup(t);
  const handler = new Routes();
  const routed = new ContractUriResolver({ ...opts, handlers: [handler] });
  const base = resolver.resolve(file('contract.json'));
  assert.ok(base.ok);
  const local = {
    ...base,
    locationKind: 'local-registry',
    localRootDir: repo.root,
    localVersionsPath: join(repo.root, 'versions.json'),
    resolvedVersionsUri: null,
    contractId: null,
  };
  handler.routes = [local];
  repo.put('contract.json', {});
  assert.equal((await routed.fetchVersions(id)).ok, false);
  repo.put('1.0.0-beta.1/contract.json', {});
  const versions = await routed.fetchVersions(id);
  assert.equal(versions.latestStable, null);
  assert.equal(versions.meta?.resolvedUri, '');
  repo.put('versions.json', { versions: [] });
  assert.equal((await routed.fetchVersions(id)).meta?.resolvedUri, '');
  handler.routes = [{ ...local, requestedRange: '^1.0.0' }];
  assert.match((await routed.fetchContract(id)).error ?? '', /none/);
  repo.put('versions.json', { versions: [version] });
  const routes = handler.routes;
  for (const candidates of [
    [],
    [
      { ok: false, error: 'gone' },
      { ok: false, code: 'PERMISSION_DENIED', error: 'blocked' },
    ],
  ] satisfies ContractUriResolution[][]) {
    let count = 0;
    const mock = t.mock.method(handler, 'resolveCandidates', () => (++count > 2 ? candidates : routes));
    const result = await routed.fetchContract(id);
    assert.match(result.error ?? '', candidates.length ? /blocked/ : /Failed to fetch/);
    mock.mock.restore();
  }
});
test('uri integrity checks use revision digests in incomplete mirrors and network catalogs', async (t) => {
  const { repo, file, opts, resolver } = setup(t);
  const rel = 'v0.1/contracts/weather@1/1.0.0/contract.json';
  const versions = { versions: [{ version, contractSha256: 'wrong' }] };
  repo.put(rel, { version });
  repo.put('versions.json', versions);
  repo.put('.well-known/harness-spi.json', {});
  repo.put('v0.1/integrity.sig.json', {});
  for (const manifest of [{}, { files: {} }]) {
    repo.put('v0.1/integrity.json', manifest);
    const result = await read(file(rel), {
      ...opts,
      integrityUri: file('v0.1/integrity.json'),
      versionsUri: file('versions.json'),
    });
    assert.ok(!result.ok);
    assert.equal(result.code, 'INTEGRITY_MISMATCH');
  }
  const projection = await resolver.fetchContract(file(rel), { fields: 'version,unknown' });
  assert.deepEqual(projection.contract, { version });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/versions.json')) return Response.json(versions);
    if (url.endsWith('/integrity.json')) return Response.json({});
    if (url.endsWith('contract.json')) return Response.json({ version });
    if (url.endsWith('/unavailable')) throw 'unavailable';
    return new Response(null, { status: 404 });
  });
  for (const url of ['ftp://weather.invalid', 'https://weather.invalid/unavailable'])
    assert.equal((await read(url, opts)).ok, false);
  assert.ok((await read('https://weather.invalid/' + rel, { ...opts, query: { empty: null } })).ok);
  const remote = await read('https://weather.invalid/' + rel, opts);
  assert.ok(!remote.ok);
  assert.equal(remote.code, 'INTEGRITY_MISMATCH');
});
test('bad scoped sources fall through, duplicate sources collapse and domain discovery tolerates sparse indexes', async (t) => {
  const { repo, resolver } = setup(t);
  const bad = { source: 'bad', id: 'missing' },
    scope = { source, id: 'chosen', scopes: [id] };
  repo.put('config.json', {
    catalogs: [bad, { ...bad, scopes: [id] }, scope, scope],
    domainResolvers: { 'weather.invalid': {} },
  });
  const resolved = resolver.resolve(id);
  assert.ok(resolved.ok);
  assert.deepEqual(resolved.candidateCatalogs, ['chosen', 'official']);
  assert.ok(resolver.resolve('spi://@org/weather@1').ok);
  for (const data of [null, {}, { items: [{ id }] }]) {
    t.mock.method(globalThis, 'fetch', async (url: string) =>
      Response.json(
        url.endsWith('harness-spi.json')
          ? data
            ? { endpoints: { contracts: '/index' } }
            : {}
          : url.endsWith('index')
            ? data
            : { version }
      )
    );
    const result = await resolver.fetchContract('weather.invalid/weather@1');
    assert.equal(result.contract?.version, version);
    t.mock.restoreAll();
  }
  repo.put('config.json', null);
  assert.ok(resolver.resolve(id).ok);
});
test('local installs accept standalone prerelease files and rebuild incomplete version lists', async (t) => {
  const { repo, resolver } = setup(t);
  const local = 'local/weather@1';
  repo.put('contract.json', { id: local, version: '1.0.0-beta.1' });
  repo.put('local-contracts/local__weather@1/versions.json', {});
  const result = resolver.installLocal(join(repo.root, 'contract.json'));
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal((await resolver.fetchVersions(local)).latestStable, null);
});
test('sparse remote search, bundle fallback and offline misses remain distinct', async (t) => {
  const { repo, opts } = setup(t);
  repo.put('config.json', { catalogs: [{ source, verifyIntegrity: false }] });
  const client = createCatalogClient(opts);
  let partial = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('/search?'))
      return Response.json(partial ? {} : { ok: true, filters: { offset: 2 }, results: [] });
    if (url.endsWith('weather@1.json')) return Response.json({ id, version });
    if (url.includes('/providers/')) return Response.json({ items: [{ id: 'a', contract: id }] });
    if (url.includes('templates')) throw 'offline';
    return new Response(null, { status: 404 });
  });
  const search = await client.searchFramework({ q: 'example' });
  assert.ok(search.ok);
  assert.equal(search.totalMatches, 0);
  assert.equal((await client.listProviders()).ok, true);
  assert.equal((await client.getPattern('')).ok, false);
  assert.equal((await client.getTemplate('')).ok, false);
  const bundle = await client.getConstructionBundle({ contractId: id });
  assert.ok(bundle.ok, JSON.stringify(bundle));
  assert.equal(bundle.meta?.source, 'uri-remote-bundle');
  partial = true;
  assert.equal((await client.searchFramework()).ok, false);
  repo.put('local-contracts/readme', 'test');
  repo.put('local-contracts/unfinished/readme', 'test');
  repo.put('config.json', { catalogMode: 'local-only', catalogs: [{ source }] });
  const offline = createCatalogClient(opts);
  assert.equal((await offline.searchFramework()).ok, false);
});
