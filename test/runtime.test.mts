import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '..');
const script = 'scripts/pin-runtime.mts';

test('the complete bundled Harness SPI file set matches the SHA-256 lock offline', () => {
  const output = execFileSync(process.execPath, [script, '--check'], { cwd: root, encoding: 'utf8' });
  assert.match(output, /Verified harness-spi .+ \([0-9a-f]{40}\), \d+ files/);
});

test('the update command requires both an explicit source checkout and an immutable commit', () => {
  for (const flags of [[], ['--source', '.'], ['--source', '.', '--commit', 'main'], ['--commit', 'a'.repeat(40)]]) {
    const result = spawnSync(process.execPath, [script, ...flags], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /40 lowercase hex digits/);
  }
});

test('runtime verification rejects extra files, links, changes and missing files in an isolated copy', t => {
  const dir = mkdtempSync(join(tmpdir(), 'architect-integrity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const item of [script, 'runtime', 'runtime.lock.json']) {
    cpSync(join(root, item), join(dir, item), { recursive: true });
  }
  const check = (): number | null =>
    spawnSync(process.execPath, [script, '--check'], { cwd: dir, stdio: 'ignore' }).status;
  assert.equal(check(), 0);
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
