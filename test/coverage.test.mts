import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate, policy, promote, type Counts, type Metrics, type Policy } from './ratchet/policy.mts';

function all(covered: number, total: number): Metrics {
  const pair: Counts = { covered, total };
  return { lines: pair, statements: pair, branches: pair, functions: pair };
}
const limits: Policy = {
  diffPercent: 90,
  ceilingPercent: 95,
  maxLiftPercent: 0.5,
  liftUnits: 10,
  baseline: all(900, 1000),
};
const diff = all(9, 10);
test('all four exact diff and adaptive gates apply independently', () => {
  assert.deepEqual(evaluate(limits, all(905, 1000), diff, true), []);
  for (const metric of ['lines', 'statements', 'branches', 'functions'] as const) {
    const almost = { covered: 90499, total: 100000 };
    assert.deepEqual(
      evaluate(limits, { ...all(905, 1000), [metric]: { covered: 904, total: 1000 } }, diff, true),
      [metric + ' baseline']
    );
    assert.deepEqual(
      evaluate(limits, all(905, 1000), { ...diff, [metric]: { covered: 89999, total: 100000 } }, true),
      [metric + ' diff']
    );
    assert.deepEqual(evaluate(limits, { ...all(905, 1000), [metric]: almost }, diff, true), []);
  }
  assert.equal(evaluate(limits, all(9009, 10000), diff, true).length, 4);
  assert.deepEqual(evaluate(limits, all(9010, 10000), diff, true), []);
});
test('ceiling, missing denominators, non-production changes and monotone promotion', () => {
  const mature = { ...limits, baseline: all(95, 100) };
  assert.deepEqual(evaluate(mature, all(95, 100), all(0, 0), true), []);
  assert.equal(evaluate(mature, all(94999, 100000), diff, true).length, 4);
  assert.equal(evaluate(limits, all(0, 0), diff, false).length, 4);
  assert.deepEqual(evaluate(limits, limits.baseline, all(0, 0), false), []);
  assert.equal(evaluate(limits, all(899, 1000), diff, false).length, 4);
  const next = promote(limits, { ...all(8, 10), lines: { covered: 91, total: 100 } });
  assert.deepEqual(next.baseline, { ...limits.baseline, lines: { covered: 91, total: 100 } });
  assert.deepEqual(promote(next, all(90, 100)), next);
});
test('reject incomplete, invalid and non-integral counters', () => {
  assert.deepEqual(policy(limits), limits);
  for (const baseline of [null, {}, all(3, 2), all(0, 0), all(1.5, 3), all(-1, 100)])
    assert.throws(() => policy({ ...limits, baseline }));
  assert.throws(() => policy({ ...limits, diffPercent: 0 }));
  assert.throws(() => policy({ ...limits, liftUnits: 0 }));
});

import { changedCounts, hunks } from './ratchet/diff.mts';
import istanbul from 'istanbul-lib-coverage';
test('diff uses new-side ranges, separate branch arms, and actual executable starts', () => {
  const lines = hunks('@@ -1,2 +1,0 @@\n@@ -5 +3 @@ comment\n@@ -11 +10,2 @@');
  assert.deepEqual([...lines], [3, 10, 11]);
  const range = (line: number) => ({ start: { line, column: 0 }, end: { line, column: 1 } });
  const fc = istanbul.createFileCoverage({
    path: 'a.mts',
    statementMap: { 0: range(3), 1: range(3), 2: range(5) },
    s: { 0: 0, 1: 1, 2: 1 },
    fnMap: { 0: { name: 'fn', decl: range(10), loc: range(10), line: 10 } },
    f: { 0: 0 },
    branchMap: { 0: { type: 'if', line: 10, loc: range(10), locations: [range(10), range(11)] } },
    b: { 0: [1, 0] },
  });
  assert.deepEqual(changedCounts(fc, lines), {
    lines: { covered: 1, total: 1 },
    statements: { covered: 1, total: 2 },
    functions: { covered: 0, total: 1 },
    branches: { covered: 1, total: 2 },
  });
  delete fc.s['0'];
  assert.throws(() => changedCounts(fc, lines));
});

