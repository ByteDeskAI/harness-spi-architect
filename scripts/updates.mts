// Release decisions are independent of GitHub event payloads and network access.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';

interface Published {
  readonly version: string;
  readonly prefix: string;
}
interface Document {
  [key: string]: unknown;
}
function object(value: unknown): value is Document {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function versionParts(version: unknown): number[] {
  assert(typeof version === 'string' && /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version));
  const parts = version.split('.').map(Number);
  assert(parts.every(Number.isSafeInteger));
  return parts;
}

export function publication(marker: string): Published {
  const match = /^v(\S+) ([a-f0-9]{7,40})\n?$/.exec(marker);
  assert(match?.[1] && match[2], 'Invalid marketplace marker');
  versionParts(match[1]);
  return { version: match[1], prefix: match[2] };
}

export function planPin(lock: unknown, next: Published, sha: string, pkg: unknown, plugin: unknown): boolean {
  assert(object(lock) && lock.source === 'harness-spi' && !('catalog' in lock));
  assert(/^[a-f0-9]{40}$/.test(sha) && sha.startsWith(next.prefix));
  for (const doc of [pkg, plugin]) {
    assert(object(doc) && doc.name === 'harness-spi' && doc.version === next.version);
  }
  const current = versionParts(lock.version);
  const delta = versionParts(next.version)
    .map((part, i) => part - current[i]!)
    .find((n) => n !== 0);
  if (delta !== undefined) return delta > 0;
  assert.equal(lock.commit, sha, 'Published version changed revision');
  return false;
}

export function canMerge(pr: unknown, head: string, base: string): boolean {
  if (
    !object(pr) ||
    pr.state !== 'OPEN' ||
    pr.isDraft !== false ||
    pr.mergeStateStatus !== 'CLEAN' ||
    pr.headRefOid !== head ||
    pr.baseRefOid !== base ||
    !Array.isArray(pr.reviewRequests) ||
    pr.reviewRequests.length ||
    (pr.reviewDecision !== '' && pr.reviewDecision !== 'APPROVED') ||
    !Array.isArray(pr.statusCheckRollup)
  )
    return false;
  if (
    !Array.isArray(pr.latestReviews) ||
    pr.latestReviews.some((review) => !object(review) || review.state === 'CHANGES_REQUESTED')
  )
    return false;
  const expected = new Map([
    ['plugin', 'ci'],
    ['build', 'deploy-site'],
    ['check', 'Plugin Forge check'],
  ]);
  for (const check of pr.statusCheckRollup) {
    if (!object(check) || typeof check.name !== 'string' || check.status !== 'COMPLETED') return false;
    if (check.name === 'promote' && check.workflowName === 'ci' && check.conclusion === 'SKIPPED') continue;
    if (check.name === 'deploy' && check.conclusion === 'SKIPPED') continue;
    if (check.conclusion !== 'SUCCESS') return false;
    if (expected.get(check.name) === check.workflowName) expected.delete(check.name);
  }
  return !expected.size;
}

function document(path: string): Document {
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  assert(object(value));
  return value;
}

export function stamp(root: string, date: string, summary: string): string {
  const old = document(join(root, 'package.json')).version;
  const parts = versionParts(old);
  parts[2] = parts[2]! + 1;
  const version = parts.join('.');
  versionParts(version);
  const pending = new Map<string, string>();
  function bump(doc: unknown): void {
    assert(object(doc) && doc.version === old, 'Release versions disagree');
    doc.version = version;
  }
  for (const file of [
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
  ]) {
    const path = join(root, file);
    const data = document(path);
    bump(file === 'operations.spec.json' ? data.service : data);
    if (file.endsWith('package-lock.json')) {
      assert(object(data.packages));
      bump(data.packages['']);
    }
    if (file === 'site/plugin.site.json') {
      assert(Array.isArray(data.releases));
      data.releases.unshift({ version, date, summary });
    }
    if (file === 'operations.spec.json') {
      const updated = readFileSync(path, 'utf8').replace(/"version": "[^"]+"/, '"version": "' + version + '"');
      assert.deepEqual(JSON.parse(updated), data);
      pending.set(path, updated);
    } else {
      pending.set(path, JSON.stringify(data, null, 2) + '\n');
    }
  }
  const launcher = join(root, '.mcp.json');
  const text = readFileSync(launcher, 'utf8');
  assert.equal(text.split(JSON.stringify(old)).length, 2);
  pending.set(launcher, text.replace(JSON.stringify(old), JSON.stringify(version)));
  for (const file of ['CHANGELOG.md', 'docs/log.md']) {
    const path = join(root, file);
    const title = file === 'CHANGELOG.md' ? version + ' (' + date + ')' : date;
    const entry =
      file === 'CHANGELOG.md'
        ? summary
        : '[Architect ' + version + '](getting-started/maintenance.md) — ' + summary;
    const history = readFileSync(path, 'utf8');
    const heading = '\n\n## ' + title + '\n\n';
    const anchor = history.includes(heading) ? heading : '\n\n';
    pending.set(path, history.replace(anchor, () => heading + '- ' + entry + '\n\n'));
  }
  for (const [path, contents] of pending) writeFileSync(path, contents);
  return version;
}
