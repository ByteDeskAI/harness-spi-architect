import fs from 'node:fs';
import path from 'node:path';
import { fields, format, word } from './workspace.mts';
import { lintContract } from '../runtime/lib/contracts-lifecycle.mts';
import type { ContractSpecification, TckAssertion, TckSuite, ContractJsonSchema } from '../runtime/lib/types.mts';
import type { KernelPolicy } from './kernel.mts';

export type Binding = 'baseline' | 'candidate';
export type FixtureScalar = string | number | boolean | null;
export type FixtureValue =
  | FixtureScalar
  | readonly FixtureValue[]
  | { readonly [key: string]: FixtureValue };
export type FixtureObject = { readonly [key: string]: FixtureValue };

export interface FixturePropertyShape {
  readonly type: FixtureType;
  readonly optional: boolean;
}
export type FixtureType =
  | { readonly kind: 'primitive'; readonly primitive: 'string' | 'number' | 'boolean' | 'null' }
  | { readonly kind: 'nullable'; readonly inner: FixtureType }
  | { readonly kind: 'empty-array' }
  | { readonly kind: 'array'; readonly item: FixtureType }
  | { readonly kind: 'object'; readonly properties: Readonly<Record<string, FixturePropertyShape>> };

export type FixtureObjectType = Extract<FixtureType, { readonly kind: 'object' }>;

interface Fixture {
  readonly input: FixtureObject;
  readonly output: FixtureObject;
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
const fieldNamePattern = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const sensitiveKeyPattern = /secret|password|credential|token|api_?key|authorization/i;
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_FIXTURE_DEPTH = 6;
const MAX_FIXTURE_NODES = 256;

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

interface NodeBudget {
  remaining: number;
}

function sampleValue(value: unknown, depth: number, budget: NodeBudget): FixtureValue {
  if (--budget.remaining < 0) throw new Error('Fixture exceeds node budget');
  if (depth > MAX_FIXTURE_DEPTH) throw new Error('Fixture exceeds maximum nesting depth');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (value.length > 64) throw new Error('Fixture array exceeds 64 items');
    return value.map((item) => sampleValue(item, depth + 1, budget));
  }
  if (value && typeof value === 'object') {
    return sampleObject(value, depth, budget);
  }
  throw new Error('Only non-sensitive bounded JSON fixtures are supported');
}

function sampleObject(value: unknown, depth: number, budget: NodeBudget): FixtureObject {
  const item = fields(value);
  const keys = Object.keys(item);
  if (!keys.length) throw new Error('Provide at least one field per object sample');
  if (keys.length > 128) throw new Error('Object fixture exceeds 128 fields');
  const out: Record<string, FixtureValue> = {};
  for (const [key, v] of Object.entries(item)) {
    if (forbiddenKeys.has(key) || !fieldNamePattern.test(key) || sensitiveKeyPattern.test(key)) {
      throw new Error('Only non-sensitive bounded JSON fixtures are supported');
    }
    out[key] = sampleValue(v, depth + 1, budget);
  }
  return out;
}

function sample(value: unknown): FixtureObject {
  return sampleObject(value, 0, { remaining: MAX_FIXTURE_NODES });
}

function inferValueType(value: FixtureValue): FixtureType {
  if (value === null) return { kind: 'primitive', primitive: 'null' };
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return { kind: 'primitive', primitive: typeof value as 'string' | 'number' | 'boolean' };
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return { kind: 'empty-array' };
    let itemType = inferValueType(value[0]!);
    for (let i = 1; i < value.length; i++) {
      itemType = unifyTypes(itemType, inferValueType(value[i]!));
    }
    return { kind: 'array', item: itemType };
  }
  const obj = value as FixtureObject;
  const properties: Record<string, FixturePropertyShape> = {};
  for (const key of Object.keys(obj).sort()) {
    properties[key] = { type: inferValueType(obj[key]!), optional: false };
  }
  return { kind: 'object', properties };
}

function isNullType(t: FixtureType): boolean {
  return t.kind === 'primitive' && t.primitive === 'null';
}