import { readFileSync } from 'node:fs';
import { canMerge } from '../scripts/updates.mts';
test('a skipped main-only promotion does not block an otherwise verified dependency PR', () => {
  const passed = [
    ['plugin', 'ci'],
    ['build', 'deploy-site'],
    ['check', 'Plugin Forge check'],
  ].map(([name, workflowName]) => ({ name, workflowName, status: 'COMPLETED', conclusion: 'SUCCESS' }));
  const allowed = (workflowName: string, conclusion: string): boolean =>
    canMerge(
      {
        state: 'OPEN',
        isDraft: false,
        mergeStateStatus: 'CLEAN',
        headRefOid: 'a',
        baseRefOid: 'b',
        reviewRequests: [],
        latestReviews: [],
        reviewDecision: '',
        statusCheckRollup: [...passed, { name: 'promote', workflowName, status: 'COMPLETED', conclusion }],
      },
      'a',
      'b'
    );
  assert.ok(allowed('ci', 'SKIPPED'));
  assert.ok(!allowed('ci', 'FAILURE'));
  assert.ok(!allowed('extra', 'SKIPPED'));
});
test('local verification and the read-only CI test job run the same coverage gate', () => {
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  const pkg: unknown = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.ok(
    pkg &&
      typeof pkg === 'object' &&
      'scripts' in pkg &&
      pkg.scripts &&
      typeof pkg.scripts === 'object' &&
      'verify' in pkg.scripts &&
      String(pkg.scripts.verify).includes('npm run coverage')
  );
  assert.match(workflow, /npm run coverage/);
  assert.match(
    workflow,
    /promote:[\s\S]*github.event_name == 'push'[\s\S]*refs\/heads\/main[\s\S]*contents: write/
  );
  assert.doesNotMatch(workflow.split('\n  promote:')[0]!, /contents: write/);
  assert.doesNotMatch(workflow, /git push .*--force/);
});

import { configureDeploy } from '../site/scripts/configure-deploy.mjs';
import { resolveVersionMeta } from '../site/scripts/resolve-version.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
test('a deployment preview keeps Architect package directories and the PR-only policy', () => {
  const preview = configureDeploy({ repoRoot: process.cwd(), siteDir: resolve('site'), dryRun: true });
  assert.ok(preview.ok && preview.dryRun);
  assert.deepEqual(preview.config.orgDeps.dirs, ['.', 'site']);
  assert.equal(preview.config.orgDeps.commitMode, 'pr');
  assert.equal(preview.config.pluginName, 'harness-spi-architect');
  assert.equal(resolveVersionMeta(resolve('site'), {}).source, 'plugin.json');
});
test('site metadata resolves fallback sources and explicit release overrides', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'version-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const version = () => resolveVersionMeta(root, {});
  assert.equal(version().version, '0.0.0');
  writeFileSync(join(root, 'package.json'), '{"version":"1.0.0"}');
  writeFileSync(join(root, 'plugin.site.json'), '{');
  assert.equal(version().source, 'package.json');
  writeFileSync(join(root, 'plugin.site.json'), '{"name":"sample","version":"2.0.0"}');
  assert.equal(version().version, '2.0.0');
  assert.equal(resolveVersionMeta(root, { VITE_PLUGIN_VERSION: 'v3.0.0' }).tag, 'v3.0.0');
});

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
test('a fresh CI checkout bootstraps exact counts and cannot replace a trusted baseline', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  mkdirSync(join(dir, 'lib'));
  writeFileSync(join(dir, 'lib', 'old.mts'), 'export const old = () => true;\n');
  git('add', 'lib');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  mkdirSync(join(dir, 'coverage'));
  writeFileSync(join(dir, 'lib', 'new.mts'), 'export const run = () => true;\n');
  const output = join(dir, 'output');
  const entry = new URL('./ratchet/gate.mts', import.meta.url).href;
  const lib = import.meta.resolve('istanbul-lib-coverage');
  const code = `
    import {gate} from '${entry}';
    import istanbul from '${lib}';
    import {resolve} from 'node:path';
    const path=resolve('lib/new.mts');
    const loc={start:{line:1,column:0},end:{line:1,column:30}};
    const map=istanbul.createCoverageMap({[path]:{path,statementMap:{0:loc},fnMap:{0:{name:'run',decl:loc,loc}},branchMap:{0:{loc,locations:[loc]}},s:{0:1},f:{0:1},b:{0:[1]}}});
    map.addFileCoverage({path:resolve('lib/old.mts'),statementMap:{0:loc},fnMap:{0:{name:'old',decl:loc,loc}},branchMap:{0:{loc,locations:[loc]}},s:{0:0},f:{0:0},b:{0:[0]}});
    gate(map,'HEAD');
  `;
  const run = () =>
    spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: output },
    });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const text = Buffer.from(readFileSync(output, 'utf8').slice('baseline='.length), 'base64').toString();
  assert.deepEqual(policy(JSON.parse(text)).baseline, all(1, 2));
  const file = join(dir, '.coverage-thresholds.json');
  writeFileSync(file, text);
  git('add', '.coverage-thresholds.json', 'lib');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'ratchet');
  writeFileSync(output, '');
  assert.equal(run().status, 0);
  assert.equal(readFileSync(output, 'utf8'), '');
  writeFileSync(file, JSON.stringify(limits));
  assert.match(run().stderr, /managed by main/);
  rmSync(file);
  assert.match(run().stderr, /managed by main/);
});

