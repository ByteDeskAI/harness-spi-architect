import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Test inputs only. The executable runtime always comes from this checkout.
const revision = 'd94f3737e3327e0ff953f84e1d7d6852b9695087';
const tests = `cli-boundaries codegen-polyglot codegen-swift-bridge codegen-swift-target http-cli-mcp lifecycle
marketplace-read mcp-actions mcp-cli-uri-enforcement mcp-server-codegen mcp-worker-compare-sync provider-ergonomics
artifact-validation codegen-shapes container contracts-lifecycle driver-failures events evolution kernel-edges
lifecycle-deep-diff lite-resolution multi-catalog-and-lockfile provider-io registry-builder-and-writable
registry-diagnostics registry-replies search-plans semver-option-c singleton-binding tck-diagnostics
typescript-client-extensibility worker-lifecycle symlink-entrypoint messaging typed-codegen-and-parallel-pipeline
codegen-phase1 perf-pool-cache-hybrid wakeup exchange-tck range-samples inbox-reader tck-lockfile-studio
wave1-contracts`
  .split(/\s+/)
  .map((name) => 'test/' + name + '.test.mts');
const support = [
  'catalog/build-catalog.mts',
  'catalog/src/base-objects.mts',
  'catalog/src/patterns.mts',
  'catalog/src/schemas.mts',
  'catalog/src/templates.mts',
  'examples',
  'scripts/generate-contracts.mts',
  'studio/schema-sample.ts',
  'test/fixtures',
  'test/observed-children.mts',
  'test/sandbox.mts',
];
export function runtimeSuite(profiles: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'ac-'));
  try {
    const cwd = join(dir, 'suite');
    const source = process.env.ARCHITECT_SPI_GIT
      ? resolve(process.env.ARCHITECT_SPI_GIT)
      : 'https://github.com/Helms-AI/harness-spi.git';
    const env = { PATH: process.env.PATH, HOME: join(dir, 'home'), TMPDIR: dir + '/', GIT_TERMINAL_PROMPT: '0' };
    mkdirSync(env.HOME);
    execFileSync('git', ['init', '-q', cwd], { env });
    execFileSync('git', ['fetch', '--quiet', '--depth=1', '--no-tags', source, revision], { cwd, env });
    execFileSync('git', ['checkout', revision, '--', ...support, ...tests], { cwd, env });
    rmSync(join(cwd, '.git'), { recursive: true });
    cpSync('runtime', cwd, { recursive: true });
    for (const name of ['typescript', '@typescript', '@types', 'undici-types', '.bin/tsc']) {
      cpSync('node_modules/' + name, join(cwd, 'node_modules', name), { recursive: true, verbatimSymlinks: true });
    }
    execFileSync(process.execPath, ['--test', '--test-concurrency=3', ...tests], {
      cwd,
      stdio: 'inherit',
      env: { ...env, NODE_V8_COVERAGE: profiles },
    });
    return cwd;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
