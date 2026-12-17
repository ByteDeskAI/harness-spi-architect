import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publication, planPin, stamp, canMerge } from '../scripts/updates.mts';

const sha = 'abcdef1'.repeat(5) + '12345';
const current = { source: 'harness-spi', version: '0.9.9', commit: 'b'.repeat(40) };
const published = publication('v0.10.0 abcdef1\n');
const metadata = { name: 'harness-spi', version: '0.10.0' };
test('only advance to the signed, published runtime and matching manifests', () => {
  assert.equal(planPin(current, published, sha, metadata, metadata), true);
  assert.equal(planPin({ ...current, version: '1.0.0' }, published, sha, metadata, metadata), false);
  assert.equal(planPin({ ...current, version: '0.10.0', commit: sha }, published, sha, metadata, metadata), false);
  assert.throws(() => planPin({ ...current, version: '0.10.0' }, published, sha, metadata, metadata));
  for (const marker of ['v1.0.0 abc', 'v01.0.0 abcdef1', 'v1.0.0 abcdef1\nextra', 'v1.0.0 $(id)'])
    assert.throws(() => publication(marker));
  for (const bad of [
    null,
    {},
    { ...current, source: 'other' },
    { ...current, version: '1.2.x' },
    { ...current, catalog: {} },
  ]) {
    assert.throws(() => planPin(bad, published, sha, metadata, metadata));
  }
  for (const bad of ['abcdef1', 'b'.repeat(40)])
    assert.throws(() => planPin(current, published, bad, metadata, metadata));
  assert.throws(() => planPin(current, published, sha, { ...metadata, name: 'other' }, metadata));
  assert.throws(() => planPin(current, published, sha, metadata, { ...metadata, version: '0.9.9' }));
});
test('patch all release surfaces once, retaining historical versions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'architect-updates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of [
    '.mcp.json',
    '.forge/manifest.json',
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
    '.antigravity-plugin/plugin.json',
    'operations.spec.json',
    'plugin.json',
    'capabilities.json',
    'package.json',
    'package-lock.json',
    'site/package.json',
    'site/package-lock.json',
    'site/plugin.site.json',
    'CHANGELOG.md',
    'docs/log.md',
    'docs/getting-started/maintenance.md',
  ])
    cpSync(file, join(dir, file));
  const spec = readFileSync(join(dir, 'operations.spec.json'), 'utf8');
  const date = '2099-01-01';
  const version = stamp(dir, date, 'Update shared packages.');
  assert.ok(
    readFileSync(join(dir, 'operations.spec.json'), 'utf8') ===
      spec.replace(/"version": "[^"]+"/, '"version": "' + version + '"')
  );
  for (const file of [
    '.mcp.json',
    'operations.spec.json',
    'site/plugin.site.json',
    'package-lock.json',
    'site/package-lock.json',
    'docs/log.md',
    'CHANGELOG.md',
  ])
    assert.ok(readFileSync(join(dir, file), 'utf8').includes(version));
  assert.ok(readFileSync(join(dir, 'site/plugin.site.json'), 'utf8').includes('"0.6.0"'));
  const next = stamp(dir, date, 'Advance the embedded runtime.');
  const log = readFileSync(join(dir, 'docs/log.md'), 'utf8');
  assert.equal(log.split('## ' + date + '\n').length, 2);
  assert.ok(log.indexOf('[Architect ' + next + ']') < log.indexOf('[Architect ' + version + ']'));
  const history = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8');
  for (const release of [version, next]) assert.ok(history.includes('## ' + release + ' (' + date + ')'));
});
const checks = [
  ['plugin', 'ci'],
  ['check', 'Plugin Forge check'],
  ['build', 'deploy-site'],
].map(([name, workflowName]) => ({ name, workflowName, status: 'COMPLETED', conclusion: 'SUCCESS' }));
const ready = {
  state: 'OPEN',
  isDraft: false,
  mergeStateStatus: 'CLEAN',
  reviewDecision: '',
  reviewRequests: [],
  latestReviews: [],
  headRefOid: sha,
  baseRefOid: current.commit,
  statusCheckRollup: checks,
};
test('only merge a reviewed, current, green revision with every expected check', () => {
  assert.ok(canMerge(ready, sha, current.commit));
  assert.ok(
    canMerge(
      {
        ...ready,
        reviewDecision: 'APPROVED',
        statusCheckRollup: [...checks, { name: 'deploy', conclusion: 'SKIPPED', status: 'COMPLETED' }],
      },
      sha,
      current.commit
    )
  );
  for (const delta of [
    { latestReviews: [{ state: 'CHANGES_REQUESTED' }] },
    { statusCheckRollup: checks.map((item) => ({ ...item, workflowName: 'other' })) },
    { isDraft: true },
    { state: 'CLOSED' },
    { reviewDecision: 'CHANGES_REQUESTED' },
    { reviewRequests: [{}] },
    { mergeStateStatus: 'UNKNOWN' },
    { headRefOid: '' },
    { baseRefOid: '' },
    { statusCheckRollup: [] },
    { statusCheckRollup: [...checks, { name: 'other', conclusion: 'FAILURE' }] },
  ])
    assert.equal(canMerge({ ...ready, ...delta }, sha, current.commit), false);
  assert.equal(canMerge(null, sha, current.commit), false);
});
test('reconciliation uses the published marker and a checked PR without a direct push', () => {
  const workflow = readFileSync('.github/workflows/sync-ryanhelms-deps.yml', 'utf8');
  for (const token of [
    'harness-spi-published',
    'ryanhelms-package-published',
    'workflow_dispatch',
    'cron:',
    'plugins/harness-spi/.vendored-from',
    'pin-runtime.mts',
    '--package-lock-only',
    '--ignore-scripts',
    'npm run build:studio',
    'npm run validate:deploy',
    'studio/index.html',
    '--match-head-commit',
    '--force-with-lease',
  ])
    assert.ok(workflow.includes(token), token);
  assert.doesNotMatch(workflow, /HEAD:main|--admin|continue-on-error/);
});
