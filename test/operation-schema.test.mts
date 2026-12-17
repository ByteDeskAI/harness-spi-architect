import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ContractIR, IrType } from '../runtime/lib/codegen-core/ir.mts';
import { SwiftTarget, swiftPackageName } from '../runtime/lib/codegen-core/targets/swift.mts';
import { TypeScriptTarget } from '../runtime/lib/codegen-core/targets/ts.mts';
import { BridgeTarget } from '../runtime/lib/codegen-core/targets/bridge.mts';
import { GoTarget } from '../runtime/lib/codegen-core/targets/go.mts';
import { PythonTarget } from '../runtime/lib/codegen-core/targets/py.mts';
import { ContractCodegenEngine, renderTsType } from '../runtime/lib/codegen-core/index.mts';
import { emitBuiltInContractsRegistryFile } from '../runtime/lib/spi-codegen/registry-emitter.mts';
import { CONTRACTS } from '../runtime/catalog/src/contracts.mts';
import {
  generateMcpServer,
  OperationSpecValidationError,
  runMcpServerRuntimeTck,
  validateOperationSpec,
} from '../runtime/lib/codegen-core/mcp-server.mts';

const service = { name: 'weather', version: '1.0.0', toolPrefix: 'weather', description: 'Weather observations' };
const operation = {
  id: 'city.list',
  cli: { path: ['city', 'list'] },
  mcp: { name: 'city_list', title: 'Cities', description: 'List cities' },
  policy: { access: 'read', idempotent: true },
  inputSchema: {},
  outputSchema: {},
};
const canonical = { specVersion: '1.0.0', service, operations: [operation] };
test('canonical specs reject malformed fields and duplicate command, tool and operation identities', () => {
  for (const [spec, reason] of [
    [{ specVersion: '1.0.0' }, /service/],
    [{ ...canonical, service: {}, operations: [] }, /toolPrefix/],
    [
      { ...canonical, operations: [null, {}, { cli: { path: [] }, mcp: {}, policy: { access: 'admin' } }] },
      /operations/,
    ],
    [{ ...canonical, operations: [operation, operation] }, /duplicate/i],
    [{ specVersion: '1.0', service: { ...service, id: 'weather' }, operations: [{}] }, /id/],
  ] as const)
    assert.throws(
      () => validateOperationSpec(spec),
      (error: unknown) => error instanceof OperationSpecValidationError && reason.test(error.message)
    );
  for (const field of ['id', 'inputSchema', 'outputSchema', 'policy', 'mcp', 'cli']) {
    const invalid = { ...operation, [field]: null };
    assert.throws(
      () => validateOperationSpec({ ...canonical, operations: [invalid] }),
      OperationSpecValidationError
    );
  }
});
test('canonical access and CLI metadata survive normalization and all server emitters', () => {
  const schema = {
    type: 'object',
    properties: {
      'city-name': { type: 'string' },
      rows: { type: 'array' },
      sub: { type: 'object', properties: { 'x-y': false } },
      extra: true,
    },
    required: ['city-name'],
    examples: [null, true, false, 1, 1.5, {}],
  };
  const spec = validateOperationSpec({
    ...canonical,
    operations: ['read', 'write', 'destructive'].map((access, i) => ({
      ...operation,
      id: 'city.' + access,
      cli: { path: ['city', access], ...(i ? { summary: access } : {}) },
      mcp: { ...operation.mcp, name: 'city_' + access },
      policy: i ? { access } : operation.policy,
      inputSchema: schema,
    })),
  });
  assert.equal(spec.service.summary, service.description);
  assert.deepEqual(
    spec.operations.map((o) => [o.readOnly, o.destructive, o.summary]),
    [
      [true, false, 'List cities'],
      [false, false, 'write'],
      [false, true, 'destructive'],
    ]
  );
  for (const target of ['ts-kit', 'ts-zero-dep', 'py', 'go', 'swift'] as const) {
    const bundle = generateMcpServer(
      { ...spec, service: { ...spec.service, swiftPackage: 'WeatherKit' } },
      { target }
    );
    const output = bundle.files.map((f) => f.content).join('\n');
    assert.match(output, /city_destructive/);
    assert.match(output, /city-name/);
  }
});
test('runtime checks diagnose missing advertised tools, absent responses and CLI mismatch', async () => {
  const spec = validateOperationSpec(canonical);
  for (const tools of [undefined, [{ name: 'unrelated' }]]) {
    const result = await runMcpServerRuntimeTck({
      spec,
      mcpRpc: async (req) =>
        req.method === 'tools/list' ? { jsonrpc: '2.0', id: req.id, result: { tools } } : null,
      cliCommand: { command: process.execPath },
      sampleCalls: [{ id: 'cities', mcpName: 'city_list', input: {}, cliArgv: ['-e', 'console.log("{}")'] }],
    });
    for (const id of ['mcp.tools-list', 'mcp.tools-call.cities', 'parity.cli-mcp.cities'])
      assert.equal(result.checks.find((c) => c.id === id)?.ok, false);
  }
});