function makeNullable(inner: FixtureType): FixtureType {
  if (isNullType(inner) || inner.kind === 'nullable') return inner;
  return { kind: 'nullable', inner };
}

function unifyTypes(a: FixtureType, b: FixtureType): FixtureType {
  if (a.kind === 'primitive' && b.kind === 'primitive') {
    if (a.primitive === b.primitive) return a;
    if (a.primitive === 'null') return makeNullable(b);
    if (b.primitive === 'null') return makeNullable(a);
    throw new Error('Fixture shapes differ');
  }
  if (isNullType(a)) return makeNullable(b);
  if (isNullType(b)) return makeNullable(a);
  if (a.kind === 'nullable') return makeNullable(unifyTypes(a.inner, b.kind === 'nullable' ? b.inner : b));
  if (b.kind === 'nullable') return makeNullable(unifyTypes(a, b.inner));
  if (a.kind === 'empty-array' && b.kind === 'empty-array') return a;
  if (a.kind === 'empty-array' && b.kind === 'array') return b;
  if (a.kind === 'array' && b.kind === 'empty-array') return a;
  if (a.kind === 'array' && b.kind === 'array') return { kind: 'array', item: unifyTypes(a.item, b.item) };
  if (a.kind === 'object' && b.kind === 'object') {
    const keys = [...new Set([...Object.keys(a.properties), ...Object.keys(b.properties)])].sort();
    const shared = keys.some((k) => k in a.properties && k in b.properties);
    if (!shared) throw new Error('Fixture shapes differ');
    const properties: Record<string, FixturePropertyShape> = {};
    for (const key of keys) {
      const left = a.properties[key];
      const right = b.properties[key];
      if (left && right) {
        properties[key] = { type: unifyTypes(left.type, right.type), optional: left.optional || right.optional };
      } else if (left) {
        properties[key] = { type: left.type, optional: true };
      } else if (right) {
        properties[key] = { type: right.type, optional: true };
      }
    }
    return { kind: 'object', properties };
  }
  throw new Error('Fixture shapes differ');
}

function assertConcreteType(t: FixtureType): void {
  if (t.kind === 'empty-array') throw new Error('Provide at least one element in an array fixture');
  if (t.kind === 'nullable') assertConcreteType(t.inner);
  else if (t.kind === 'array') assertConcreteType(t.item);
  else if (t.kind === 'object') {
    for (const prop of Object.values(t.properties)) assertConcreteType(prop.type);
  }
}

export function inferFixtureShape(objects: readonly FixtureObject[]): FixtureObjectType {
  let merged = inferValueType(objects[0]!);
  for (let i = 1; i < objects.length; i++) {
    merged = unifyTypes(merged, inferValueType(objects[i]!));
  }
  assertConcreteType(merged);
  if (merged.kind !== 'object') throw new Error('Expected object fixtures');
  return merged;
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
  inferFixtureShape(fixtures.map((f) => f.input));
  inferFixtureShape(fixtures.map((f) => f.output));
  return { name, symbol, caller, source, candidate, consumers, fixtures, boundary, timeoutMs };
}
export function relative(from: string, to: string): string {
  const target = path.posix.relative(path.posix.dirname(from), to);
  return target.startsWith('./') || target.startsWith('../') ? target : './' + target;
}
function schemaFromType(t: FixtureType): ContractJsonSchema {
  if (t.kind === 'primitive') return { type: t.primitive };
  if (t.kind === 'nullable') {
    const inner = schemaFromType(t.inner);
    if (typeof inner.type === 'string') return { ...inner, type: [inner.type, 'null'] };
    return { anyOf: [inner, { type: 'null' }] };
  }
  if (t.kind === 'array') return { type: 'array', items: schemaFromType(t.item) };
  if (t.kind === 'object') {
    const properties: { [key: string]: ContractJsonSchema } = {};
    const required: string[] = [];
    for (const [key, prop] of Object.entries(t.properties)) {
      properties[key] = schemaFromType(prop.type);
      if (!prop.optional) required.push(key);
    }
    return { type: 'object', properties, required, additionalProperties: false };
  }
  return { type: 'array' };
}

