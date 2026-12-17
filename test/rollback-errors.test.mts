import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import children from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { Workspace, fields } from '../lib/workspace.mts';
import { apply, plan, switchProvider, status } from '../lib/migration.mts';
import { verify } from '../lib/verify.mts';
import { validateSpec } from '../lib/blueprint.mts';
import { FixtureRepo } from './fixture-repo.mts';
import example from '../examples/quote/plan.json' with { type: 'json' };

test('workspace rejects non-files, ambiguous updates, unsafe paths and lossy reads', (t) => {
  const repo = new FixtureRepo(t),
    ws = new Workspace(repo.root);
  assert.throws(() => fields([]), /JSON object/);
  for (const value of [Buffer.from([255]), 'a\0b', ' '.repeat(1048577)]) {
    repo.put('invalid', value);
    assert.throws(() => ws.read('invalid'), /UTF-8|regular/);
  }
  assert.throws(() => new Workspace(ws.path('invalid')), /directory/);
  for (const file of ['vendor/a', 'node_modules/b', 'file.', '../outside'])
    assert.throws(() => ws.path(file), /Unsafe/);
  const change = { file: 'x', before: null, after: 'after' };
  assert.throws(() => ws.commit([change, change]), /Conflicting/);
});
test('rollback preserves concurrent edits and identifies partial writes', (t) => {
  for (const conflict of [false, true]) {
    const repo = new FixtureRepo(t);
    class RacingWorkspace extends Workspace {
      reads = 0;
      override read(file: string): string {
        if (file === 'second' && ++this.reads === 3) {
          repo.put(file, 'someone else');
          if (conflict) repo.put('first', 'other');
        }
        return super.read(file);
      }
    }
    const ws = new RacingWorkspace(repo.root);
    for (const file of ['first', 'second']) repo.put(file, 'before');
    assert.throws(
      () => ws.commit(['first', 'second'].map((file) => ({ file, before: 'before', after: 'after' }))),
      conflict ? /Partial write.*first/ : /Concurrent change/
    );
    assert.equal(ws.read('first'), conflict ? 'other' : 'before');
    assert.equal(ws.read('second'), 'someone else');
    assert.ok(!fs.readdirSync(ws.root).some((name) => name.endsWith('.tmp')));
  }
});
test('failed apply removes only its empty directory', (t) => {
  for (const kind of ['absent', 'empty', 'occupied']) {
    const repo = new FixtureRepo(t);
    class FailedWorkspace extends Workspace {
      override commit(): never {
        if (kind !== 'absent') fs.mkdirSync(this.path('.harness-spi/pricing'), { recursive: true });
        if (kind === 'occupied') repo.put('.harness-spi/pricing/other', 'retain');
        throw Error('disk unavailable');
      }
    }
    const ws = new FailedWorkspace(repo.root);
    const spec = { name: 'pricing', symbol: 'quote', fixtures: example.fixtures };
    const preview = plan(ws, spec);
    assert.throws(() => apply(ws, { spec, planId: preview.planId }), /disk unavailable/);
    assert.equal(fs.existsSync(ws.path('.harness-spi/pricing')), kind === 'occupied');
  }
});
test('provider comparisons reject truncated or contradictory child reports and undo failed switches', (t) => {
  const repo = new FixtureRepo(t);
  fs.cpSync('examples/quote', repo.root, { recursive: true });
  const ws = new Workspace(repo.root);
  const spec = validateSpec({ ...example, fixtures: example.fixtures.slice(0, 1) });
  const valid = { code: 'PASS', hash: 'a'.repeat(64), times: [1] };
  let output: string | null = null;
  const mock = t.mock.method(children, 'spawnSync', () => ({ status: 0, output: [null, null, null, output] }));
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const check = () => verify(ws, spec, 'verify', 'baseline');
  assert.match(check().error ?? '', /incomplete/);
  for (const rows of [
    [],
    [{ ...valid, code: 'unknown' }],
    [{ ...valid, hash: 'invalid' }],
    [{ ...valid, times: [] }],
    [{ ...valid, times: [-1] }],
  ]) {
    output = JSON.stringify({ rows });
    assert.match(check().error ?? '', /incomplete/);
  }
  output = JSON.stringify({ rows: [valid] });
  assert.equal(check().contractTest.status, 'not-run');
  const bad = JSON.stringify({ rows: [{ ...valid, hash: 'b'.repeat(64) }] });
  mock.mock.mockImplementationOnce(() => ({ status: 0, output: [null, null, null, bad] }));
  assert.equal(verify(ws, spec, 'compare', 'baseline').error, 'Provider results differ');
  apply(ws, { spec, planId: plan(ws, spec).planId });
  const path = '.harness-spi/pricing/receipt.json';
  const initial = ws.read(path);
  let calls = 0;
  mock.mock.mockImplementation(() => ({ status: ++calls === 4 ? 1 : 0, output: [null, null, null, output] }));
  assert.throws(() => switchProvider(ws, 'pricing', 'candidate'), /failed its contract suite/);
  assert.equal(ws.read(path), initial);
  assert.equal(status(ws, 'pricing').binding, 'baseline');
});
test('MCP processes a final frame without a newline and reports oversized or malformed requests', (t) => {
  const r = new FixtureRepo(t);
  for (const [body, expected] of [
    ['{"id":1,"jsonrpc":"2.0","method":"ping"}', /"result"/],
    ['{"id":1}', /Invalid JSON-RPC/],
    [' '.repeat(1048577), /exceeds/],
  ] as const) {
    const proc = r.run('scripts/architect.mts', ['mcp'], body);
    assert.equal(proc.status, 0, proc.stderr);
    assert.match(proc.stdout, expected);
  }
});
