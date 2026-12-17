import { execFileSync } from 'node:child_process';
import { globSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { aggregate } from './report.mts';
import { runtimeSuite } from './runtime.mts';
import { baseRevision, gate } from './gate.mts';

const base = baseRevision();
mkdirSync('coverage', { recursive: true });
const profiles = mkdtempSync(resolve('coverage', 'profiles-'));
const pins = mkdtempSync(resolve('coverage', 'pin-fixtures-'));
let suite: string | undefined;
try {
  const env = { ...process.env, NODE_V8_COVERAGE: profiles, ARCHITECT_TEST_PINS: pins };
  for (const args of [
    [
      '--import=./test/ratchet/profile.mts',
      '--test',
      '--test-concurrency=3',
      ...globSync('test/*.test.{mjs,mts}').sort(),
    ],
    ['studio/build.mts'],
    ['scripts/pin-runtime.mts', '--check'],
    ['scripts/check-lifecycle.mts'],
    ['site/scripts/validate-deploy-config.mjs', '--site-dir', 'site'],
  ])
    execFileSync(process.execPath, args, { env, stdio: 'inherit' });
  execFileSync('npm', ['--prefix', 'site', 'test'], { stdio: 'inherit' });
  suite = runtimeSuite(profiles);
  const map = await aggregate(profiles, suite, pins);
  writeFileSync('coverage/coverage-final.json', JSON.stringify(map));
  // Compare missed counters across the two platforms before promotion.
  for (const file of map.files()) {
    const { s, b } = map.fileCoverageFor(file);
    const missed = [
      ...Object.keys(s).filter(key => !s[key]).map(key => 's' + key),
      ...Object.entries(b).flatMap(([key, values]) => values.flatMap((v,i) => v > 0 ? [] : ['b' + key + '.' + i])),
    ];
    if (missed.length) console.log('Uncovered', file.slice(process.cwd().length + 1), missed.join(','));
  }
  gate(map, base);
} finally {
  rmSync(pins, { recursive: true, force: true });
  rmSync(profiles, { recursive: true, force: true });
  if (suite) rmSync(dirname(suite), { recursive: true, force: true });
}
