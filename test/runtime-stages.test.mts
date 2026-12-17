import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { FixtureRepo } from './fixture-repo.mts';
import { HarnessSpiClient } from '../runtime/lib/client.mts';
import { MessagingPort } from '../runtime/lib/messaging.mts';
import { OperatorMentionListener } from '../runtime/lib/operator-mentions.mts';
import { verifyLanguageTarget } from '../runtime/lib/spi-codegen/bootstrapper.mts';
import { ContractCodegenEngine } from '../runtime/lib/codegen-core/index.mts';
import { SpiTckRunner } from '../runtime/lib/tck.mts';
import { verifyMessagingExchange } from '../runtime/lib/messaging-tck.mts';

test('workspace-free clients expose typed collection and pipeline ports', (t) => {
  const r = new FixtureRepo(t);
  const client = HarnessSpiClient.builder().withEnv(r.env).withWorkspace(null).build();
  assert.equal(client.workspaceRoot, null);
  assert.equal(new HarnessSpiClient().env, process.env);
  assert.equal(typeof client.collection('harness-discovery@1').invoke, 'function');
  assert.equal(typeof client.pipeline('dlp-sanitizer@0.1').invoke, 'function');
});

test('operator listener validates mailbox provenance, responder membership and body before delivery', async (t) => {
  const r = new FixtureRepo(t);
  const operator = new MessagingPort(new HarnessSpiClient({ env: r.env, workspaceRoot: r.root }).container);
  const opts = { operator, endpoint: 'alice', source: 'watch', onMention: () => {} };
  assert.throws(() => new OperatorMentionListener({ ...opts, source: '' }), /trusted/);
  assert.throws(() => new OperatorMentionListener({ ...opts, detail: JSON.parse('"bad"') }), /detail/);
  assert.equal(await new OperatorMentionListener({ ...opts, detail: 'off' }).resume(), 0);
  const meta = {
    ok: true,
    provider: 'demo',
    contractVersion: '1.3.0',
    features: ['mentions', 'watch-events', 'cursor'],
  };
  t.mock.method(operator, 'invoke', async () => ({
    ...meta,
    result: { connected: true, actorKind: 'operator', endpoint: 'alice' },
  }));
  const message = { from: 'bob', room: 'room', to: 'room', mentions: ['alice'], id: 'one' };
  let provider = 'wrong';
  let messages: object[] = [message];
  let cursor = 0;
  t.mock.method(operator, 'readChanges', async () => ({
    ...meta,
    provider,
    result: { messages, nextCursor: String(++cursor) },
  }));
  const listener = new OperatorMentionListener(opts);
  await assert.rejects(listener.resume(), /checkpoint/);
  provider = 'demo';
  await assert.rejects(listener.resume(), /body/);
  assert.equal(listener.cursor, undefined);
  messages = [{ ...message, responders: ['bob'] }];
  assert.equal(await listener.resume(), 0);
  const counter = new OperatorMentionListener({ ...opts, detail: 'counts' });
  for (let batch = 0; batch < 54; batch++) {
    messages = Array.from({ length: 19 }, (_, n) => ({ ...message, id: 'm' + (batch * 19 + n) }));
    assert.equal(await counter.resume(), 19);
  }
  messages = [
    { ...message, id: 'm0' },
    { ...message, id: 'm1025' },
  ];
  assert.equal(await counter.resume(), 1);
});

test('target verification keeps native, kernel and cross-language failures distinct', async (t) => {
  const r = new FixtureRepo(t);
  const opts = { env: r.env, workspaceRoot: r.root, lang: 'bridge' };
  const exec = t.mock.method(childProcess, 'execFileSync', () => {
    throw 'compiler unavailable';
  });
  syncBuiltinESMExports();
  t.after(() => {
    exec.mock.restore();
    syncBuiltinESMExports();
  });
  const verify = t.mock.method(SpiTckRunner.prototype, 'verify', async () => ({ ok: false }));
  for (const failure of ['compiler unavailable', new Error('tool error')]) {
    exec.mock.mockImplementation(() => {
      throw failure;
    });
    const result = await verifyLanguageTarget(opts);
    assert.equal(result.ok, false);
    for (const stage of [result.stages.nativeTests, result.stages.kernelTck])
      assert.equal(stage.detail, String(failure instanceof Error ? failure.message : failure));
    assert.match(result.stages.crossLanguageTck.detail, /SpiTckRunner failed/);
  }
  verify.mock.mockImplementation(async () => {
    throw 'provider failure';
  });
  assert.equal((await verifyLanguageTarget(opts)).stages.crossLanguageTck.detail, 'provider failure');
  verify.mock.mockImplementation(async () => ({ ok: true }));
  assert.match((await verifyLanguageTarget(opts)).stages.crossLanguageTck.detail, /0\/0/);
  t.mock.method(ContractCodegenEngine.prototype, 'generate', () => {
    throw 'invalid generation';
  });
  assert.equal((await verifyLanguageTarget(opts)).stages.generate.detail, 'invalid generation');
});

test('messaging verification stops before delivery on empty or failed status responses', async (t) => {
  const r = new FixtureRepo(t);
  const client = new HarnessSpiClient({ env: r.env, workspaceRoot: r.root });
  const recipient = new MessagingPort(client.container);
  const ask = t.mock.method(MessagingPort.prototype, 'ask', async () => {
    throw Error('unexpected delivery');
  });
  for (const [response, reason] of [
    [{ ok: true }, /Missing provider result/],
    [{ ok: false, error: { message: 'offline' } }, /offline/],
  ] as const) {
    const sender = new MessagingPort(client.container);
    t.mock.method(sender, 'invoke', async () => response);
    await assert.rejects(verifyMessagingExchange({ sender, recipient, to: 'recipient' }), reason);
  }
  assert.equal(ask.mock.callCount(), 0);
});