test('typed emitters preserve unusual wire names, tagged union declarations and nullable list validation', () => {
  const text: IrType = { kind: 'primitive', primitive: 'string' };
  const unknown: IrType = { kind: 'primitive', primitive: 'unknown' };
  const nullable: IrType = { kind: 'nullable', innerType: text };
  const list: IrType = { kind: 'list', elementType: nullable };
  const ir: ContractIR = {
    irVersion: '1.0',
    contract: {
      id: 'weather@1',
      slug: 'weather',
      name: 'Weather',
      pascalName: 'Weather',
      version: '1.0.0',
      summary: 'Weather',
      role: 'provider',
      failMode: 'closed',
      featuresRequired: [],
      featuresOptional: [],
      supportedTransports: ['exec'],
    },
    models: [
      { kind: 'named-struct', name: 'Empty', fields: [] },
      {
        kind: 'named-struct',
        name: 'Forecast',
        fields: [
          { name: '1-hour', required: true, type: list },
          { name: '---', required: true, type: unknown },
          { name: 'value', required: false, type: { kind: 'union', variants: [text, unknown] } },
        ],
        additionalProperties: unknown,
      },
      { kind: 'closed-enum', name: 'Mode', values: ['---', '1-day', 'fast'] },
      {
        kind: 'tagged-union',
        name: 'Event',
        discriminator: 'kind',
        variants: [
          { tagValue: 'sun', type: text },
          { tagValue: 'rain', type: nullable },
        ],
      },
    ],
    operations: [
      {
        name: 'observe',
        pascalName: 'Observe',
        camelName: 'observe',
        required: true,
        errors: [],
        paramsType: nullable,
        resultType: list,
      },
      {
        name: 'clear',
        pascalName: 'Clear',
        camelName: 'clear',
        required: true,
        errors: [],
        paramsType: { kind: 'ref', name: 'Empty' },
        paramsModelName: 'Empty',
        resultType: unknown,
      },
    ],
    events: [],
    errors: [],
    diagnostics: [],
  };
  for (const target of [new SwiftTarget(), new GoTarget(), new PythonTarget()]) {
    const files = target.emitBundle(ir).files;
    const generated = files.map((f) => f.content).join('\n');
    for (const token of ['1-hour', 'Forecast', 'Event', '1-day'])
      assert.ok(generated.includes(token), target.id + ' ' + token);
    if (target.id === 'swift') {
      assert.match(generated, /return validateEmpty/);
      assert.match(generated, /validateWeatherObserveResult/);
      assert.match(generated, /public typealias Event = SpiJsonValue/);
    }
  }
  assert.equal(swiftPackageName('---'), 'SpiUnnamed');
  const empty = new SwiftTarget().emitBundle({ ...ir, operations: [] });
  assert.match(empty.files.find((f) => f.kind === 'provider')?.content ?? '', /public init\(\) \{\}/);
  const sparse: ContractIR = {
    ...ir,
    models: [
      ...ir.models,
      { kind: 'open-enum', name: 'Region', values: ['east', 'west'] },
      { kind: 'named-struct', name: 'Extras', fields: [], additionalProperties: text },
      {
        kind: 'named-struct',
        name: 'Samples',
        fields: [{ name: 'samples', required: true, type: { kind: 'list', elementType: unknown } }],
      },
    ],
    tck: {
      summary: 'No payload',
      requiredFeatures: [],
      fixtures: [{ id: 'clear', op: 'clear', params: {}, expectOk: true }],
      negative: [],
    },
  };
  assert.ok(
    new SwiftTarget()
      .emitBundle(sparse)
      .files.some((f) => f.content.includes('clear') && f.path.toLowerCase().includes('mock'))
  );
  for (const target of [new GoTarget(), new TypeScriptTarget(), new PythonTarget(), new SwiftTarget()]) {
    const { files } = target.emitBundle(sparse, { emitMocks: false, emitTests: false });
    assert.ok(
      files.some((file) => file.content.includes('Region')),
      target.id
    );
    assert.ok(
      files.every((file) => !file.path.includes('mock') && !file.path.includes('test')),
      target.id
    );
  }
  assert.ok(
    new BridgeTarget().emitBundle({ ...ir, operations: [] }).files.some((f) => f.content.includes('ping'))
  );
});

test('registry emission shares model declarations across contracts without declared error codes', (t) => {
  const engine = ContractCodegenEngine.prototype;
  const normalize = engine.normalize;
  t.mock.method(
    engine,
    'normalize',
    function (this: ContractCodegenEngine, ...args: Parameters<typeof normalize>): ContractIR {
      const ir = normalize.apply(this, args);
      return {
        ...ir,
        errors: [],
        models: [
          {
            kind: 'tagged-union',
            name: 'Alert',
            discriminator: 'type',
            variants: [{ tagValue: 'rain', type: { kind: 'primitive', primitive: 'string' } }],
          },
        ],
      };
    }
  );
  const generated = emitBuiltInContractsRegistryFile(CONTRACTS.slice(0, 2));
  assert.equal(generated.match(/export type Alert =/g)?.length, 1);
  assert.doesNotMatch(generated, /ErrorCode =/);
  assert.match(renderTsType({ kind: 'inline-struct', fields: [], additionalProperties: false }), /^\{\s*\}$/);
  const minimal = validateOperationSpec({ ...canonical, service: { ...service, description: undefined } });
  assert.equal(minimal.service.summary, undefined);
});
