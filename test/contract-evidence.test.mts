import assert from 'node:assert/strict';
import test from 'node:test';
import { references } from '../lib/analysis-languages.mts';
import { ContractEvidence } from '../lib/contract-evidence.mts';
import { parseDeclarations } from '../lib/declarations.mts';

function collector(...ids: string[]): ContractEvidence {
  const provides = ids.map(contract => ({ contract }));
  return new ContractEvidence(parseDeclarations(JSON.stringify({ provides })));
}

function scan(evidence: ContractEvidence, path: string, ...lines: string[]): void {
  const source = { path, language: path.endsWith('.go') ? 'Go' : 'TypeScript', text: lines.join('\n') };
  const observe = (line: string, number: number): void => evidence.observe(path, line, number);
  Array.from(references(source, lines, new Set(), observe));
}

test('separates contract literals, provider construction, unique operation registrations, events and tests', () => {
  const evidence = collector('agent-messaging@1', 'rulebook-engine@0.1', 'local/pricing@1');
  scan(evidence, 'src/service.go',
    'const Channel = "agent-messaging@1"',
    'h := spi.NewProviderServer("agent-messaging@1", privateConfiguration)',
    'spi.RegisterOp(h.server, "send", sensitiveHandler)',
    'spi.RegisterOp(h.server, "status", handler)',
    'emit("message.received", payload)',
  );
  scan(evidence, 'src/handler.ts',
    'registerOperation("sync", run);',
    "const channel = 'local/pricing@1';",
  );
  scan(evidence, 'tests/service.ts', 'registerOperation("send", stub);', 'expect(id).toEqual("local/pricing@1");');
  const sites = evidence.list();
  assert.deepEqual(sites.map(s => [s.kind, s.contract, s.symbol, s.line]), [
    ['identifier', 'agent-messaging@1', 'agent-messaging@1', 1],
    ['provider', 'agent-messaging@1', 'agent-messaging@1', 2],
    ['registration', 'agent-messaging@1', 'send', 3],
    ['event', 'agent-messaging@1', 'message.received', 5],
    ['registration', 'rulebook-engine@0.1', 'sync', 1],
    ['identifier', 'local/pricing@1', 'local/pricing@1', 2],
    ['test', 'agent-messaging@1', 'send', 1],
    ['test', 'local/pricing@1', 'local/pricing@1', 2],
  ]);
  assert.doesNotMatch(JSON.stringify(sites), /status|sensitiveHandler|privateConfiguration|payload/u);
});

test('keeps undeclared and consumed-only operations, imports, comments and unrelated methods out of registrations', () => {
  const evidence = new ContractEvidence(parseDeclarations('{"consumes":[{"contract":"context-provider@1"}],"provides":[{"contract":"agent-messaging@1"}]}'));
  scan(evidence, 'lib/app.ts',
    'import "agent-messaging@1";',
    'const other = require("context-provider@1");',
    '// registerOperation("send", send);',
    'const message = \'registerOperation("send", send)\';',
    '/* spi.RegisterOp(s, "send", handler) */',
    'some.registerOperation("send", send);',
    'myspi.RegisterOp(h.server, "send", handler);',
    'object.spi.RegisterOp(h.server, "send", handler);',
    'registerOperation("collect", cb);',
    'registerOperation("redact-payload", cb);',
    'const label = "agent-messaging@10";',
    'send("send", payload);',
  );
  assert.deepEqual(evidence.list(), []);
  const empty = new ContractEvidence(null);
  scan(empty, 'main.ts', 'registerOperation("send", cb);');
  assert.deepEqual(empty.list(), []);
});

test('links Go constants only for unambiguous package references regardless of source order', () => {
  const evidence = collector('agent-messaging@1', 'context-provider@1');
  scan(evidence, 'client/app.go', 'package client', 'import "example.org/api/spi"',
    'srv := spi.NewProviderServer(spi.ContractMessaging, settings)');
  scan(evidence, 'client/unrelated.go', 'package client', 'import "example.org/other/spi"',
    'srv := spi.NewProviderServer(spi.ContractMessaging, settings)');
  scan(evidence, 'api/spi/check_test.go', 'package spi', 'got := lock[ContractMessaging]');
  scan(evidence, 'api/spi/other_test.go', 'package spi_test', 'got := lock[ContractMessaging]');
  scan(evidence, 'api/spi/types.go', 'package spi', 'const (', 'ContractMessaging = "agent-messaging@1"', ')');
  assert.deepEqual(evidence.list().map(s => [s.kind, s.file, s.line]), [
    ['identifier', 'api/spi/types.go', 3], ['provider', 'client/app.go', 3], ['test', 'api/spi/check_test.go', 2],
  ]);
  scan(evidence, 'api/spi/variant.go', 'package spi', 'const ContractMessaging = "context-provider@1"');
  assert.deepEqual(evidence.list().map(s => s.kind), ['identifier', 'identifier']);
});

