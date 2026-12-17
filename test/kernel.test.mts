import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SpiContainerBuilder } from '../runtime/lib/container.mts';
import {
  createKernel,
  type KernelErrorCode, type KernelPolicy, type KernelPorts, type KernelRequest, type KernelResult,
} from '../lib/kernel.mts';

interface Message { readonly text: string }
interface Receipt { readonly accepted: boolean }
function isMessage(value: unknown): value is Message {
  return typeof value === 'object' && value !== null && 'text' in value && typeof value.text === 'string';
}
function isReceipt(value: unknown): value is Receipt {
  return typeof value === 'object' && value !== null && 'accepted' in value && typeof value.accepted === 'boolean';
}

const policy: KernelPolicy = {
  contract: 'local/announce@1', op: 'publish', provider: 'fixture', callers: ['host'],
  boundary: 'internal', guards: ['policy'], redactors: ['privacy'], timeoutMs: 1500,
  contractVersion: '1.2.0',
};
const request: KernelRequest<Message> = {
  caller: 'host', contract: policy.contract, op: policy.op, provider: policy.provider,
  params: { text: 'sensitive' },
};
const ports: KernelPorts<Message, Message> = {
  input: isMessage, output: isMessage,
  guards: [{ id: 'policy', evaluate: () => ({ decision: 'allow' }) }],
  redactors: [{
    id: 'privacy', redact: (_ctx, payload) => ({
      clean: true, redactedPayload: { text: payload.text.replaceAll('sensitive', 'safe') },
    }),
  }],
  internal: { id: 'fixture', invoke: (_op, params) => ({ text: params.text + ':sensitive' }) },
};

function denied<O>(reply: KernelResult<O>, code: KernelErrorCode): void {
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, code);
  assert.doesNotMatch(JSON.stringify(reply), /sensitive/);
}

test('guards and redaction run on both sides of dispatch in required order', async () => {
  const calls: string[] = [];
  const kernel = createKernel<Message, Message>({ ...policy, guards: ['policy', 'second'] }, {
    ...ports,
    guards: ['second', 'policy'].map(id => ({
      id,
      evaluate: (ctx, msg) => {
        calls.push(id + ':' + ctx.direction + ':' + msg.text);
        return { decision: 'allow' };
      },
    })),
  });
  assert.deepEqual(kernel.health(), { ok: true });
  const response = await kernel.invoke(request);
  assert.equal(response.ok, true);
  assert.equal(response.result.text, 'safe:safe');
  assert.deepEqual(calls, [
    'policy:request:sensitive', 'second:request:sensitive',
    'policy:response:safe:sensitive', 'second:response:safe:sensitive',
  ]);
  assert.deepEqual(response.trace.stages, [
    'authorize', 'input', 'request-guard', 'request-redaction',
    'dispatch', 'output', 'response-guard', 'response-redaction', 'complete',
  ]);
  assert.doesNotMatch(JSON.stringify(response.trace), /sensitive|safe|fixture/);
});

test('native SPI injection binds the host identity and never executes unauthorized operations', async () => {
  const kernel = createKernel(policy, ports);
  const container = new SpiContainerBuilder()
    .withEnv({ HARNESS_SPI_HOME: import.meta.dirname + '/empty', HARNESS_SPI_BIND_LOCAL_ANNOUNCE_V1: 'disabled' })
    .inject(policy.contract, kernel.asProvider('host'))
    .build();
  const options = { failMode: 'fail-closed', contractRange: '^1.0.0' } as const;
  const response = await container.invokeSingleton<Message>(policy.contract, policy.op, { ...request.params }, options);
  assert.equal(response.ok, true);
  assert.equal(response.tier, 'injected');
  assert.equal(response.contractVersion, '1.2.0');
  assert.equal(response.result?.text, 'safe:safe');
  const unauthorized = await container.invokeSingleton<Message>(policy.contract, 'delete', { ...request.params }, options);
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.error?.message, 'PERMISSION_DENIED');
  await assert.rejects(kernel.asProvider('stranger').invoke(policy.op, { caller: 'host', text: 'x' }), /PERMISSION_DENIED/);
  await assert.rejects(kernel.asProvider('host').invoke(policy.op, { text: 12 }), /INVALID_INPUT/);
});

test('the exact contract, operation, provider and caller must match before any callbacks', async () => {
  let evaluated = false;
  const kernel = createKernel(policy, {
    ...ports, guards: [{ id: 'policy', evaluate: () => { evaluated = true; return { decision: 'allow' }; } }],
  });
  for (const key of ['contract', 'op', 'provider', 'caller']) {
    denied(await kernel.invoke({ ...request, [key]: 'sensitive' }), 'PERMISSION_DENIED');
  }
  assert.equal(evaluated, false);
});

