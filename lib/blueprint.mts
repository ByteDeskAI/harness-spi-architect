import fs from 'node:fs';
import path from 'node:path';
import { fields, format, word, type Fields } from './workspace.mts';
import { lintContract } from '../runtime/lib/contracts-lifecycle.mts';
import type { ContractSpecification, TckSuite, ContractJsonSchema } from '../runtime/lib/types.mts';
import type { KernelPolicy } from './kernel.mts';

export type Binding = 'baseline' | 'candidate';
interface Fixture {
  readonly input: Fields;
  readonly output: Fields;
}
export interface Spec {
  readonly name: string;
  readonly symbol: string;
  readonly source?: string;
  readonly candidate?: string;
  readonly consumers: readonly string[];
  readonly fixtures: readonly Fixture[];
  readonly caller: string;
  readonly boundary: KernelPolicy['boundary'];
  readonly timeoutMs: number;
}
const idPattern = /^[a-z][a-z0-9-]{1,62}$/;
export function slug(value: unknown): string {
  return word(value, idPattern, 'capability name');
}
function sourcePath(value: unknown): string {
  const file = word(value, /^[0-9A-Za-z_@-][a-zA-Z0-9._@/-]{0,238}\.(?:m?[jt]s)$/, 'source path');
  if (
    file.length > 240 ||
    file.split('/').some((part) => part.startsWith('.') || part === 'node_modules' || !part)
  )
    throw new Error('Unsupported source path');
  return file;
}
function sample(value: unknown): Fields {
  const item = fields(value);
  if (!Object.keys(item).length) throw new Error('Provide at least one field per sample');
  for (const [key, v] of Object.entries(item)) {
    if (
      !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) ||
      /secret|password|credential|token|api_?key|authorization/i.test(key) ||
      !(typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)))
    )
      throw new Error('Only non-sensitive flat scalar fixtures are supported');
  }
  return item;
}
function shape(record: Fields): string {
  return JSON.stringify(
    Object.keys(record)
      .sort()
      .map((key) => [key, typeof record[key]]),
  );
}
export function validateSpec(raw: unknown): Spec {
  const o = fields(raw, [
    'name',
    'symbol',
    'source',
    'candidate',
    'consumers',
    'caller',
    'fixtures',
    'boundary',
    'timeoutMs',
  ]);
  const name = slug(o.name);
  const symbol = word(o.symbol, /^[a-z][a-zA-Z0-9_]{0,62}$/, 'exported function');
  if (
    'await async break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield eval arguments'
      .split(' ')
      .includes(symbol)
  )
    throw new Error('Reserved export');
  const boundary = o.boundary ?? 'internal';
  if (boundary !== 'internal' && boundary !== 'external') throw new Error('Unknown boundary');
  const caller = word(o.caller ?? 'application', /^[A-Za-z][A-Za-z0-9._-]{0,62}$/, 'caller');
  const source = o.source === undefined ? undefined : sourcePath(o.source);
  const candidate = o.candidate === undefined ? undefined : sourcePath(o.candidate);
  const paths = o.consumers ?? [];
  if (!Array.isArray(paths) || paths.length > 100) throw new Error('Expected at most 100 consumers');
  const consumers = paths.map(sourcePath);
  if (consumers.some((file) => !file.endsWith('ts')))
    throw new Error('Automatic migration requires TypeScript consumers');
  if (
    new Set([source, candidate, ...consumers].filter(Boolean)).size !==
    Number(!!source) + Number(!!candidate) + consumers.length
  )
    throw new Error('Source paths must be distinct');
  if (boundary === 'external' && (source || candidate || consumers.length))
    throw new Error('External kernels require host transport. Local modules are not allowed.');
  if (!source && (candidate || consumers.length)) throw new Error('Provide a baseline source first');
  const timeoutMs = o.timeoutMs ?? 3000;
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000)
    throw new Error('timeoutMs must be between 1 and 60000');
  if (!Array.isArray(o.fixtures) || o.fixtures.length < 1 || o.fixtures.length > 100)
    throw new Error('Supply 1 to 100 synthetic input/output fixtures');
  const fixtures: Fixture[] = o.fixtures.map((entry: unknown) => {
    const pair = fields(entry, ['input', 'output']);
    return { input: sample(pair.input), output: sample(pair.output) };
  });
  for (const f of fixtures)
    if (shape(f.input) !== shape(fixtures[0]!.input) || shape(f.output) !== shape(fixtures[0]!.output))
      throw new Error('Fixture shapes differ');
  return { name, symbol, caller, source, candidate, consumers, fixtures, boundary, timeoutMs };
}
export function relative(from: string, to: string): string {
  const target = path.posix.relative(path.posix.dirname(from), to);
  return target.startsWith('./') || target.startsWith('../') ? target : './' + target;
}
function schema(record: Fields): ContractJsonSchema {
  const properties: { [key: string]: ContractJsonSchema } = {};
  for (const [key, v] of Object.entries(record))
    properties[key] = {
      type: typeof v === 'number' ? 'number' : typeof v === 'string' ? 'string' : 'boolean',
    };
  return { type: 'object', properties, required: Object.keys(record), additionalProperties: false };
}
function validator(record: Fields, type: string): string {
  const keys = Object.keys(record);
  const decl = keys.map((k) => '  readonly ' + k + ': ' + typeof record[k] + ';').join('\n');
  const tests = keys.map(
    (k) =>
      'Object.hasOwn(value,"' +
      k +
      '") && "' +
      k +
      '" in value && typeof value.' +
      k +
      ' === "' +
      typeof record[k] +
      '"' +
      (typeof record[k] === 'number' ? ' && Number.isFinite(value.' + k + ')' : ''),
  );
  return (
    'export interface ' +
    type +
    ' {\n' +
    decl +
    '\n}\nexport function is' +
    type +
    '(value: unknown): value is ' +
    type +
    ' {\n  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === ' +
    keys.length +
    ' &&\n    ' +
    tests.join(' &&\n    ') +
    ';\n}\n'
  );
}
export function policy(spec: Spec, binding: Binding): KernelPolicy {
  return {
    contract: 'local/' + spec.name + '@1',
    contractVersion: '1.0.0',
    op: spec.symbol,
    callers: [spec.caller],
    provider: binding,
    boundary: spec.boundary,
    guards: ['authorize'],
    redactors: ['project'],
    timeoutMs: spec.timeoutMs,
  };
}
export interface Definitions {
  readonly contract: ContractSpecification;
  readonly tck: TckSuite;
}
export function definitions(spec: Spec): Definitions {
  const first = spec.fixtures[0]!;
  const op = spec.symbol;
  const { contract: id } = policy(spec, 'baseline');
  const contract: ContractSpecification = {
    id,
    version: '1.0.0',
    name: spec.name,
    summary: 'Application boundary for ' + spec.name + '.',
    namespace: 'local',
    spiVersion: '0.2',
    cardinality: 'singleton',
    failMode: 'fail-closed',
    tags: [spec.name],
    supportedTransports: ['injected'],
    features: { required: [op], optional: [] },
    operations: {
      [op]: {
        required: true,
        summary: 'Invoke ' + op + ' with validated data.',
        inputSchema: schema(first.input),
        outputSchema: schema(first.output),
      },
    },
    events: [],
  };
  const tck: TckSuite = {
    spiVersion: '0.2',
    contract: id,
    version: '1.0.0',
    summary: 'Reference examples for ' + spec.name,
    requiredFeatures: [op],
    fixtures: spec.fixtures.map(({ input, output }, index) => ({
      id: 'example-' + index,
      op,
      params: input,
      result: output,
      expectOk: true,
    })),
    validateOutputSchema: true,
    checks: [
      ...spec.fixtures.map((pair, index) => ({
        id: 'example-' + index,
        title: 'Reference ' + index,
        op,
        params: pair.input,
        expectOk: true,
        assertions: Object.entries(pair.output).map(([key, v]) => ({ path: key, enum: [v] })),
      })),
      {
        id: 'unsupported',
        title: 'Reject unsupported operation',
        op: '__invalid__',
        expectOk: false,
        expectErrorCode: 'UNSUPPORTED_OP',
      },
    ],
  };
  const report = lintContract({ contract, tck });
  if (!report.ok) throw new Error(report.errors.join(', '));
  return { contract, tck };
}
export interface Artifact {
  readonly file: string;
  readonly content: string;
}
export function generate(spec: Spec, binding: Binding): Artifact[] {
  const dir = '.harness-spi/' + spec.name + '/';
  const { contract, tck } = definitions(spec);
  const sample = spec.fixtures[0]!;
  const out: Artifact[] = [];
  function add(name: string, content: string): void {
    out.push({ file: dir + name, content });
  }
  add('kernel.mts', fs.readFileSync(new URL('kernel.mts', import.meta.url), 'utf8'));
  if (spec.boundary === 'external')
    add('isolated.mts', fs.readFileSync(new URL('isolated.mts', import.meta.url), 'utf8'));
  add('contract.json', format(contract));
  add('tck.json', format(tck));
  add('policy.json', format(policy(spec, binding)));
  add('models.mts', validator(sample.input, 'Input') + '\n' + validator(sample.output, 'Output'));
  add(
    'factory.mts',
    `import { createKernel, type Kernel, type KernelPorts, type KernelPolicy } from './kernel.mts';
import { isInput, isOutput, type Input, type Output } from './models.mts';
import settings from './policy.json' with { type: 'json' };

export type HostPorts = Omit<KernelPorts<Input,Output>,'input' | 'output'>;
export function buildKernel(ports: HostPorts): Kernel<Input,Output> {
  const policy: KernelPolicy = ${JSON.stringify(policy(spec, binding))};
  if (JSON.stringify(settings) !== JSON.stringify(policy)) throw new Error('Unexpected kernel configuration');
  return createKernel(policy, {...ports, input:isInput, output:isOutput});
}
`,
  );
  if (!spec.source) return out;
  const handler = binding === 'candidate' ? spec.candidate : spec.source;
  if (!handler) throw new Error('No candidate specified');
  add(
    'port.mts',
    `// Internal-only boundary for a trusted application. Bind the caller in host code.
import { ${spec.symbol} as implementation } from '${relative(dir + 'port.mts', handler)}';
import { buildKernel } from './factory.mts';
import { type Input, type Output } from './models.mts';
const kernel = buildKernel({
  internal: { id: '${binding}', invoke: (_op, input) => implementation(input) },
  guards: [{ id: 'authorize', evaluate: context => ({decision: context.caller === '${spec.caller}' && context.boundary === 'internal' ? 'allow' : 'deny'}) }],
  // Only validated fields are accepted. Reject sensitive fixture keys at generation.
  redactors: [{ id: 'project', redact: (_ctx, payload) => ({clean:true, redactedPayload:payload}) }]
});
async function dispatch(params: Input): Promise<Output> {
  const result = await kernel.invoke({contract:'local/${spec.name}@1',op:'${spec.symbol}',caller:'${spec.caller}',provider:'${binding}',params});
  if (!result.ok) throw new Error(result.error.code);
  return result.result;
}
export {dispatch as ${spec.symbol}};
`,
  );
  add(
    'contract.test.mts',
    `import test from 'node:test';
import assert from 'node:assert/strict';
import { ${spec.symbol} as invoke } from './port.mts';
import { isInput, isOutput } from './models.mts';
const cases = ${JSON.stringify(spec.fixtures)};
for (const [index, fixture] of cases.entries()) {
  test('reference '+index, async () => {
    assert.ok(isInput(fixture.input));
    assert.ok(isOutput(fixture.output));
    assert.deepEqual(await invoke(fixture.input), fixture.output);
  });
}
test('unexpected fields rejected', () => {
  assert.equal(isInput({...cases[0]?.input, 'unexpected-field':true}),false);
});
`,
  );
  return out;
}
