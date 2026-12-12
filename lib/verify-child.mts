// A fresh process for one trusted implementation. Only summaries and equality
// digests are sent to the parent. Stdout and stderr are deliberately discarded.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';
import { validateSpec, type Spec } from './blueprint.mts';
import { digest, object, parse, Workspace, type Fields } from './workspace.mts';
import type { FixtureCode, ProbeResult } from './verify.mts';

type Implementation = (params: Fields) => unknown;
type Fixture = Spec['fixtures'][number];

function callable(value: unknown): value is Implementation {
  return typeof value === 'function';
}

// Only accept plain data in the same closed, flat, scalar schema as the
// reference. Do not trust a custom serializer to report what a function returned.
function fingerprint(value: unknown, shape: Fields): string | null {
  if (types.isProxy(value) || !object(value)) return null;
  const keys = Object.keys(shape).sort();
  if (Reflect.ownKeys(value).length !== keys.length) return null;
  const values: (string | number | boolean)[] = [];
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) return null;
    const item: unknown = descriptor.value;
    if (typeof shape[key] !== typeof item ||
        !(typeof item === 'string' || typeof item === 'boolean' ||
          (typeof item === 'number' && Number.isFinite(item)))) return null;
    values.push(item);
  }
  return digest(JSON.stringify(values));
}

const expired = Symbol('expired');
async function probe(
  implementation: Implementation, fixture: Fixture, reference: Fixture, iterations: number, until: number,
): Promise<ProbeResult> {
  const times: number[] = [];
  let code: FixtureCode = 'PASS';
  let hash: string | null = null;
  const expected = fingerprint(fixture.output, reference.output);
  if (!fingerprint(fixture.input, reference.input)) return { code: 'INVALID_INPUT', times, hash };
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    if (start >= until) return { code: 'TIMEOUT', times, hash: null };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<symbol>(resolve => {
      timer = setTimeout(() => resolve(expired), Math.ceil(until - start));
    });
    try {
      const result: unknown = await Promise.race([implementation(Object.freeze({ ...fixture.input })), deadline]);
      const end = performance.now();
      times.push(end - start);
      if (result === expired || end >= until) return { code: 'TIMEOUT', times, hash: null };
      hash = fingerprint(result, reference.output);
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
  const first = spec.fixtures[0];
  if (!file || !first || spec.boundary !== 'internal') throw new Error();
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
    rows.push(await probe(fn, fixture, first, mode === 'benchmark' ? 10 : 1, until));
  }
  writeFileSync(3, JSON.stringify({ rows }));
}

try {
  await run();
  process.exit(0);
} catch {
  process.exit(1);
}
