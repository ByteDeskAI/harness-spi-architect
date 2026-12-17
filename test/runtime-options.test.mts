import test from 'node:test';
import assert from 'node:assert/strict';
import { FixtureRepo } from './fixture-repo.mts';
import { handleRpc } from '../runtime/lib/mcp.mts';
import { executeCliArgv, runCliAction } from '../runtime/lib/cli-core.mts';
import { SpiContainer } from '../runtime/lib/container.mts';
import { ContractUriResolver } from '../runtime/lib/uri-resolver.mts';
import {
  generateRegistryKeypair,
  exportPublicJwks,
  signPayload,
  verifyPayloadSignature,
} from '../runtime/lib/signing.mts';
import { generateKeyPairSync } from 'node:crypto';
import { fetchRegistryProviders, fetchRegistryFeed, diffContracts } from '../runtime/lib/contracts-lifecycle.mts';
import { registerProvider } from '../runtime/lib/container.mts';
import { checkDescriptorPermissions, resolveProviderEntrypointFile } from '../runtime/lib/paths.mts';
import { join } from 'node:path';

test('embedded MCP routes minimal calls in a fresh offline workspace', async (t) => {
  const repo = new FixtureRepo(t);
  const env = { ...repo.env, HARNESS_SPI_HOME: repo.root, HARNESS_SPI_CATALOG_DIR: repo.root };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'offline' }, { status: 403 }));
  for (const name of [
    'validate_plugin',
    'bind',
    'tck_verify',
    'doctor',
    'config_catalog_add',
    'registry_build',
    'auth_register',
    'auth_tokens',
    'providers_directory',
    'providers_attest',
    'lock_generate',
    'app_save_binding',
  ]) {
    const reply = await handleRpc(
      {
        id: 1,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { name: 'spi_' + name, arguments: { action: 'create', contract: 'weather@1', tck_passed: false } },
      },
      { defaultCwd: repo.root, env }
    );
    assert.equal(reply?.error, undefined, name);
    assert.ok(reply?.result?.structuredContent, name);
    assert.equal(
      Boolean(reply.result.isError),
      [
        'validate_plugin',
        'config_catalog_add',
        'auth_register',
        'auth_tokens',
        'providers_directory',
        'providers_attest',
      ].includes(name),
      name
    );
  }
  for (const error of [Error('invalid argument'), 'malformed']) {
    const reply = await handleRpc(
      {
        id: 2,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          name: 'spi_contract_get',
          arguments: {
            get id(): string {
              throw error;
            },
            get contract(): string {
              throw error;
            },
          },
        },
      },
      { defaultCwd: repo.root, env }
    );
    assert.equal(reply?.result?.isError, true);
  }
});
test('embedded CLI reports partial pipeline stages and missing invocation metadata', async (t) => {
  const repo = new FixtureRepo(t),
    opts = { cwd: repo.root, env: { ...repo.env, HARNESS_SPI_HOME: repo.root } };
  const contract = 'dlp-sanitizer@0.1';
  t.mock.method(ContractUriResolver.prototype, 'fetchContract', async () => ({
    ok: true,
    contract: { cardinality: 'pipeline' },
  }));
  t.mock.method(SpiContainer.prototype, 'invokePipeline', async () => ({
    ok: true,
    verdict: { decision: 'unrecognized', reason: 'review', failClosed: true },
    stages: [{ ok: false }, { ok: true, result: {} }],
  }));
  const scan = await runCliAction('invoke', { contract, op: 'scan-payload', validateOutput: false }, opts);
  assert.ok(scan.ok);
  assert.match(JSON.stringify(scan.output), /"reason":"review"/);
  const redact = await runCliAction(
    'invoke',
    { contract, op: 'redact-payload', params: { text: 'test' }, validateOutput: false },
    opts
  );
  assert.ok(redact.ok);
  assert.match(JSON.stringify(redact.output), /"changed":false/);
  t.mock.method(SpiContainer.prototype, 'invokeSingleton', async () => ({ ok: false }));
  const missing = await runCliAction('invoke', { contract, op: 'read', provider: 'mock', mockResult: {} }, opts);
  assert.equal(missing.ok, false);
  assert.equal(missing.provider, 'inline-mock');
  const compared = await runCliAction('compare', { contract, op: 'read', providers: ['mock'] }, opts);
  assert.equal(compared.ok, false);
  assert.ok((await executeCliArgv(['--help'])).ok);
});
test('registry negotiation supports old feed and provider formats without real network requests', async (t) => {
  const r = new FixtureRepo(t);
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    url.endsWith('feed.json') ? new Response(null, { status: 404 }) : Response.json({ items: [] })
  );
  const providers = await fetchRegistryProviders();
  assert.equal(providers.count, 0);
  r.put('.well-known/harness-spi.json', {});
  r.put('v0.1/contracts/index.json', { items: [{ id: 'weather@1' }] });
  const feed = await fetchRegistryFeed({
    registryUrl: 'https://sample.invalid',
    env: { ...r.env, HARNESS_SPI_HOME: r.root, HARNESS_SPI_CATALOG_DIR: r.root },
  });
  assert.equal(feed.source, 'catalog-fallback');
  assert.match(JSON.stringify(feed.items), /1.0.0/);
});
test('sparse historic contract records can be compared without optional sections', () => {
  const basic = { id: 'weather@1', version: '1.0.0' };
  const variants = [
    basic,
    { ...basic, events: [{ type: 'change' }] },
    {
      ...basic,
      operations: {
        read: {
          inputSchema: { required: ['missing'], additionalProperties: { type: 'string' } },
          outputSchema: { type: 'object', additionalProperties: true },
        },
      },
    },
    {
      ...basic,
      operations: {
        read: {
          inputSchema: { type: 'object', additionalProperties: true },
          outputSchema: { type: 'object', required: ['unknown'] },
        },
      },
    },
  ];
  for (const before of variants)
    for (const after of variants) {
      const result = diffContracts(JSON.parse(JSON.stringify(before)), JSON.parse(JSON.stringify(after)));
      assert.equal(result.ok, result.requiredBump === 'none');
      assert.ok(Array.isArray(result.breaking));
    }
});
test('manifest verification rejects missing fields, unsupported curves and corrupted key material', () => {
  const key = generateRegistryKeypair('demo');
  const keys = exportPublicJwks([key]);
  const signature = signPayload('data', key.privateKeyPem, key.kid);
  assert.throws(() => signPayload('data', key.privateKeyPem, ' '), /non-empty/);
  const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  assert.throws(
    () =>
      exportPublicJwks([
        { kid: 'other', publicKeyPem: other.publicKey.export({ format: 'pem', type: 'spki' }).toString() },
      ]),
    /Ed25519/
  );
  for (const patch of [
    { alg: undefined },
    { alg: 'unknown' },
    { curve: 'unknown' },
    { kid: '' },
    { signature: '' },
  ]) {
    const result = verifyPayloadSignature('data', JSON.parse(JSON.stringify({ ...signature, ...patch })), keys);
    assert.equal(result.ok, false);
  }
  assert.equal(verifyPayloadSignature('data', JSON.parse('null'), keys).ok, false);
  for (const x of ['', 'invalid']) {
    assert.equal(verifyPayloadSignature('data', signature, { keys: [{ ...key.publicJwk, x }] }).ok, false);
  }
  assert.equal(verifyPayloadSignature('data', signature, { keys: [] }).ok, false);
});
test('descriptor lookup rejects absent or mismatched owners and skips non-file entry points', (t) => {
  const r = new FixtureRepo(t);
  const file = join(r.root, 'descriptor');
  assert.equal(checkDescriptorPermissions(file).ok, false);
  r.put('descriptor', {});
  const uid = process.getuid;
  assert.ok(uid);
  process.getuid = () => -1;
  try {
    assert.match(checkDescriptorPermissions(file).reason ?? '', /uid mismatch/);
  } finally {
    process.getuid = uid;
  }
  assert.throws(() => registerProvider(JSON.parse('null'), { env: r.env }), /object/);
  for (const exec of [{ command: r.root }, { command: '', args: ['--verbose', r.root] }]) {
    assert.equal(
      resolveProviderEntrypointFile(
        { spiVersion: '0.2', contract: 'weather@1', id: 'weather', transport: 'exec', features: [], exec },
        r.env
      ),
      null
    );
  }
});
