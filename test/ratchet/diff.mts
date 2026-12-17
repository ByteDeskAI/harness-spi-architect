import assert from 'node:assert/strict';
import type { FileCoverage } from 'istanbul-lib-coverage';
import { measure, type Metrics } from './policy.mts';

export function hunks(patch: string): Set<number> {
  const lines = new Set<number>();
  for (const match of patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    for (let i = 0; i < Number(match[2] ?? 1); i++) lines.add(Number(match[1]) + i);
  }
  return lines;
}
export function changedCounts(fc: FileCoverage, lines: ReadonlySet<number>): Metrics {
  const hits: { [K in keyof Metrics]: number[] } = { lines: [], statements: [], functions: [], branches: [] };
  function include(metric: keyof Metrics, line: number, count: number | undefined): void {
    assert(
      typeof count === 'number' && Number.isFinite(count) && count >= 0,
      'Missing ' + metric + ' counter for ' + fc.path
    );
    if (lines.has(line)) hits[metric].push(count);
  }
  for (const [line, count] of Object.entries(fc.getLineCoverage())) include('lines', Number(line), count);
  for (const [id, loc] of Object.entries(fc.statementMap)) include('statements', loc.start.line, fc.s[id]);
  for (const [id, fn] of Object.entries(fc.fnMap)) include('functions', fn.decl.start.line, fc.f[id]);
  for (const [id, branch] of Object.entries(fc.branchMap)) {
    branch.locations.forEach((loc, i) => include('branches', loc.start.line, fc.b[id]?.[i]));
  }
  return measure((key) => ({ covered: hits[key].filter((n) => n > 0).length, total: hits[key].length }));
}
