import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { FixtureRepo } from './fixture-repo.mts';
const hook = 'scripts/check-lifecycle.mts';
const version = '1.2.3';
test('release checks read the index and every pushed object independently of the working tree', (t) => {
  const r = new FixtureRepo(t);
  const check = (ids: string): string => {
    const result = r.run(hook, ['--pre-push'], ids);
    return result.stderr || String(result.status);
  };
  const save = (): string => {
    r.git('add', '-A');
    return r.git('commit-tree', r.git('write-tree'), '-m', 'sample');
  };
  const push = (): string => check('ref ' + save());
  assert.match(check('bad'), /Unexpected/);
  assert.equal(check('deleted ' + '0'.repeat(40)), '0');
  assert.match(check('ref ' + 'a'.repeat(40)), /Cannot inspect/);
  assert.match(r.run(hook, ['--unknown']).stderr, /Expected/);
  assert.equal(push(), '0');
  r.put('package.json', { version });
  r.git('add', 'package.json');
  r.put('package-lock.json', { version, lockfileVersion: 3, packages: { '': { version } } });
  r.put('.claude-plugin/plugin.json', { name: 'sample', version });
  r.put('capabilities.json', {});
  r.put('vendor.json', { output: ['.claude-plugin', 'package.json'] });
  const good = save();
  assert.equal(check('a ' + good + '\nb ' + good + '\n'), '0');
  r.put('package.json', 'broken');
  assert.equal(r.run(hook).status, 0);
  for (const [value, message] of [
    ['', /Cannot read/],
    [Buffer.from([255]), /UTF-8/],
    ['{', /Invalid JSON/],
    [[], /JSON object/],
    [{ version: 42 }, /Invalid or missing/],
    [{ version: '9.1.1' }, /Version mismatch/],
  ] as const) {
    r.put('package.json', value);
    assert.match(push(), message);
  }
  r.put('package.json', { version });
  r.put('package-lock.json', { lockfileVersion: 2 });
  assert.match(push(), /root package/);
  r.put('package-lock.json', { packages: { '': {} } });
  r.put('.codex-plugin/plugin.json', { version, name: 'wrong' });
  assert.match(push(), /identity/);
  r.put('.codex-plugin/plugin.json', { version, name: 'sample' });
  for (const output of [[], ['.claude-plugin', '.claude-plugin'], ['.claude-plugin', 'missing']]) {
    r.put('vendor.json', { output });
    assert.match(push(), /vendor/);
  }
  r.put('vendor.json', { enabled: false });
  assert.equal(push(), '0');
  symlinkSync('package.json', join(r.root, 'plugin.site.json'));
  assert.match(push(), /linked/);
  rmSync(join(r.root, 'plugin.site.json'));
  for (const file of ['manifest', 'baseline', 'policy', 'migrations'])
    cpSync('.forge/' + file + '.json', join(r.root, '.forge', file + '.json'));
  r.put('.claude-plugin/plugin.json', { name: 'harness-spi-architect', version });
  r.put('.codex-plugin/plugin.json', { name: 'harness-spi-architect', version });
  assert.equal(push(), '0');
  const invalid: { [key: string]: object } = {
    manifest: {},
    baseline: { files: [] },
    policy: { excluded: [], owners: { x: 'forge' }, unknown: 'preserve' },
    migrations: { applied: ['BAD'] },
  };
  for (const [name, value] of Object.entries(invalid)) {
    const file = '.forge/' + name + '.json',
      original = r.read(file);
    r.put(file, { schemaVersion: 1, ...value });
    assert.match(push(), /adoption|forge/);
    r.put(file, original);
  }
});
test('precommit documentation and version checks run against a disposable repository', (t) => {
  const r = new FixtureRepo(t);
  const script = 'site/scripts/check-docs-precommit.mjs';
  const staged = (...files: string[]): string => {
    const p = r.run(script, ['--staged-files', files.join(',')]);
    return p.stderr || p.stdout;
  };
  assert.equal(r.run(script).status, 0);
  assert.match(staged(...Array.from({ length: 17 }, (_, i) => 'lib/' + i + '.mts')), /2 more/);
  assert.equal(r.run('site/scripts/install-hooks.mjs').status, 1);
  r.put('.githooks/pre-commit', '#!/bin/sh\nexit 0');
  assert.equal(r.run('site/scripts/install-hooks.mjs').status, 0);
  assert.equal(r.git('config', 'core.hooksPath'), '.githooks');
  assert.equal(r.run('site/scripts/check-rules.mjs').status, 1);
  r.put('.rules/sync.mjs', "if(!process.argv.includes('--check')) process.exit(1)");
  assert.equal(r.run('site/scripts/check-rules.mjs').status, 0);
  for (const dir of ['site', 'sites/alternate']) {
    r.put(dir + '/deploy.config.json', { configured: dir === 'site' });
    r.put(dir + '/scripts/validate-deploy-config.mjs', "console.log('validation',process.argv.join(' '))");
  }
  r.put('sites/readme', 'text');
  r.put('.claude-plugin/plugin.json', { version });
  r.put('site/plugin.site.json', { version: '3.0.0' });
  assert.match(staged('.claude-plugin/plugin.json', 'docs/log.md'), /Version mismatch/);
  r.put('site/plugin.site.json', { version });
  assert.match(staged('AGENTS.md', 'site/plugin.site.json', '.claude-plugin/plugin.json'), /--allow-template/);
  r.git('add', '-A');
  assert.equal(r.run(script).status, 0);
});
