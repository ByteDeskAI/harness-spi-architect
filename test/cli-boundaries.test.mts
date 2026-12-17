import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync } from 'node:fs';
import { FixtureRepo } from './fixture-repo.mts';
import { execute } from '../lib/commands.mts';
import { Workspace, parse } from '../lib/workspace.mts';
import example from '../examples/quote/plan.json' with { type: 'json' };
import { analyze } from '../lib/analysis.mts';

const cli = 'scripts/architect.mts';
test('CLI validates flags, access, and bounded file inputs before running commands', (t) => {
  const r = new FixtureRepo(t);
  r.put('large', ' '.repeat(1048577));
  for (const [args, error] of [
    [['help', '--reviewed-source=x'], /dependency scans/],
    [['mcp', '--access', 'admin'], /Invalid access/],
    [['missing'], /Unknown command/],
    [['catalog', '--access', 'write'], /MCP host/],
    [['catalog', '--stdin', '--json', '{}'], /one input/],
    [['catalog', '--plan-id', 'wrong'], /only for apply/],
    [['catalog', '--input', 'large'], /exceeds/],
    [['govern', '--json', '{"rules":[]}'], /forbidden dependency/],
  ] as const) {
    const proc = r.run(cli, [...args]);
    assert.equal(proc.status, 1);
    assert.match(proc.stdout, error);
  }
  assert.match(r.run(cli, ['--help']).stdout, /usage/);
  assert.equal(r.run(cli, ['spi', '--help']).status, 0);
});
test('CLI plans from disk, applies from stdin and dispatches reversible provider operations', (t) => {
  const r = new FixtureRepo(t);
  cpSync('examples/quote', r.root, { recursive: true });
  const plan = r.run(cli, ['plan', '--input', 'plan.json']);
  assert.equal(plan.status, 0, plan.stdout);
  const { planId } = parse(plan.stdout);
  assert.ok(typeof planId === 'string');
  const applied = r.run(cli, ['apply', '--stdin', '--plan-id', planId], JSON.stringify(example));
  assert.equal(applied.status, 0, applied.stdout);
  const ws = new Workspace(r.root);
  const name = example.name;
  for (const command of ['status', 'verify', 'compare', 'benchmark', 'switch', 'rollback']) {
    const result = execute(command, command === 'switch' ? { name, target: 'candidate' } : { name }, ws);
    assert.ok('ok' in result && result.ok, JSON.stringify(result));
  }
  assert.ok('contract' in execute('contract', example, ws));
  assert.ok('files' in execute('generate', { language: 'ts', spec: example }, ws));
  assert.throws(() => execute('extract', { name, source: 'unknown.mts', symbol: 'quote' }, ws), /absent/);
  assert.throws(() => execute('unknown', {}, ws), /unknown|unsupported/i);
});

test('unsafe ignore rules and deep trees never yield a clean scan', (t) => {
  const r = new FixtureRepo(t);
  for (const name of ['large', 'many', 'directory']) r.put(name + '/private.ts', 'export const privateData=1');
  r.put('large/.ignore', 'x'.repeat(65537));
  r.put('many/.ignore', Array.from({ length: 513 }, (_, i) => 'pattern' + i).join('\n'));
  r.put('directory/.ignore/entry', '');
  r.put('nested/'.repeat(22) + 'deep.ts', '');
  r.put('public.ts', 'export const ok=true');
  const report = analyze(r.root);
  assert.deepEqual(
    report.files.map((f) => f.path),
    ['public.ts']
  );
  assert.match(report.warnings.join(' '), /ignore rules/);
  assert.match(report.warnings.join(' '), /traversal limit/);
});
