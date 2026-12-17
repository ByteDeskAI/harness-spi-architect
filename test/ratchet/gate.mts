import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import type { CoverageMap } from 'istanbul-lib-coverage';
import { evaluate, measure, metrics, policy, promote, type Metrics, type Policy } from './policy.mts';
import { changedCounts, hunks } from './diff.mts';
import { production } from './report.mts';

const file = '.coverage-thresholds.json';
function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}
export function baseRevision(): string {
  const ref = process.env.COVERAGE_BASE || 'origin/main';
  assert(!ref.startsWith('-'));
  return git('merge-base', 'HEAD', ref).trim();
}
interface Comparison {
  readonly current: Metrics;
  readonly diff: Metrics;
  readonly productionFiles: string[];
}
export function compare(map: CoverageMap, base: string): Comparison {
  const changed = git('diff', '--no-renames', '--name-only', '-z', base, '--').split('\0');
  const fresh = new Set(git('ls-files', '--others', '--exclude-standard', '-z').split('\0'));
  const productionFiles = [...new Set([...changed, ...fresh])].filter(production);
  const counts: Metrics[] = [];
  const inventory = new Map(map.files().map((path) => [relative(process.cwd(), path), path]));
  for (const name of productionFiles) {
    if (!existsSync(name)) continue; // deletion still triggers the whole-repo gate
    const path = inventory.get(name);
    assert(path, 'No coverage for ' + name);
    const fc = map.fileCoverageFor(path);
    const lines = fresh.has(name)
      ? new Set(
          readFileSync(name, 'utf8')
            .split('\n')
            .map((_, i) => i + 1)
        )
      : hunks(git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=0', base, '--', name));
    counts.push(changedCounts(fc, lines));
  }
  const summary = map.getCoverageSummary();
  return {
    productionFiles,
    current: measure((k) => ({ covered: summary[k].covered, total: summary[k].total })),
    diff: measure((k) => ({
      covered: counts.reduce((n, c) => n + c[k].covered, 0),
      total: counts.reduce((n, c) => n + c[k].total, 0),
    })),
  };
}
export function gate(map: CoverageMap, base: string): void {
  const { current, diff, productionFiles } = compare(map, base);
  const tracked = git('ls-tree', '--name-only', base, '--', file).trim() === file;
  const supplied = existsSync(file) ? policy(JSON.parse(readFileSync(file, 'utf8'))) : undefined;
  if (tracked) {
    const original = policy(JSON.parse(git('show', base + ':' + file)));
    assert.deepEqual(supplied, original, 'The ratchet is managed by main CI. Restore the base thresholds.');
  }
  // A brand-new repository can bootstrap in CI only. Deleting an existing baseline fails above.
  if (!supplied) assert(process.env.GITHUB_ACTIONS === 'true', 'Missing ' + file);
  const limits: Policy =
    supplied ??
    policy({ diffPercent: 90, ceilingPercent: 95, maxLiftPercent: 0.5, liftUnits: 10, baseline: current });
  const failures = evaluate(limits, current, diff, !!supplied && !!productionFiles.length);
  writeFileSync(
    'coverage/ratchet.json',
    JSON.stringify({ base, limits, current, diff, productionFiles, failures }, null, 2) + '\n'
  );
  for (const k of metrics) {
    const before = limits.baseline[k],
      now = current[k],
      delta = diff[k];
    console.log(
      k,
      before.covered + '/' + before.total,
      '->',
      now.covered + '/' + now.total,
      'diff',
      delta.total ? delta.covered + '/' + delta.total : 'N/A (no changed units)'
    );
  }
  assert(!failures.length, 'Coverage failed: ' + failures.join(', '));
  const next = promote(limits, current);
  if (process.env.GITHUB_OUTPUT && (!supplied || JSON.stringify(next) !== JSON.stringify(limits))) {
    const text = JSON.stringify(next, null, 2) + '\n';
    appendFileSync(process.env.GITHUB_OUTPUT, 'baseline=' + Buffer.from(text).toString('base64') + '\n');
  }
}
