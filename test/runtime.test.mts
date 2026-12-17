import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { CONTRACTS } from '../runtime/catalog/src/contracts.mts';
import { TCK_SUITES } from '../runtime/catalog/src/tck.mts';
import { emitBuiltInContractsRegistryFile } from '../runtime/lib/spi-codegen/registry-emitter.mts';

const root = resolve(import.meta.dirname, '..');
const script = 'scripts/pin-runtime.mts';

// During coverage the runner owns these copies until it verifies their bytes.
function pinDirectory(t: TestContext, name: 'catalog' | 'integrity'): string {
  const root = process.env.ARCHITECT_TEST_PINS;
  if (root) {
    const dir = join(root, name);
    mkdirSync(dir);
    return dir;
  }
  const dir = mkdtempSync(join(tmpdir(), 'architect-' + name + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the complete bundled Harness SPI file set matches the SHA-256 lock offline', () => {
  const output = execFileSync(process.execPath, [script, '--check'], { cwd: root, encoding: 'utf8' });
  assert.match(output, /Verified harness-spi .+ \([0-9a-f]{40}\), \d+ files/);
});

test('the pinned Rulebook Engine catalog agrees on the public hub, revision and generated types', () => {
  const id = 'rulebook-engine@0.1';
  const hub = 'rulebook-global-hub';
  const remote = 'https://github.com/ryanhelms/rulebook-global-hub.git';
  const suite = TCK_SUITES[id];
  assert.equal(CONTRACTS.find(contract => contract.id === id)?.version, '0.1.1');
  assert.equal(suite?.version, '0.1.1');
  assert.equal(readFileSync(join(root, 'runtime/lib/generated-contracts.mts'), 'utf8'),
    emitBuiltInContractsRegistryFile(CONTRACTS));
  const fixtures = new Map(suite?.fixtures?.map(fixture => [fixture.op, fixture]));
  assert.partialDeepStrictEqual(fixtures.get('status')?.result, { hubSource: remote });
  assert.partialDeepStrictEqual(fixtures.get('subscribe'), { params: { source: remote }, result: { source: remote } });
  assert.partialDeepStrictEqual(fixtures.get('effective-rules')?.result, { rules: [{ source: hub }] });
  assert.partialDeepStrictEqual(fixtures.get('explain')?.result, { source: hub });
});

test('the update command requires both an explicit source checkout and an immutable commit', () => {
  for (const flags of [
    [], ['--source', '.'], ['--source', '.', '--commit', 'main'], ['--commit', 'a'.repeat(40)],
    ['--source', '.', '--commit', 'a'.repeat(40), '--catalog-commit', 'main'],
    ['--source', '.', '--catalog-commit', 'a'.repeat(40)], ['--check', '--catalog-commit', 'a'.repeat(40)],
  ]) {
    const result = spawnSync(process.execPath, [script, ...flags], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /40 lowercase hex digits/);
  }
});

test('an immutable catalog pin replaces the catalog and its channel modules and rejects incomplete updates', t => {
  const dir = pinDirectory(t, 'catalog');
  const source = join(dir, 'upstream');
  const lock = join(dir, 'runtime.lock.json');
  const env = { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE, PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  for (const item of [script, 'runtime', 'runtime.lock.json']) {
    cpSync(join(root, item), join(dir, item), { recursive: true });
  }
  cpSync(join(root, 'runtime'), source, { recursive: true });
  const git = (...args: string[]): string => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd: source, encoding: 'utf8', env }).trim();
  const snapshot = (): string => {
    git('add', '-A');
    return git('commit-tree', git('write-tree'), '-m', 'Offline pin fixture');
  };
  const pin = (...args: string[]): SpawnSyncReturns<string> =>
    spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8', env });
  git('init', '-q', '--object-format=sha1');
  const base = snapshot();
  const baseFlags = ['--source', source, '--commit', base];
  const catalog = ['catalog/src/lifecycle.mts', 'catalog/src/marketplace-read.mts', 'catalog/src/contracts.mts', 'catalog/src/tck.mts', 'lib/generated-contracts.mts'];
  const untouched = 'lib/container.mts';
  writeFileSync(join(source, untouched), 'This change must stay upstream.');
  for (const file of catalog) writeFileSync(join(source, file), '// New catalog: ' + file);
  const revision = snapshot();
  const flags = [...baseFlags, '--catalog-commit', revision];
  rmSync(join(source, 'catalog/src/marketplace-read.mts'));
  const missingChannel = snapshot();
  writeFileSync(join(source, 'catalog/src/marketplace-read.mts'), '// restored');
  rmSync(join(source, 'lib/generated-contracts.mts'));
  const incomplete = snapshot();
  symlinkSync('../LICENSE', join(source, 'lib', 'bad-link'));
  assert.match(pin('--source', source, '--commit', snapshot()).stderr, /Invalid upstream tree/);
  rmSync(join(source, 'lib', 'bad-link'));
  writeFileSync(join(source, 'package.json'), '{}');
  assert.match(pin('--source', source, '--commit', snapshot()).stderr, /upstream package identity/);

  const original = readFileSync(lock, 'utf8');
  assert.match(pin(...baseFlags, '--catalog-commit', missingChannel).stderr, /Incomplete upstream catalog/);
  assert.match(pin(...baseFlags, '--catalog-commit', incomplete).stderr, /Incomplete upstream catalog/);
  assert.match(pin(...baseFlags, '--catalog-commit', git('write-tree')).stderr, /Expected a Git commit/);
  assert.match(pin(...flags, '--lock-only').stderr, /Bundled files differ from upstream/);
  assert.equal(readFileSync(lock, 'utf8'), original);
  assert.equal(pin('--check').status, 0);

  // A failed swap or lock publication must leave the old pin usable.
  const fault = join(dir, 'fault.mjs');
  writeFileSync(fault, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (String(from).endsWith(process.env.FAIL_SOURCE)) throw new Error('fixture rename denied');
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `);
  for (const [request, suffix] of [[flags, '/new.lock'], [flags, '/runtime'], [baseFlags, '/new.lock']] as const) {
    const failed = spawnSync(process.execPath, ['--import', fault, script, ...request], {
      cwd: dir, encoding: 'utf8', env: { ...env, FAIL_SOURCE: suffix },
    });
    assert.match(failed.stderr, /fixture rename denied/);
    assert.equal(readFileSync(lock, 'utf8'), original);
    assert.equal(pin('--check').status, 0);
  }
  rmSync(lock);
  assert.match(pin(...flags).stderr, /unlocked runtime/);
  assert.equal(pin(...baseFlags, '--lock-only').status, 0);
  assert.equal(pin('--check').status, 0);

  const updated = pin(...flags);
  assert.equal(updated.status, 0, updated.stderr);
  assert.ok(updated.stdout.includes('catalog ' + revision));
  assert.deepEqual(readFileSync(join(dir, 'runtime', untouched)), readFileSync(join(root, 'runtime', untouched)));
  for (const file of catalog) assert.equal(readFileSync(join(dir, 'runtime', file), 'utf8'), '// New catalog: ' + file);
  const split = readFileSync(lock, 'utf8');
  assert.ok(split.includes('"commit": "' + base + '"'));
  assert.ok(split.includes('"commit": "' + revision + '"'));
  assert.equal(pin('--check').status, 0);
  writeFileSync(lock, split.replace(revision, 'main'));
  assert.match(pin('--check').stderr, /Invalid catalog pin/);
  writeFileSync(lock, split.replace('catalog/src/contracts.mts', 'lib/container.mts'));
  assert.match(pin('--check').stderr, /Runtime differs/);
  writeFileSync(lock, split);
  const restored = pin(...baseFlags);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(readFileSync(lock, 'utf8').includes('"catalog"'), false);
  assert.equal(pin('--check').status, 0);
});

test('runtime verification rejects extra files, links, changes and missing files in an isolated copy', t => {
  const dir = pinDirectory(t, 'integrity');
  for (const item of [script, 'runtime', 'runtime.lock.json']) {
    cpSync(join(root, item), join(dir, item), { recursive: true });
  }
  const check = (): number | null =>
    spawnSync(process.execPath, [script, '--check'], { cwd: dir, stdio: 'ignore' }).status;
  assert.equal(check(), 0);
  const lock = join(dir, 'runtime.lock.json');
  const original = readFileSync(lock);
  writeFileSync(lock, '{}');
  assert.equal(check(), 1);
  rmSync(lock);
  symlinkSync('runtime/package.json', lock);
  assert.equal(check(), 1);
  rmSync(lock);
  writeFileSync(lock, original);
  const pkg = join(dir, 'runtime/package.json');
  const metadata = readFileSync(pkg);
  writeFileSync(pkg, '{}');
  assert.equal(check(), 1);
  writeFileSync(pkg, metadata);
  const extra = join(dir, 'runtime', 'extra.mts');
  writeFileSync(extra, 'export {};');
  assert.equal(check(), 1);
  rmSync(extra);
  if (process.platform !== 'win32') {
    symlinkSync('LICENSE', extra);
    assert.equal(check(), 1);
    rmSync(extra);
  }
  const file = join(dir, 'runtime', 'lib', 'container.mts');
  writeFileSync(file, 'export {};');
  assert.equal(check(), 1);
  rmSync(file);
  assert.equal(check(), 1);
});

test('the verified runtime exposes matching marketplace and lifecycle channels to offline callers', () => {
  const channels = [
    ['marketplace-repository@0.1', '0.1.0', ['resolve-ref', 'read-file']],
    ['marketplace-release@0.1', '0.1.0', ['find-release', 'read-asset']],
    ['plugin-lifecycle@0.2', '0.2.0', ['inspect', 'diff', 'plan', 'adopt', 'repair', 'prepare-release', 'apply', 'verify-release']],
  ] as const;
  const listing = execFileSync(process.execPath, ['scripts/architect.mts', 'catalog'], { cwd: root, encoding: 'utf8' });
  for (const [id, version, operations] of channels) {
    const contract = CONTRACTS.find(item => item.id === id);
    assert.equal(contract?.version, version, id);
    assert.deepEqual(Object.keys(contract?.operations ?? {}).sort(), [...operations].sort());
    assert.equal(TCK_SUITES[id]?.version, version);
    assert.equal(TCK_SUITES[id]?.contract, id);
    assert.ok(listing.includes(JSON.stringify(id)));
  }
  assert.ok(CONTRACTS.some(item => item.id === 'plugin-lifecycle@0.1'));
});

test('Swift packages emitted by the embedded SPI retain test-to-library edges under static analysis', async t => {
  const { SpiCodegenProfile } = await import('../runtime/lib/spi-codegen/profile.mts');
  const { analyze } = await import('../lib/analysis.mts');
  const { Workspace } = await import('../lib/workspace.mts');
  const dir = mkdtempSync(join(tmpdir(), 'architect-swift-catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Workspace(dir);
  const contract = CONTRACTS.find(item => item.id === 'marketplace-repository@0.1');
  assert.ok(contract);
  const { coreBundle } = new SpiCodegenProfile().generateForTarget(contract, TCK_SUITES[contract.id], 'swift');
  const files = coreBundle.files.filter(file => file.path.endsWith('.swift'));
  ws.commit(files.map(file => ({ file: file.path, before: null, after: file.content })));
  const scan = analyze(dir);
  assert.deepEqual(scan.languages, ['Swift']);
  assert.deepEqual(scan.warnings, []);
  assert.equal(scan.files.length, files.length);
  assert.ok(scan.edges.some(edge => edge.from.startsWith('Tests/') && edge.kind === 'local' && edge.to.startsWith('Sources/')));
});