test('invalid bindings and incomplete coverage report unhealthy and deny before dispatch', async () => {
  interface BadWiring {
    readonly config?: Partial<KernelPolicy>;
    readonly bindings?: Partial<KernelPorts<Message, Message>>;
    readonly code: KernelErrorCode;
  }
  const bad: BadWiring[] = [
    { config: { contractVersion: '2.0.0' }, code: 'INVALID_POLICY' },
    { config: { callers: ['*'] }, code: 'INVALID_POLICY' },
    { config: { timeoutMs: 0 }, code: 'INVALID_POLICY' },
    { config: { guards: [] }, code: 'MISSING_GUARD' },
    { config: { guards: ['policy', 'missing'] }, code: 'MISSING_GUARD' },
    { config: { guards: ['policy', 'policy'] }, code: 'MISSING_GUARD' },
    { config: { redactors: [] }, code: 'MISSING_REDACTOR' },
    { bindings: { guards: [] }, code: 'MISSING_GUARD' },
    { bindings: { redactors: [] }, code: 'MISSING_REDACTOR' },
    { bindings: { redactors: [...ports.redactors, ...ports.redactors] }, code: 'MISSING_REDACTOR' },
    { config: { provider: 'another' }, code: 'PROVIDER_UNAVAILABLE' },
    { config: { boundary: 'external' }, code: 'ISOLATION_REQUIRED' },
    { config: { boundary: 'external' }, bindings: {
      isolated: { id: 'wrong', invokeIsolated: () => request.params },
    }, code: 'ISOLATION_REQUIRED' },
  ];
  for (const { config, bindings, code } of bad) {
    const kernel = createKernel({ ...policy, ...config }, { ...ports, ...bindings });
    assert.deepEqual(kernel.health(), { ok: false, error: { code } });
    denied(await kernel.invoke(request), code);
    assert.throws(() => kernel.asProvider('host'), new RegExp(code));
  }
});

test('guard ask, denial, failure and unsuccessful redaction cannot reach the provider', async () => {
  let invoked = false;
  const internal = { id: 'fixture', invoke: (): Message => { invoked = true; return request.params; } };
  for (const decision of ['ask', 'deny'] as const) {
    const kernel = createKernel(policy, { ...ports, internal, guards: [
      { id: 'policy', evaluate: () => ({ decision }) },
    ] });
    denied(await kernel.invoke(request), 'GUARD_DENIED');
  }
  const failed = createKernel(policy, { ...ports, internal, guards: [
    { id: 'policy', evaluate: async () => { throw new Error('sensitive'); } },
  ] });
  denied(await failed.invoke(request), 'GUARD_DENIED');
  const dirty = createKernel(policy, { ...ports, internal, redactors: [
    { id: 'privacy', redact: () => ({ clean: false }) },
  ] });
  denied(await dirty.invoke(request), 'REDACTION_DENIED');
  const wrongShape = createKernel(policy, { ...ports, internal, input: (v: unknown): v is Message =>
    isMessage(v) && v.text !== 'safe' });
  denied(await wrongShape.invoke(request), 'REDACTION_DENIED');
  assert.equal(invoked, false);
});

test('external transport receives validated sanitized input, never an internal fallback', async () => {
  let internalCalls = 0;
  const config: KernelPolicy = { ...policy, boundary: 'external' };
  const adapters: KernelPorts<Message, Receipt> = {
    input: isMessage, output: isReceipt,
    guards: [{ id: 'policy', evaluate: () => ({ decision: 'allow' }) }],
    redactors: [{ id: 'privacy', redact: (_ctx, payload) => ({
      clean: true, redactedPayload: isMessage(payload) ? { text: 'safe' } : payload,
    }) }],
    internal: { id: 'fixture', invoke: () => { internalCalls++; return { accepted: false }; } },
    isolated: { id: 'fixture', invokeIsolated: async (op, payload, ctx) => {
      assert.equal(ctx.boundary, 'external');
      assert.equal(op, policy.op);
      return { accepted: payload.text === 'safe' };
    } },
  };
  const success = await createKernel(config, adapters).invoke(request);
  assert.equal(success.ok, true);
  assert.equal(success.result.accepted, true);
  const failed = createKernel(config, { ...adapters, isolated: {
    id: 'fixture', invokeIsolated: () => { throw new Error('sensitive'); },
  } });
  denied(await failed.invoke(request), 'PROVIDER_FAILED');
  assert.equal(internalCalls, 0);
});