function tsTypeFromFixture(t: FixtureType, indent = ''): string {
  if (t.kind === 'primitive') return t.primitive;
  if (t.kind === 'nullable') return tsTypeFromFixture(t.inner, indent) + ' | null';
  if (t.kind === 'array') {
    const inner = tsTypeFromFixture(t.item, indent);
    const wrapped = t.item.kind === 'nullable' ? '(' + inner + ')' : inner;
    return 'readonly ' + wrapped + '[]';
  }
  if (t.kind === 'object') {
    const innerIndent = indent + '  ';
    const lines = Object.entries(t.properties).map(
      ([k, p]) => innerIndent + 'readonly ' + k + (p.optional ? '?: ' : ': ') + tsTypeFromFixture(p.type, innerIndent) + ';',
    );
    return '{\n' + lines.join('\n') + '\n' + indent + '}';
  }
  return 'readonly never[]';
}

function guardExpr(expr: string, t: FixtureType): string {
  if (t.kind === 'primitive') {
    if (t.primitive === 'null') return '(' + expr + ' === null)';
    if (t.primitive === 'number') return '(typeof ' + expr + ' === "number" && Number.isFinite(' + expr + '))';
    return '(typeof ' + expr + ' === "' + t.primitive + '")';
  }
  if (t.kind === 'nullable') {
    return '(' + expr + ' === null || ' + guardExpr(expr, t.inner) + ')';
  }
  if (t.kind === 'array') {
    return '(Array.isArray(' + expr + ') && ' + expr + '.every((item: unknown) => ' + guardExpr('item', t.item) + '))';
  }
  if (t.kind === 'object') {
    const allowed = Object.keys(t.properties);
    const allowedList = JSON.stringify(allowed);
    const propChecks = Object.entries(t.properties).map(([k, p]) => {
      const has = 'Object.hasOwn(o, ' + JSON.stringify(k) + ')';
      const val = '(o as Record<string, unknown>)[' + JSON.stringify(k) + ']';
      return p.optional
        ? '(!' + has + ' || ' + val + ' === undefined || ' + guardExpr(val, p.type) + ')'
        : '(' + has + ' && ' + guardExpr(val, p.type) + ')';
    });
    return (
      '((o: unknown): boolean => !!o && typeof o === "object" && !Array.isArray(o) && ' +
      'Object.keys(o).every((k) => ' + allowedList + '.includes(k)) && ' +
      propChecks.join(' && ') +
      ')(' + expr + ')'
    );
  }
  return 'false';
}

function validator(shape: FixtureObjectType, type: string): string {
  const decl = Object.entries(shape.properties)
    .map(([k, p]) => '  readonly ' + k + (p.optional ? '?: ' : ': ') + tsTypeFromFixture(p.type, '  ') + ';')
    .join('\n');
  return (
    'export interface ' +
    type +
    ' {\n' +
    decl +
    '\n}\nexport function is' +
    type +
    '(value: unknown): value is ' +
    type +
    ' {\n  return ' +
    guardExpr('value', shape) +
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
function tckAssertionForField(key: string, v: FixtureValue): TckAssertion {
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
    return { path: key, enum: [v] };
  }
  return { path: key, equals: v };
}
export function definitions(spec: Spec): Definitions {
  const inputShape = inferFixtureShape(spec.fixtures.map((f) => f.input));
  const outputShape = inferFixtureShape(spec.fixtures.map((f) => f.output));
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
        inputSchema: schemaFromType(inputShape),
        outputSchema: schemaFromType(outputShape),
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
        assertions: Object.entries(pair.output).map(([key, v]) => tckAssertionForField(key, v)),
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
  const inputShape = inferFixtureShape(spec.fixtures.map((f) => f.input));
  const outputShape = inferFixtureShape(spec.fixtures.map((f) => f.output));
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
  add('models.mts', validator(inputShape, 'Input') + '\n' + validator(outputShape, 'Output'));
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