test('bounds source evidence fairly across contracts and kinds', () => {
  const evidence = collector('agent-messaging@1', 'context-provider@1');
  for (let i = 1; i <= 1000; i++) evidence.observe('main.ts', 'const id = "agent-messaging@1";', i);
  evidence.observe('main.ts', 'registerOperation("send", fn);', 1001);
  evidence.observe('main.ts', 'registerOperation("collect", fn);', 1002);
  const sites = evidence.list();
  assert.equal(sites.filter(s => s.kind === 'identifier').length, 12);
  assert.deepEqual(sites.filter(s => s.kind === 'registration').map(s => s.symbol), ['send', 'collect']);
  assert.deepEqual(evidence.list(), sites);
});

test('links same-package Go demand constants to candidate resolution and verified literal operations', () => {
  const evidence = new ContractEvidence(parseDeclarations(JSON.stringify({
    provides: [{ contract: 'agent-messaging@1' }],
    consumes: [{ contract: 'harness-discovery@1' }, { contract: 'dlp-sanitizer@0.1' }],
  })));
  scan(evidence, 'api/consumer.go',
    'package api',
    'resp, err := InvokeSingleton[DetectInput, DetectResult](',
    ' ctx,',
    ' c.container,',
    ' DiscoveryContract,',
    ' "detect",',
    ' sensitiveInput,',
    ')',
    'c.container.ResolveCandidates(SanitizerContract, opts)',
    'InvokeSingleton[P, R](ctx, c, DiscoveryContract, "resolve-homes", payload)',
    'InvokeSingleton[P, R](ctx, c, DiscoveryContract, "scan-payload", payload)',
    'InvokeSingleton[P, R](ctx, c, DiscoveryContract, dynamic, payload)',
    'InvokeSingleton[P, R](ctx, c, MessageContract, "send", payload)',
    'foreign.InvokeSingleton[P, R](ctx, c, DiscoveryContract, "detect", payload)',
    'c.ResolveCandidates(MessageContract, opts)',
  );
  scan(evidence, 'api/definitions.go', 'package api', 'const DiscoveryContract = "harness-discovery@1"',
    'const SanitizerContract = "dlp-sanitizer@0.1"', 'const MessageContract = "agent-messaging@1"');
  scan(evidence, 'alt/consumer.go', 'package api', 'c.ResolveCandidates(SanitizerContract, opts)');
  const consumers = evidence.list().filter(site => site.kind === 'consumer').sort((a, b) => a.line - b.line);
  assert.deepEqual(consumers.map(s => [s.contract, s.symbol, s.line]), [
    ['harness-discovery@1', 'detect', 5],
    ['dlp-sanitizer@0.1', 'dlp-sanitizer@0.1', 9],
    ['harness-discovery@1', 'resolve-homes', 10],
  ]);
  assert.doesNotMatch(JSON.stringify(evidence.list()), /sensitiveInput|payload|dynamic/u);
});