import { evaluateStagedDocsParity } from '../site/scripts/check-docs-precommit.mjs';
test('a baseline-only promotion needs no release edits and cannot mask a public change', () => {
  const file = '.coverage-thresholds.json';
  const promotion = evaluateStagedDocsParity([file]);
  assert.deepEqual(promotion.publicCodeFiles, []);
  assert.equal(promotion.needsDocsValidation, false);
  assert.equal(promotion.bypassed, false);
  const change = evaluateStagedDocsParity([file, 'lib/analysis.mts', 'test/coverage.test.mts']);
  assert.deepEqual(change.publicCodeFiles, ['lib/analysis.mts']);
  assert.ok(change.missingDocsParity);
  assert.deepEqual(change.docsFiles, []);
});

import { verifiedCopy } from './ratchet/report.mts';
import { FixtureRepo } from './fixture-repo.mts';

test('isolated pin scripts must match the tracked bytes before profile aggregation', t => {
  const repo = new FixtureRepo(t);
  const script = 'scripts/pin-runtime.mts';
  const copy = join(repo.root, script);
  repo.put(script, '// changed');
  assert.throws(() => verifiedCopy(repo.root, script), /bytes differ/);
  repo.put(script, readFileSync(script));
  assert.equal(verifiedCopy(repo.root, script), realpathSync(copy));
  unlinkSync(copy);
  symlinkSync(resolve(script), copy);
  assert.throws(() => verifiedCopy(repo.root, script), /Linked/);
});

import { mergeProfiles } from './ratchet/report.mts';
import type { Profiler } from 'node:inspector';

test('a longer path to identical TypeScript cannot split module execution counts', () => {
  const code = 'if (main) { run(); }';
  function execution(url: string, main: boolean): Profiler.ScriptCoverage {
    const endOffset = code.length + '\n\n//# sourceURL='.length + url.length;
    return {
      scriptId: '1',
      url,
      functions: [{
        functionName: '',
        isBlockCoverage: true,
        ranges: [
          { startOffset: 0, endOffset, count: 1 },
          ...(main ? [] : [{ startOffset: code.indexOf('{'), endOffset: code.length, count: 0 }]),
        ],
      }],
    };
  }
  const merged = mergeProfiles(code, [
    execution('file:///short/main.mts', false),
    execution('file:///longer/path/main.mts', true),
  ]);
  assert.equal(merged?.functions.length, 1);
  assert.deepEqual(merged.functions[0]?.ranges, [
    { startOffset: 0, endOffset: code.length, count: 2 },
    { startOffset: code.indexOf('{'), endOffset: code.length, count: 1 },
  ]);
});
