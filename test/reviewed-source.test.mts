import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyze, checkGovernance } from '../lib/analysis.mts';
import { parseReviewedSources, type ReviewedSource } from '../lib/reviewed-source.mts';

function fixture(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'reviewed-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root: string, path: string, body: string | Buffer): ReviewedSource {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), body);
  return { path, sha256: createHash('sha256').update(body).digest('hex') };
}

test('only exact, unique, bounded source pins can extend the inventory', () => {
  const hash = 'b'.repeat(64);
  const valid = hash + ':lib/credentials.mjs';
  assert.deepEqual(parseReviewedSources([valid]), [{ path: 'lib/credentials.mjs', sha256: hash }]);
  for (const path of [
    'lib/ordinary.js', '../secrets.mjs', '/secrets.mjs', 'lib\\secrets.mjs', 'lib//secrets.mjs',
    'vendor/*.mjs', 'vendor/../sdk.mjs', 'vendor/a/b.js', '.ssh/secrets.mjs', 'node_modules/secrets.mjs',
    'vendor/package.json', 'vendor/.env.js', 'lib/secrets.env.mjs', 'private-key.mjs', 'secrets/key.go',
    'vendor/pkg.go', 'vendor/app.min.js', 'dist/vendor/sdk.mjs', 'vendor/types.d.ts', 'secrets.txt',
  ]) assert.throws(() => parseReviewedSources([hash + ':' + path]), /reviewed source/i, path);
  assert.throws(() => parseReviewedSources([valid, valid]), /duplicate/);
  assert.throws(() => parseReviewedSources(['z'.repeat(64) + ':lib/secrets.mjs']));
  assert.throws(() => parseReviewedSources(Array.from({ length: 65 }, (_, i) => hash + ':vendor/' + i + '.js')));
});

test('reviewed Go sources complete the package, enforce outgoing rules and expose cycles', t => {
  const root = fixture(t);
  write(root, 'go.mod', 'module example.org/app\n');
  write(root, 'app.go', 'package app\nimport "example.org/app/secrets"');
  const main = write(root, 'secrets/core.go', 'package secrets\nimport "example.org/app"\n');
  const spec = write(root, 'secrets/core_test.go', 'package secrets\nimport "testing"');
  const partial = analyze(root, { reviewedSources: [main] });
  assert.equal(checkGovernance(partial, []).ok, false);
  assert.match(partial.warnings.join(' '), /Go package/);
  const full = analyze(root, { reviewedSources: [spec, main] });
  assert.deepEqual(full.warnings, []);
  assert.deepEqual(full.cycles, [['.', 'secrets']]);
  assert.equal(full.targetOnly.protected, 0);
  assert.equal(checkGovernance(full, [{ from: 'secrets/**', to: 'os' }]).ok, true);
  const report = checkGovernance(full, [{ from: 'secrets/**', to: 'example.org/app' }]);
  assert.equal(report.ok, false);
  assert.equal(report.truncated, false);
  assert.equal(report.violations[0]?.from, main.path);
  assert.equal(report.violations[0]?.line, 2);
  assert.equal(checkGovernance(full, [{ from: '**', to: 'testing' }]).violations[0]?.from, spec.path);
  assert.equal(analyze(root).targetOnly.protected, 1);
});

test('reviewing one file cannot hide skipped Go siblings in an ordinary directory', t => {
  const root = fixture(t);
  write(root, 'go.mod', 'module example.org/app');
  const pin = write(root, 'pkg/credential.go', 'package pkg');
  const scan = () => analyze(root, { reviewedSources: [pin] });
  assert.equal(scan().truncated, false);
  const file = join(root, 'pkg/secrets.go');
  symlinkSync('credential.go', file);
  assert.equal(scan().truncated, true);
  rmSync(file);
  write(root, 'pkg/.ignore', 'secrets.go');
  write(root, 'pkg/secrets.go', 'package pkg');
  assert.equal(scan().truncated, true);
  rmSync(file);
  write(root, 'pkg/other.generated.go', 'package pkg');
  assert.equal(scan().truncated, true);
});

