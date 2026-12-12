import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('plugin manifests keep matching semver versions', () => {
  const files = [
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
    '.antigravity-plugin/plugin.json',
    'package.json',
  ];
  const versions = files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')).version);
  assert.equal(new Set(versions).size, 1);
});
