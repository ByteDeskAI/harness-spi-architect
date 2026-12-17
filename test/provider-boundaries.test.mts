import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, relative } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';
import { FixtureRepo } from './fixture-repo.mts';
import { SessionBinding, supportsMentions } from '../runtime/lib/invocation-policy.mts';
import { defineProvider } from '../runtime/lib/provider-base.mts';
import { IpcTransport } from '../runtime/lib/transports.mts';
import {
  createSpiEvent,
  dispatchContractEvent,
  isEventSuppressed,
  registerSubscription,
} from '../runtime/lib/events.mts';
import { compareSemver, maxSatisfying } from '../runtime/lib/semver.mts';
import { checkDescriptorPermissions } from '../runtime/lib/paths.mts';
import { SpiContainer, listProviders } from '../runtime/lib/container.mts';
import { validateCapabilitiesManifest, validateWireOrEventEnvelope } from '../runtime/lib/validators.mts';
import { ContractUriResolver } from '../runtime/lib/uri-resolver.mts';
import { runCliAction } from '../runtime/lib/cli-core.mts';
import { initContractScaffold } from '../runtime/lib/contracts-lifecycle.mts';
import { checkDescriptorHealth } from '../runtime/lib/container.mts';
import { StaticTransport } from '../runtime/lib/transports.mts';
import { generateLockfile } from '../runtime/lib/lockfile.mts';

test('replayed proofs are denied across sweeps and expired entries release capacity', (t) => {
  assert.equal(supportsMentions({ features: ['mentions'] }), false);
  const binding = SessionBinding.from({ HARNESS_SPI_SESSION_BINDING: 'b'.repeat(64) });
  assert.ok(binding);
  let now = 1800000000000;
  t.mock.method(Date, 'now', () => now);
  const req = { contract: 'agent-messaging@1', spi: '0.2', id: 'request', op: 'status', params: {} } as const;
  assert.equal(binding.verify(req, req.contract)?.code, 'SESSION_MISMATCH');
  function proof(id: number) {
    const traceId = now + '_' + id.toString(16).padStart(32, '0');
    const sessionBinding = binding?.sign({ ...req, context: { traceId } });
    return { ...req, context: { traceId, sessionBinding } };
  }
  const first = proof(0);
  assert.equal(binding.verify(first, req.contract), null);
  now += 2000;
  assert.equal(binding.verify(proof(1), req.contract), null);
  assert.equal(binding.verify(first, req.contract)?.code, 'PERMISSION_DENIED');
  now += 60001;
  assert.equal(binding.verify(proof(2), req.contract), null);
  assert.equal(binding.verify(first, req.contract)?.code, 'PERMISSION_DENIED');
});

test('messaging socket refuses absent credentials and invalid session signatures', async (t) => {
  const r = new FixtureRepo(t);
  const contract = 'agent-messaging@1';
  const provider = defineProvider({
    contract,
    contractVersion: '1.3.0',
    id: 'demo',
    handlers: {},
    execConfig: { command: 'fixture' },
  });
  const file = join(r.root, 's');
  assert.throws(() => provider.serveUnixSocket(file, { env: r.env }), /SESSION_BINDING/);
  const env = { ...r.env, HARNESS_SPI_SESSION_BINDING: 'b'.repeat(64) };
  const server = await provider.serveUnixSocket(file, { env });
  t.after(() => server.close());
  const sign = SessionBinding.prototype.sign;
  t.mock.method(
    SessionBinding.prototype,
    'sign',
    function (this: SessionBinding, req: Parameters<typeof sign>[0]) {
      return req.context?.sessionBinding ? sign.call(this, req) : 'a'.repeat(64);
    }
  );
  const out = await new IpcTransport().invoke({
    descriptor: provider.buildDescriptor(),
    config: { protocol: 'unix', socketPath: file, sessionBound: true },
    op: 'status',
    params: {},
    context: {},
    env,
    defaultTimeoutMs: 2000,
  });
  assert.equal(out.error?.code, 'SESSION_MISMATCH');
  assert.equal(out.notDispatched, true);
});

