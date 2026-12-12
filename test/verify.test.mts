import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { generate, validateSpec, type Binding, type Spec } from '../lib/blueprint.mts';
import { verify } from '../lib/verify.mts';
import { Workspace } from '../lib/workspace.mts';

const spec: Spec = validateSpec({
  name: 'calc', symbol: 'double', source: 'lib/base.mts', candidate: 'lib/new.js',
  fixtures: [
    { input: { n: 1 }, output: { n: 2, label: 'sample-private' } },
    { input: { n: 3 }, output: { n: 6, label: 'sample-private' } },
  ],
});
const good = "export function double({ n }: { n: number }) { return { n: 2 * n, label: 'sample-private' }; }";
const replacement = "export async function double({ n }) { return { label: 'sample-private', n: n + n }; }";
interface Project {
  readonly ws: Workspace;
  write(file: string, source: string): void;
}

function project(t: TestContext, binding: Binding = 'baseline'): Project {
  const root = mkdtempSync(join(tmpdir(), 'architect-checks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(file: string, source: string): void {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
  }
  write('package.json', '{"type":"module"}');
  write('lib/base.mts', good);
  write('lib/new.js', replacement);
  for (const artifact of generate(spec, binding)) write(artifact.file, artifact.content);
  return { ws: new Workspace(root), write };
}

test('verification runs the current provider and applied port without exercising the alternative', t => {
  const { ws, write } = project(t, 'candidate');
  write('lib/base.mts', "throw Error('must not be imported');");
  const report = verify(ws, spec, 'verify', 'candidate');
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.contractTest.status, 'passed');
  assert.deepEqual(report.providers.map(p => p.binding), ['candidate']);
  assert.equal(report.providers[0]?.fixtures.length, 2);
  assert.ok(report.providers[0]?.fixtures.every(f => f.ok && f.iterations === 1 && f.p95Ms === undefined));
  assert.doesNotMatch(JSON.stringify(report), /sample-private/);
  write('.harness-spi/calc/contract.test.mts', "throw Error('sample-private');");
  const broken = verify(ws, spec, 'verify', 'candidate');
  assert.equal(broken.ok, false);
  assert.equal(broken.contractTest.status, 'failed');
  assert.doesNotMatch(JSON.stringify(broken), /sample-private/);
});

test('comparison checks both implementations and fixture values, ignoring object field order', t => {
  const { ws, write } = project(t);
  const report = verify(ws, spec, 'compare', 'baseline');
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual(report.comparison, [{ index: 0, equal: true }, { index: 1, equal: true }]);
  assert.deepEqual(report.providers.map(p => p.binding), ['baseline', 'candidate']);
  write('lib/new.js', replacement.replace('n + n', 'n + 1'));
  const changed = verify(ws, spec, 'compare', 'baseline');
  assert.equal(changed.ok, false);
  assert.equal(changed.providers[1]?.fixtures[1]?.code, 'WRONG_VALUE');
  assert.deepEqual(changed.comparison, [{ index: 0, equal: true }, { index: 1, equal: false }]);
  write('lib/base.mts', good.replace('2 * n', 'n + 1'));
  const bothWrong = verify(ws, spec, 'compare', 'baseline');
  assert.equal(bothWrong.comparison?.[1]?.equal, true);
  assert.equal(bothWrong.ok, false);
});

test('only benchmark mode repeats calls and includes latency percentiles', t => {
  const { ws } = project(t);
  const report = verify(ws, spec, 'benchmark', 'baseline');
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.providers.length, 2);
  for (const provider of report.providers) {
    for (const row of provider.fixtures) {
      assert.equal(row.iterations, 10);
      assert.ok(typeof row.p50Ms === 'number' && typeof row.p95Ms === 'number');
      assert.ok(row.p95Ms >= row.p50Ms);
    }
  }
});

test('rejects missing exports, extra fields, thrown data and unresolved calls without logging payloads', t => {
  const { ws, write } = project(t);
  for (const [source, expected] of [
    ['export const other = 1;', 'Missing named function export'],
    [good.replace('2 * n', 'NaN'), 'INVALID_OUTPUT'],
    [good.replace('2 * n', '2 * n, unexpected: 1'), 'INVALID_OUTPUT'],
    ["export function double() { console.log('private-log'); throw Error('private-message'); }", 'THREW'],
    ['export function double() { return new Promise(() => {}); }', 'TIMEOUT'],
    ['process.exit(0);', 'Invalid or incomplete provider test report'],
  ] as const) {
    write('lib/base.mts', source);
    const report = verify(ws, { ...spec, timeoutMs: 50 }, 'verify', 'baseline');
    assert.equal(report.ok, false);
    assert.equal(report.error, expected);
    assert.doesNotMatch(JSON.stringify(report), /private-log|private-message|sample-private/);
  }
});

test('fresh Node process omits inherited credentials and disallows accidental writes', t => {
  const { ws, write } = project(t);
  const key = 'TEST_ARCHITECT_VERIFY_INHERITANCE';
  const saved = process.env[key];
  process.env[key] = 'sensitive';
  t.after(() => {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  });
  write('lib/base.mts', 'if(process.env.' + key + ') throw Error("leaked");\n' + good);
  assert.equal(verify(ws, spec, 'verify', 'baseline').ok, true);
  write('lib/base.mts', "import { writeFileSync } from 'node:fs'; writeFileSync('unexpected','');\n" + good);
  assert.equal(verify(ws, spec, 'verify', 'baseline').ok, false);
  assert.equal(existsSync(join(ws.root, 'unexpected')), false);
});

test('external, absent, linked and malformed targets are rejected before loading modules', t => {
  const { ws } = project(t);
  const unbound: Spec = { ...spec, source: undefined, candidate: undefined };
  assert.match(verify(ws, { ...unbound, boundary: 'external' }, 'verify', 'baseline').error ?? '', /isolated transport/);
  assert.match(verify(ws, unbound, 'verify', 'baseline').error ?? '', /baseline/);
  assert.match(verify(ws, { ...spec, candidate: undefined }, 'compare', 'baseline').error ?? '', /candidate/);
  assert.match(verify(ws, { ...spec, fixtures: [] }, 'verify', 'baseline').error ?? '', /Invalid specification/);
  if (process.platform !== 'win32') {
    symlinkSync('base.mts', join(ws.root, 'lib/linked.mts'));
    assert.match(verify(ws, { ...spec, source: 'lib/linked.mts' }, 'verify', 'baseline').error ?? '', /regular workspace/);
  }
});

test('the parent deadline stops a child whose event loop cannot service its own timer', t => {
  const { ws, write } = project(t);
  write('lib/base.mts',
    'export async function double() { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000); }');
  const result = verify(ws, { ...spec, timeoutMs: 50 }, 'verify', 'baseline');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'TIMEOUT');
  assert.equal(result.contractTest.status, 'not-run');
});