test('invalid, denied and unredacted responses never reach the caller', async () => {
  const invalid = createKernel(policy, { ...ports, output: (_value: unknown): _value is Message => false });
  denied(await invalid.invoke(request), 'INVALID_OUTPUT');
  const deniedOutput = createKernel(policy, { ...ports, guards: [
    { id: 'policy', evaluate: ctx => ({ decision: ctx.direction === 'response' ? 'deny' : 'allow' }) },
  ] });
  denied(await deniedOutput.invoke(request), 'GUARD_DENIED');
  const dirtyOutput = createKernel(policy, { ...ports, redactors: [
    { id: 'privacy', redact: (ctx, payload) => ctx.direction === 'response'
      ? { clean: false } : { clean: true, redactedPayload: payload } },
  ] });
  denied(await dirtyOutput.invoke(request), 'REDACTION_DENIED');
});

test('a stalled guard times out, receives cancellation and never resumes dispatch', async () => {
  let calls = 0;
  let aborted = false;
  const kernel = createKernel({ ...policy, timeoutMs: 100 }, {
    ...ports, guards: [{ id: 'policy', evaluate: ctx => new Promise(resolve => {
      ctx.signal.addEventListener('abort', () => {
        aborted = true;
        resolve({ decision: 'allow' });
      }, { once: true });
    }) }],
    internal: { id: 'fixture', invoke: () => { calls++; return request.params; } },
  });
  denied(await kernel.invoke(request), 'TIMEOUT');
  assert.equal(aborted, true);
  assert.equal(calls, 0);
});

test('snapshotting resists mutable inputs, mutable bindings and non-JSON properties', async () => {
  const callers = ['host'];
  const kernel = createKernel({ ...policy, callers }, ports);
  callers.push('stranger');
  denied(await kernel.invoke({ ...request, caller: 'stranger' }), 'PERMISSION_DENIED');
  const params = { text: 'original' };
  const pending = kernel.invoke({ ...request, params });
  params.text = 'substituted';
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.result.text, 'original:safe');
  let read = false;
  const getter = { get text(): string { read = true; return 'sensitive'; } };
  denied(await kernel.invoke({ ...request, params: getter }), 'INVALID_INPUT');
  assert.equal(read, false);
  const proxy = new Proxy(params, {});
  denied(await kernel.invoke({ ...request, params: proxy }), 'INVALID_INPUT');
});

test('a stalled isolated transport cannot return a result after timeout', async () => {
  let aborted = false;
  const kernel = createKernel<Message, Message>({ ...policy, boundary: 'external', timeoutMs: 100 }, {
    ...ports,
    isolated: {
      id: 'fixture',
      invokeIsolated: (_op, _params, ctx) => new Promise(resolve => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true;
          resolve(request.params);
        }, { once: true });
      }),
    },
  });
  denied(await kernel.invoke(request), 'TIMEOUT');
  assert.equal(aborted, true);
});

test('the kernel snapshots dense arrays but denies sparse, oversized or non-data values', async () => {
  const kernel = createKernel(policy, ports);
  const call = (extra: unknown) => {
    const params = { ...request.params, extra };
    return kernel.invoke({ ...request, params });
  };
  assert.ok((await call([{ value: null }, true])).ok);
  for (const value of [
    new Date(),
    new Array(2),
    [, 1],
    { [Symbol('key')]: true },
    Array.from({ length: 100001 }, () => 0),
  ]) {
    const result = await call(value);
    assert.ok(!result.ok);
    assert.match(result.error.code, /INPUT|PAYLOAD|INVALID/);
  }
});

test('runtime policy validation handles incomplete callers and absent ports', async () => {
  const invalid = JSON.parse('{"callers":null,"guards":null,"redactors":null}');
  denied(await createKernel({ ...policy, ...invalid }, ports).invoke(request), 'INVALID_POLICY');
  denied(await createKernel(policy, JSON.parse('{}')).invoke(request), 'MISSING_VALIDATOR');
  const { contractVersion, ...channel } = policy;
  assert.ok(contractVersion);
  assert.ok(!('contractVersion' in createKernel(channel, ports).asProvider('host')));
});
test('deadline is checked before, after and between authorized stages', async (t) => {
  for (const expire of [2, 3, 12]) {
    let samples = 0;
    const clock = t.mock.method(performance, 'now', () => (++samples >= expire ? 2000 : 0));
    const result = await createKernel(policy, ports).invoke(request);
    clock.mock.restore();
    denied(result, 'TIMEOUT');
  }
});