test('event dispatcher reports synchronous launch errors from legacy subscriptions', (t) => {
  const r = new FixtureRepo(t),
    env = { ...r.env, HARNESS_SPI_HOME: r.root };
  const contract = 'weather@1';
  const registration = registerSubscription(
    contract,
    { id: 'subscriber', filter: JSON.parse('null'), delivery: { transport: 'exec', command: 'fixture' } },
    { env }
  );
  r.put(relative(r.root, registration.file), {
    ...registration.subscription,
    delivery: { transport: 'exec', command: 'fixture' },
  });
  assert.equal(isEventSuppressed(JSON.parse('{}'), { env }), false);
  const event = createSpiEvent({ contract, type: 'rain', source: 'station', data: {} });
  for (const failure of [Error('spawn failed'), 'spawn failed']) {
    const spawn = t.mock.method(childProcess, 'spawn', () => {
      throw failure;
    });
    syncBuiltinESMExports();
    try {
      const out = dispatchContractEvent(event, { env, ignoreCooldown: true });
      assert.equal(out.dispatched[0]?.error, 'spawn failed');
    } finally {
      spawn.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test('provider listings handle replaced directories and failed permission probes', (t) => {
  const r = new FixtureRepo(t),
    env = { ...r.env, HARNESS_SPI_HOME: r.root };
  const contract = 'weather@1';
  r.put('contracts/weather@1/providers', 'unexpected');
  assert.deepEqual(listProviders(contract, { env }), []);
  const file = join(r.root, 'probe');
  r.put('probe', '');
  for (const failure of [Error('denied'), 'denied']) {
    const stat = t.mock.method(fs, 'lstatSync', () => {
      throw failure;
    });
    try {
      assert.match(checkDescriptorPermissions(file).reason ?? '', /denied/);
    } finally {
      stat.mock.restore();
    }
  }
});

test('version comparison accepts numeric cores and ignores malformed candidate collections', () => {
  const core = JSON.parse('{"major":1,"minor":2,"patch":3}');
  assert.equal(compareSemver(core, core), 0);
  assert.equal(maxSatisfying(JSON.parse('{}'), '*'), null);
  assert.equal(maxSatisfying(JSON.parse('[{"major":1,"minor":2,"patch":3,"prerelease":[]}]'), '*'), null);
});

test('contract validation and generation handle incomplete catalogs and absent suites', async (t) => {
  const r = new FixtureRepo(t);
  const env = { ...r.env, HARNESS_SPI_HOME: r.root, HARNESS_SPI_CATALOG_DIR: r.root };
  const opts = { cwd: r.root, env };
  const contract = 'weather@1';
  const spec = initContractScaffold({ contractId: contract, dir: join(r.root, 'source') }).contract;
  const resolve = t.mock.method(ContractUriResolver.prototype, 'fetchContract', async () => ({ ok: false }));
  const failed = await runCliAction('codegen', { contract }, opts);
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? '', /weather/);
  resolve.mock.restore();
  t.mock.method(ContractUriResolver.prototype, 'fetchContract', async () => ({
    ok: true,
    contract: { ...spec, events: undefined },
  }));
  t.mock.method(ContractUriResolver.prototype, 'fetchTck', async () => ({ ok: false }));
  const generated = await runCliAction('codegen', { contract }, opts);
  assert.ok(generated.ok, JSON.stringify(generated));
  r.put('caps.json', {});
  const caps = await validateCapabilitiesManifest('caps.json', opts);
  assert.equal(caps.ok, false);
  const event = await validateWireOrEventEnvelope(
    { spi: '0.2', id: 'e', contract, type: 'missing', data: {} },
    { ...opts, kind: 'event' }
  );
  assert.equal(event.ok, false);
  t.mock.method(SpiContainer.prototype, 'invokeSingleton', async () => ({ ok: true, result: { data: [1, 2] } }));
  const compared = await runCliAction('compare', { contract, op: 'read', providers: ['auto', 'builtin'] }, opts);
  assert.equal(compared.ok, true);
  assert.equal(compared.summary.identicalOutputs, true);
});

test('legacy providers without feature metadata cannot satisfy a required feature', async (t) => {
  const r = new FixtureRepo(t);
  const env = { ...r.env, HARNESS_SPI_HOME: r.root };
  const contract = 'weather@1';
  const descriptor = {
    contract,
    id: 'station',
    spiVersion: '0.2',
    transport: 'static',
    static: { read: { temp: 1 } },
  };
  const path = 'contracts/weather@1/providers/station.json';
  r.put(path, descriptor);
  const container = new SpiContainer({ env, workspaceRoot: r.root });
  const denied = await container.invokeSingleton(contract, 'read', {}, { requiredFeatures: ['rain'] });
  assert.equal(denied.ok, false);
  const allowed = await container.invokeSingleton(contract, 'read', {});
  assert.ok(allowed.ok, JSON.stringify(allowed));
  assert.deepEqual(allowed.features, []);
  t.mock.method(ContractUriResolver.prototype, 'fetchContract', async () => ({
    ok: true,
    contract: { id: contract },
  }));
  t.mock.method(ContractUriResolver.prototype, 'fetchTck', async () => ({ ok: false }));
  const lock = await generateLockfile({
    env,
    workspaceRoot: r.root,
    contracts: [contract],
    includeProviders: true,
  });
  assert.ok(lock.ok);
  assert.deepEqual(lock.lockfile.contracts[contract]?.providers?.station, {});
  t.mock.method(container, 'invokeDescriptor', async () => ({ ok: false }));
  const fallback = await container.invokeSingleton(
    contract,
    'read',
    {},
    { failMode: 'fail-open', fallback: async () => ({ temp: 0 }) }
  );
  assert.equal(fallback.warning, 'provider failed');
  const collection = await container.invokeCollection(contract, 'read', {});
  assert.equal(collection.errors[0]?.transport, 'static');
});

test('hybrid health defers only the bound socket and preserves failures from sparse drivers', async (t) => {
  const r = new FixtureRepo(t);
  const env = { ...r.env, HARNESS_SPI_HOME: r.root };
  const descriptor = {
    contract: 'weather@1',
    id: 'station',
    spiVersion: '0.2',
    transport: 'hybrid',
    features: [],
    health: { mode: 'socket-exists', path: join(r.root, 'absent') },
    transports: {
      static: { read: {} },
      ipc: { protocol: 'unix', sessionBound: true, socketPath: join(r.root, 'socket') },
    },
  } as const;
  assert.equal(checkDescriptorHealth(descriptor, env).status, 'stale');
  const container = new SpiContainer({ env });
  const health = t.mock.method(StaticTransport.prototype, 'checkHealth', () => ({ ok: false, status: 'stale' }));
  const broken = { ...descriptor, health: undefined, transports: { static: descriptor.transports.static } };
  assert.match(checkDescriptorHealth(broken, env).reason ?? '', /stale/);
  health.mock.restore();
  t.mock.method(StaticTransport.prototype, 'invoke', async () => ({ ok: false }));
  const entry = {
    contract: broken.contract,
    id: broken.id,
    descriptor: broken,
    file: '',
    health: checkDescriptorHealth(broken, env),
    permissions: { ok: true },
  };
  const out = await container.invokeDescriptor(entry, 'read', {});
  assert.equal(out.error?.code, 'UNAVAILABLE');
  const empty = await container.invokeDescriptor(
    { ...entry, descriptor: { ...broken, transports: undefined } },
    'read',
    {}
  );
  assert.equal(empty.error?.code, 'UNAVAILABLE');
});

test('optional middleware and injected providers tolerate vacant slots', async (t) => {
  const r = new FixtureRepo(t);
  const container = new SpiContainer({
    env: r.env,
    injected: { 'harness-discovery@1': undefined },
    middlewares: new Array<import('../runtime/lib/strategies.mts').SpiInvocationMiddleware>(1),
  });
  const providers = Array.from({ length: 2 }, () => ({ id: 'demo', invoke: async () => ({ ok: true }) }));
  delete providers[0];
  container.inject('weather@1', providers);
  const out = await container.invokeSingleton('weather@1', 'read', {});
  assert.equal(out.provider, 'demo');
});
