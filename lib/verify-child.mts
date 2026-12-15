// A fresh process for one trusted implementation. Only summaries and equality
// digests are sent to the parent. Stdout and stderr are deliberately discarded.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';
import { inferFixtureShape, validateSpec, type FixtureObject, type FixtureType, type Spec } from './blueprint.mts';
import { digest, object, parse, Workspace } from './workspace.mts';
import type { FixtureCode, ProbeResult } from './verify.mts';

type Implementation = (params: FixtureObject) => unknown;
type Fixture = Spec['fixtures'][number];

function callable(value: unknown): value is Implementation {
  return typeof value === 'function';
}

interface Budget {
  remaining: number;
}

// Recursively freeze plain fixture input so providers cannot mutate shared cases.
function freezeDeep<T>(value: T): T {
  if (value && typeof value === 'object') {
    if (Array.isArray(value)) {
      return Object.freeze(value.map((item) => freezeDeep(item))) as unknown as T;
    }
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      copy[k] = freezeDeep(v);
    }
    return Object.freeze(copy) as T;
  }
  return value;
}

// Accept only plain data matching the inferred closed schema. Never trust a
// Proxy, getter, or custom serializer to report what a function returned.
function canonicalize(value: unknown, shape: FixtureType, depth: number, budget: Budget): unknown {
  if (--budget.remaining < 0 || depth > 6) return undefined;
  if (shape.kind === 'nullable') {
    if (value === null) return null;
    return canonicalize(value, shape.inner, depth, budget);
  }
  if (shape.kind === 'primitive') {
    if (shape.primitive === 'null') return value === null ? null : undefined;
    if (shape.primitive === 'number') {
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    }
    return typeof value === shape.primitive ? value : undefined;
  }
  if (shape.kind === 'array') {
    if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
      return undefined;
    }
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return undefined;
      const elem = canonicalize(desc.value, shape.item, depth + 1, budget);
      if (elem === undefined) return undefined;
      out.push(elem);
    }
    return out;
  }
  if (shape.kind === 'object') {
    if (types.isProxy(value) || !object(value)) return undefined;
    const keys = Reflect.ownKeys(value);
    for (const key of keys) {
      if (typeof key !== 'string' || !Object.hasOwn(shape.properties, key)) return undefined;
    }
    const entries: [string, unknown][] = [];
    for (const key of Object.keys(shape.properties).sort()) {
      const prop = shape.properties[key]!;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc) {
        if (prop.optional) continue;
        return undefined;
      }
      if (!desc.enumerable || !Object.hasOwn(desc, 'value')) return undefined;
      if (desc.value === undefined) {
        if (prop.optional) continue;
        return undefined;
      }
      const item = canonicalize(desc.value, prop.type, depth + 1, budget);
      if (item === undefined) return undefined;
      entries.push([key, item]);
    }
    return entries;
  }
  return undefined;
}

function fingerprint(value: unknown, shape: FixtureType): string | null {
  const normalized = canonicalize(value, shape, 0, { remaining: 512 });
  return normalized === undefined ? null : digest(JSON.stringify(normalized));
}

const expired = Symbol('expired');
async function probe(
  implementation: Implementation,
  fixture: Fixture,
  inputShape: FixtureType,
  outputShape: FixtureType,
  iterations: number,
  until: number,
): Promise<ProbeResult> {
  const times: number[] = [];
  let code: FixtureCode = 'PASS';
  let hash: string | null = null;
  const expected = fingerprint(fixture.output, outputShape);
  if (!fingerprint(fixture.input, inputShape)) return { code: 'INVALID_INPUT', times, hash };
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    if (start >= until) return { code: 'TIMEOUT', times, hash: null };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<symbol>(resolve => {
      timer = setTimeout(() => resolve(expired), Math.ceil(until - start));
    });
    try {
      const result: unknown = await Promise.race([implementation(freezeDeep(fixture.input)), deadline]);
      const end = performance.now();
      times.push(end - start);
      if (result === expired || end >= until) return { code: 'TIMEOUT', times, hash: null };
      hash = fingerprint(result, outputShape);
      if (hash === null) code = 'INVALID_OUTPUT';
      else if (hash !== expected) code = 'WRONG_VALUE';
    } catch {
      times.push(performance.now() - start);
      return { code: 'THREW', times, hash: null };
    } finally {
      clearTimeout(timer);
    }
    if (code !== 'PASS') break;
  }
  return { code, times, hash };
}

async function run(): Promise<void> {
  const [binding, mode] = process.argv.slice(2);
  if (binding !== 'baseline' && binding !== 'candidate') throw new Error();
  if (mode !== 'verify' && mode !== 'compare' && mode !== 'benchmark') throw new Error();
  const spec = validateSpec(parse(readFileSync(0, 'utf8')));
  const file = binding === 'baseline' ? spec.source : spec.candidate;
  if (!file || !spec.fixtures.length || spec.boundary !== 'internal') throw new Error();
  const inputShape = inferFixtureShape(spec.fixtures.map((f) => f.input));
  const outputShape = inferFixtureShape(spec.fixtures.map((f) => f.output));
  const ws = new Workspace(process.cwd());
  const module: unknown = await import(pathToFileURL(ws.path(file)).href);
  const fn: unknown = Object.getOwnPropertyDescriptor(module, spec.symbol)?.value;
  if (!callable(fn)) {
    writeFileSync(3, JSON.stringify({ error: 'MISSING_EXPORT' }));
    return;
  }
  const rows: ProbeResult[] = [];
  const until = performance.now() + spec.timeoutMs;
  for (const fixture of spec.fixtures) {
    rows.push(await probe(fn, fixture, inputShape, outputShape, mode === 'benchmark' ? 10 : 1, until));
  }
  writeFileSync(3, JSON.stringify({ rows }));
}

try {
  await run();
  process.exit(0);
} catch {
  process.exit(1);
}
