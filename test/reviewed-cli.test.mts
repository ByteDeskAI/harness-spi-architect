import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digest, object, parse, type Fields } from '../lib/workspace.mts';

const cli = fileURLToPath(new URL('../scripts/architect.mts', import.meta.url));
const sources = [
  { path: 'secrets.mjs', text: 'import "./vendor/sdk.mjs";' },
  { path: 'vendor/sdk.mjs', text: 'import "node:crypto";\nthrow new Error("never-execute-this");' },
];
const approvals = sources.map(source => digest(source.text) + ':' + source.path);
const flags = approvals.flatMap(value => ['--reviewed-source', value]);
const clear = { rules: [{ from: '**', to: 'unrelated' }] };
const blocked = { rules: [{ from: 'vendor/sdk.mjs', to: 'node:crypto' }] };

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'architect-reviewed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'vendor'));
  writeFileSync(join(root, 'app.mjs'), 'import "./secrets.mjs";');
  for (const source of sources) writeFileSync(join(root, source.path), source.text);
  return root;
}

function run(root: string, args: readonly string[], status = 0, input = ''): string {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: root, encoding: 'utf8', timeout: 30_000, input,
    env: { ...process.env, HOME: root, USERPROFILE: root, ARCHITECT_ROOT: root },
  });
  assert.equal(result.status, status, result.stderr || result.error?.message || result.stdout.slice(0, 300));
  assert.doesNotMatch(result.stdout, /never-execute-this/);
  return result.stdout.trim();
}

interface Call {
  readonly name: string;
  readonly arguments?: Fields;
}

function mcp(root: string, startup: readonly string[], calls: readonly Call[]): Fields[] {
  const input = calls.map((params, id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }));
  const replies = run(root, ['mcp', '--access', 'inspect', ...startup], 0, input.join('\n') + '\n').split('\n');
  assert.equal(replies.length, calls.length);
  return replies.map((line, id) => {
    const reply = parse(line);
    assert.equal(reply.id, id);
    assert.ok(object(reply.result) && object(reply.result.structuredContent));
    return reply.result;
  });
}

test('only exact startup approvals can complete the scan through a second protected import', t => {
  const root = project(t);
  for (const pins of [[], flags.slice(0, 2)]) {
    const report = parse(run(root, ['govern', ...pins, '--json', JSON.stringify(clear)], 1));
    assert.equal(report.ok, false);
    assert.equal(report.truncated, true);
    if (!pins.length) assert.ok(!('reviewedSources' in report));
  }
  for (const name of ['analyze', 'map', 'assess', 'design', 'studio']) {
    const report = parse(run(root, [name, ...flags]));
    const scan = name === 'design' ? report.assessment : report;
    assert.ok(object(scan));
    assert.equal(scan.truncated, false, name);
    assert.deepEqual(scan.targetOnly, { asset: 0, protected: 0 });
    assert.deepEqual(scan.reviewedSources, sources.map(source => source.path));
  }
  const accepted = parse(run(root, ['govern', ...flags, '--json', JSON.stringify(clear)]));
  assert.equal(accepted.ok, true);
  assert.equal(accepted.truncated, false);
  assert.deepEqual(accepted.reviewedSources, sources.map(source => source.path));
  writeFileSync(join(root, 'vendor/sdk.mjs'), 'import "unexpected-module";');
  const stale = parse(run(root, ['govern', ...flags, '--json', JSON.stringify(clear)], 1));
  assert.equal(stale.ok, false);
  assert.equal(stale.truncated, true);
  assert.deepEqual(stale.reviewedSources, ['secrets.mjs']);
  assert.doesNotMatch(run(root, ['analyze', ...flags]), /unexpected-module/);
});

test('CLI rejects approvals in tool payloads and on incompatible commands', t => {
  const root = project(t);
  const payload = JSON.stringify({ ...clear, reviewedSources: approvals });
  assert.match(String(parse(run(root, ['govern', '--json', payload], 1)).error), /Invalid field/);
  for (const name of ['catalog', 'document', 'portfolio', 'spi']) {
    assert.match(String(parse(run(root, [name, ...flags], 1)).error), /--reviewed-source/);
  }
  for (const name of ['analyze', 'mcp']) {
    const invalid = parse(run(root, [name, '--reviewed-source', 'bogus:secrets.mjs'], 1));
    assert.equal(invalid.ok, false);
  }
});

test('MCP host approvals reach governance while requests cannot grant or replace access', t => {
  const root = project(t);
  const check = { name: 'architect_govern', arguments: clear };
  const [denied, partial] = mcp(root, [], [
    { name: 'architect_govern', arguments: { ...clear, reviewedSources: approvals } }, check,
  ]);
  assert.ok(denied?.isError && object(denied.structuredContent));
  assert.match(String(denied.structuredContent.error), /Invalid field/);
  assert.ok(partial?.isError && object(partial.structuredContent) && partial.structuredContent.truncated);

  const [injected, clean, violation, catalog] = mcp(root, flags, [
    { name: 'architect_analyze', arguments: { 'reviewed-source': [] } },
    check,
    { name: 'architect_govern', arguments: blocked },
    { name: 'architect_catalog' },
  ]);
  assert.equal(injected?.isError, true);
  assert.equal(clean?.isError, false);
  assert.ok(object(clean.structuredContent) && clean.structuredContent.ok === true);
  assert.ok(violation?.isError && object(violation.structuredContent));
  assert.equal(violation.structuredContent.truncated, false);
  const hits = violation.structuredContent.violations;
  assert.ok(Array.isArray(hits) && hits.length === 1 && object(hits[0]));
  assert.equal(hits[0].from, 'vendor/sdk.mjs');
  assert.equal(hits[0].to, 'node:crypto');
  assert.equal(catalog?.isError, false);
});