test('links Go operations to the named resolution or selected-provider plan, without reporting the arguments', () => {
  const evidence = new ContractEvidence(parseDeclarations('{"consumes":[{"contract":"voice-profile@0.1"}]}'));
  scan(evidence, 'api/voice.go',
    'package api',
    'func profile() {',
    '  choices := v.container.ResolveCandidates(VoiceContract, ResolveOptions{',
    '    RequiredFeatures: []string{"get-profile", "render-directives"},',
    '  })',
    '  res, selected, err := invokeResolved[GetParams, Profile](',
    '    ctx, v.container, choices, "get-profile", sensitiveParams, opts,',
    '  )',
    '}',
    'func audit() {',
    '  bound := ResolutionPlan{',
    '    Contract: VoiceContract, Tier: s.Tier, Selected: []SelectedProvider{*s.selected},',
    '  }',
    '  res, _, err := invokeResolved[AuditParams, AuditResult](',
    '    ctx, s.container, bound, "audit-text", sensitiveParams, opts,',
    '  )',
    '}',
    'func render() {',
    '  plan := ResolutionPlan{Contract: VoiceContract}',
    '  return invokeResolved[P, R](ctx, v, plan, "render-directives", request, opts)',
    '}',
    'func inline() {',
    '  choices := c.ResolveCandidates(VoiceContract, options)',
    '  // The operation is on its own line.',
    '  invokeResolved[P, R](ctx, c, choices,',
    '    "get-profile", request, opts)',
    '}',
  );
  scan(evidence, 'api/contracts.go', 'package api', 'const VoiceContract = "voice-profile@0.1"');
  const consumers = evidence.list().filter(s => s.kind === 'consumer');
  assert.deepEqual(consumers.map(s => [s.symbol, s.line]), [
    ['voice-profile@0.1', 3], ['get-profile', 7], ['audit-text', 15], ['render-directives', 20],
    ['voice-profile@0.1', 23], ['get-profile', 26],
  ]);
  assert.ok(consumers.every(s => s.contract === 'voice-profile@0.1' && s.file === 'api/voice.go'));
  assert.doesNotMatch(JSON.stringify(consumers), /sensitiveParams|selected|choices|bound|request/u);
});

test('does not infer an operation from unresolved, overwritten or out-of-scope Go plans', () => {
  const evidence = new ContractEvidence(parseDeclarations('{"consumes":[{"contract":"voice-profile@0.1"}]}'));
  const plan = 'p := ResolutionPlan{Contract: VoiceContract}';
  const call = 'invokeResolved[P, R](ctx, c, p, "audit-text", request, opts)';
  scan(evidence, 'api/contracts.go', 'package api', 'const VoiceContract = "voice-profile@0.1"');
  scan(evidence, 'api/voice.go', 'package api', 'func audit() {',
    plan, 'p = other', call,
    plan, 'p.Contract = other', call,
    plan, 'if cond {', call, '}',
    'if cond {', plan, '}', call,
    plan, '}', 'func next() {', call,
    plan, 'other.' + call,
    plan, call.replace('p,', 'unexpected,'),
    plan, call.replace('"audit-text"', 'operation'),
    plan, call.replace('"audit-text"', '"send"'),
    plan, call.replace('"audit-text"', '"audit-text" + suffix'),
    'p := other.ResolveCandidates(VoiceContract, opts)', call,
    'p := ResolutionPlan{Other: Nested{Contract: VoiceContract}}', call,
    'p := ResolutionPlan{Contract: variable}', call,
    'p := ResolutionPlan{Contract: VoiceContract + suffix}', call,
    'p := ResolutionPlan{Contract: VoiceContract}; p = other', call,
    '// ' + plan, call,
    'doc := `' + plan + '`', call,
    plan, '/* ' + call + ' */',
    plan, 'doc := `' + call + '`',
    plan, ...Array<string>(10).fill('// comment'), call,
    plan, ' '.repeat(4097) + 'p = other', call,
    plan,
  );
  scan(evidence, 'api/other.go', 'package api', 'func other() {', call, '}');
  scan(evidence, 'api/voice_test.go', 'package api', 'func example() {', plan, call, '}');
  const sites = evidence.list().filter(s => s.kind === 'consumer');
  assert.deepEqual(sites.map(s => s.symbol), ['voice-profile@0.1']);
});

test('indexed Go contract tests survive a full bucket of earlier literal tests', () => {
  const evidence = collector('local/pricing@1');
  for (let i = 1; i <= 30; i++) evidence.observe('test/early.ts', 'assertEqual(id, "local/pricing@1");', i);
  scan(evidence, 'api/contract_test.go', 'package api', 'pin := lock.Contracts[PricingContract]');
  scan(evidence, 'api/types.go', 'package api', 'const PricingContract = "local/pricing@1"');
  const tests = evidence.list().filter(site => site.kind === 'test');
  assert.equal(tests.length, 12);
  assert.ok(tests.some(site => site.file === 'api/contract_test.go' && site.line === 2));
});