test('reviewed imports do not expose calls, literals or the grant and use the original byte digest', t => {
  const root = fixture(t);
  write(root, 'app.ts', 'import "./secrets.ts";');
  const pin = write(root, 'secrets.ts', '\uFEFFimport "./app.ts";\r\nfetch("hidden-value");\r\nprocess.env;\r\n');
  const report = analyze(root, { reviewedSources: [pin] });
  assert.deepEqual(report.cycles, [['app.ts', 'secrets.ts']]);
  assert.deepEqual(report.integrations, []);
  assert.deepEqual(report.reviewedSources, ['secrets.ts']);
  assert.ok(!JSON.stringify(report).includes(pin.sha256));
  assert.ok(!JSON.stringify(report).includes('hidden-value'));
  assert.equal(report.edges[1]?.line, 1);
  assert.equal(report.truncated, false);
});

test('review cannot bypass links, nested scopes, ignored paths or decode limits', t => {
  const root = fixture(t);
  const pin = write(root, 'vendor/sdk.mjs', 'import "unused";');
  const scan = (item: ReviewedSource): void => {
    const report = analyze(root, { reviewedSources: [item] });
    assert.deepEqual(report.reviewedSources, []);
    assert.equal(report.truncated, true);
    assert.equal(checkGovernance(report, []).ok, false);
    assert.ok(!JSON.stringify(report).includes('unused'));
  };
  for (const name of ['.gitignore', 'package.json', 'go.mod']) {
    write(root, 'vendor/' + name, '');
    scan(pin);
    rmSync(join(root, 'vendor', name));
  }
  write(root, '.ignore', 'vendor/sdk.mjs');
  scan(pin);
  rmSync(join(root, '.ignore'));
  linkSync(join(root, pin.path), join(root, 'second'));
  scan(pin);
  rmSync(join(root, pin.path));
  symlinkSync('../second', join(root, pin.path));
  scan(pin);
  rmSync(join(root, 'vendor'), { recursive: true });
  scan(pin);
  symlinkSync('.', join(root, 'vendor'));
  scan(pin);
  rmSync(join(root, 'vendor'));
  for (const data of [Buffer.from([0]), Buffer.from([255]), Buffer.alloc(384 * 1024 + 1, 97)]) {
    scan(write(root, pin.path, data));
  }
});

test('emitted names resolve reviewed TypeScript but cannot hide an exact protected target', t => {
  const root = fixture(t);
  for (const [emitted, source] of [['mjs', 'mts'], ['cjs', 'cts'], ['js', 'ts'], ['jsx', 'tsx']] as const) {
    const base = 'lib/check-secrets-' + emitted;
    const caller = write(root, 'checks/credentials-' + emitted + '.spec.ts', 'import "../' + base + '.' + emitted + '";');
    const target = write(root, base + '.' + source, 'import "node:child_process";');
    const approved = [caller, target];
    const read = () => analyze(root, { reviewedSources: approved });
    const matched = read();
    assert.equal(matched.truncated, false);
    assert.equal(matched.edges.find(edge => edge.from === caller.path)?.to, target.path);
    assert.equal(checkGovernance(matched, [{ from: target.path, to: 'node:child_process' }]).ok, false);
    const exact = write(root, base + '.' + emitted, 'import "node:net";');
    const blocked = read();
    assert.equal(blocked.truncated, true);
    assert.equal(blocked.edges.find(edge => edge.from === caller.path)?.targetOnly, 'protected');
    approved.push(exact);
    const actual = read();
    assert.equal(actual.truncated, false);
    assert.equal(actual.edges.find(edge => edge.from === caller.path)?.to, exact.path);
  }
});

test('stale digests consume the same total read budget as successful checks', t => {
  const root = fixture(t);
  const reviewedSources: ReviewedSource[] = [];
  const data = Buffer.alloc(384 * 1024, 97);
  for (let i = 0; i < 32; i++) {
    const pin = write(root, 'vendor/file' + i + '.mjs', data);
    reviewedSources.push({ ...pin, sha256: '0'.repeat(64) });
  }
  reviewedSources.push(write(root, 'vendor/last.mjs', 'import "unused"'));
  const scan = analyze(root, { reviewedSources });
  assert.match(scan.warnings.join(' '), /inventory limit/);
  assert.deepEqual(scan.reviewedSources, []);
});

test('a split or oversized import in reviewed code cannot produce a passing gate', t => {
  const root = fixture(t);
  for (const body of ['export { v } from\n "./a.js"', 'require(\n "./a.js"\n)', ' '.repeat(4097)]) {
    const pin = write(root, 'secrets.mjs', body);
    assert.equal(checkGovernance(analyze(root, { reviewedSources: [pin] }), []).ok, false);
  }
});
