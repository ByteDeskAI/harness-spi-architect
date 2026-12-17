import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { FixtureRepo } from './fixture-repo.mts';
import { checkGithubSecrets, cloudflareSecrets } from '../site/scripts/github-secrets.mts';
import { setupGithubDeploy } from '../site/scripts/setup-github-deploy.mjs';
import { spawnSync } from 'node:child_process';
import {
  configureDeploy,
  renderDependabotConfig,
  renderLocalDeployWorkflow,
  renderLocalSyncDepsWorkflow,
} from '../site/scripts/configure-deploy.mjs';
import {
  validateDeployConfig,
  validateDeployConfigAsync,
  parseDependabotSecretRefs,
  extractRepoSlug,
  resolveVendorSecret,
} from '../site/scripts/validate-deploy-config.mjs';
const repo = 'https://github.com/sample/tools';
const registry = '@helms-ai:registry=https://npm.pkg.github.com';
const deps = { '@helms-ai/docs': '1', '@helms-ai/ui': '1', '@helms-ai/tokens': '1' };
test('scaffold nested and root sites, preserve existing configuration and respect write guards', (t) => {
  const r = new FixtureRepo(t);
  const root = r.root;
  r.put('package.json', { dependencies: deps });
  r.put('.npmrc', registry);
  for (const path of [
    'knowledge/index.md',
    'commands/test.md',
    'agents/test.md',
    'references/item.md',
    'skills/test/SKILL.md',
  ])
    r.put(path, '# Test');
  r.put('index.html', '<title>old</title>');
  const opts = { siteDir: root, repoRoot: root, pluginName: 'examples', repository: repo };
  const result = configureDeploy(opts);
  assert.ok(result.filesUpdated.length >= 7);
  assert.match(r.read('index.html'), /Examples/i);
  assert.match(r.read('deploy.config.json'), /commandsPath/);
  assert.ok(!r.read('wrangler.jsonc').includes('custom_domain'));
  assert.equal(configureDeploy({ ...opts, canWrite: () => false }).filesUpdated.length, 0);
  r.put('.claude-plugin/plugin.json', {
    name: 'nested',
    version: '1.2.0',
    repository: { url: repo },
    license: 'MIT',
  });
  r.put('site/plugin.site.json', {
    displayName: 'Nested',
    harnesses: [{ command: 'tool', note: 'help' }, { command: 'other' }],
  });
  r.put('site/package.json', { dependencies: deps });
  r.put('site/.npmrc', registry);
  r.put('site/index.html', '<title>old</title>');
  r.put('.gitignore', 'dist/\nnode_modules/');
  const siteDir = join(root, 'site');
  const nested = configureDeploy({ siteDir, customDomain: 'nested.example.org', commitMode: 'pr' });
  assert.equal(nested.config.pluginName, 'nested');
  assert.match(r.read('site/wrangler.jsonc'), /nested.example.org/);
  assert.match(r.read('.github/dependabot.yml'), /helms-ai-packages/);
  assert.deepEqual(configureDeploy({ siteDir }).config.orgDeps, nested.config.orgDeps);
  assert.match(renderDependabotConfig(), /npm/);
  assert.match(renderLocalDeployWorkflow(), /deploy/);
  assert.match(renderLocalSyncDepsWorkflow({ dirs: ['templates/site'] }), /verify-site-template/);
  assert.throws(() => configureDeploy({ ...opts, pluginName: 'plugin-site-template' }));
  const cli = r.run('site/scripts/configure-deploy.mjs', [
    '--site-dir',
    siteDir,
    '--repo-root',
    root,
    '--plugin-path',
    '.',
    '--name',
    'tools',
    '--display-name',
    'Demo',
    '--repo',
    repo,
    '--worker',
    'app',
    '--domain',
    'tools.example.org',
    '--dirs',
    'site,.',
    '--commit-mode',
    'pr',
    '--dry-run',
  ]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /tools.example.org/);
});
test('deployment checks catch conflicting metadata, unsafe placeholders and missing integration files', (t) => {
  const r = new FixtureRepo(t),
    siteDir = r.root;
  const inspect = () => validateDeployConfig({ siteDir });
  assert.equal(inspect().ok, false);
  r.put('deploy.config.json', { configured: false });
  assert.ok(inspect().needsConfiguration);
  const config = {
    configured: true,
    repository: repo,
    pluginName: 'tools',
    sitePath: '.',
    cloudflare: { workerName: 'tools', customDomain: 'tools.example.org' },
    orgDeps: { scope: 'bad' },
  };
  r.put('deploy.config.json', config);
  r.put('wrangler.jsonc', {
    name: '__WORKER__',
    routes: [{ pattern: '__DOMAIN__' }],
    assets: { directory: 'bad' },
  });
  r.put('plugin.site.json', {
    name: '__NAME__',
    version: '0.2.0',
    repository: 'wrong',
    marketplace: 'bad',
    customDomain: 'other',
  });
  r.put('package.json', { version: '0.1.0' });
  r.put('.claude-plugin/plugin.json', { name: 'different', version: '0.3.0' });
  r.put('.npmrc', 'registry=https://registry.npmjs.org');
  r.put(
    '.github/workflows/deploy-site.yml',
    'uses: owner/marketplace/.github/workflows/deploy-site.yml@main\n__NAME__'
  );
  r.put(
    '.github/workflows/sync-ryanhelms-deps.yml',
    'uses: owner/marketplace/.github/workflows/sync-ryanhelms-deps.yml@main'
  );
  r.put('.rules/config.json', { initialized: true, hub: 'wrong' });
  r.put('.rules/sync.mjs', 'process.exit(1)');
  const errors = inspect().errors.join('\n');
  for (const text of [
    'assets.directory',
    'customDomain',
    '@helms-ai/ui',
    '@helms-ai/docs',
    '.npmrc',
    'orgDeps.scope',
    'package.json version',
    'workflow',
  ])
    assert.ok(errors.includes(text), errors);
  assert.equal(validateDeployConfig({ siteDir, allowTemplate: true, skipRulebook: true }).ok, false);
  assert.equal(extractRepoSlug('git@github.com:sample/tools.git'), 'sample/tools');
  assert.equal(extractRepoSlug('bad'), '');
  const setup = 'site/scripts/setup-github-deploy.mjs';
  assert.equal(r.run(setup, ['--unknown']).status, 2);
  assert.equal(r.run(setup, ['--site-dir', siteDir, '--dry-run']).status, 1);
  r.git('remote', 'add', 'origin', 'https://github.com/another/demo');
  assert.match(validateDeployConfig({ siteDir, checkSecrets: true }).errors.join(' '), /origin/);
});
test('deployment checks distinguish inherited, shadowed and missing credentials using offline metadata', (t) => {
  const r = new FixtureRepo(t);
  r.put('deploy.config.json', {
    repository: repo,
    configured: true,
    pluginName: 'tools',
    requiredDependabotSecrets: ['PACKAGE_READ'],
  });
  r.put('.github/workflows/vendor.yml', 'app-private-key: ${{ secrets.HELMS_MARKETPLACE_APP_PRIVATE_KEY }}');
  assert.equal(resolveVendorSecret(r.root), 'HELMS_MARKETPLACE_APP_PRIVATE_KEY');
  r.put(
    'gh',
    `#!/bin/sh
case "$2" in
graphql) echo Organization;;
*organization-secrets*) echo CLOUDFLARE_API_TOKEN;;
*dependabot*) exit 0;;
*) echo CLOUDFLARE_API_TOKEN;;
esac`
  );
  const cli = () =>
    r.run('site/scripts/setup-github-deploy.mjs', ['--site-dir', r.root], '', {
      PATH: r.root + ':' + process.env.PATH,
    });
  const result = cli();
  assert.match(result.stdout, /shadow shared/);
  assert.match(result.stdout, /PACKAGE_READ/);
  r.put('gh', '#!/bin/sh\nexit 1');
  assert.match(cli().stdout, /Unable to verify/);
  const req = {
    repoRoot: r.root,
    repoSlug: 'sample/tools',
    actions: cloudflareSecrets,
    dependabot: [],
    vendor: null,
  };
  const check = checkGithubSecrets(req, (_, filter) =>
    filter === '.owner.type' ? 'User' : cloudflareSecrets.join('\n')
  );
  assert.deepEqual(check.missingActions, []);
  assert.throws(() => checkGithubSecrets({ ...req, repoSlug: '../bad' }, () => ''));
  assert.throws(() => checkGithubSecrets(req, () => '?'));
  assert.throws(() => checkGithubSecrets(req, (_, f) => (f === '.owner.type' ? 'User' : 'invalid words')));
});
test('package reconciliation preserves ranges and leaves every directory intact on registry failure', (t) => {
  const r = new FixtureRepo(t);
  r.put(
    'npm',
    `#!/bin/sh
case "$2" in
*/broken) exit 1;;
*/bad) echo invalid;;
*) echo 1.2.3;;
esac`
  );
  const run = (...args: string[]) =>
    r.run('site/scripts/sync-ryanhelms-deps.mjs', args, '', { PATH: r.root + ':' + process.env.PATH });
  for (const args of [
    ['--dirs'],
    ['--scope', '--dry-run'],
    ['--unknown', 'x'],
    ['--dirs', ','],
    ['--dirs', 'none'],
    [],
  ])
    assert.equal(run(...args).status, 1);
  const pkg = {
    dependencies: {
      '@helms-ai/one': '^1.2.2',
      '@helms-ai/local': 'workspace:*',
      '@helms-ai/tag': 'next',
      '@helms-ai/current': '1.2.3',
      '@helms-ai/new': '1.3.0',
      '@helms-ai/minor': '~1.1.0',
      react: '1',
    },
    optionalDependencies: { '@helms-ai/one': '0.1.0' },
  };
  r.put('package.json', pkg);
  assert.match(run('--dry-run').stdout, /1.2.3/);
  for (const value of [null, { orgDeps: { dirs: [0] } }]) {
    r.put('deploy.config.json', value);
    assert.equal(run().status, 1);
  }
  r.put('deploy.config.json', { orgDeps: { dirs: ['.', 'site'] } });
  for (const name of ['broken', 'bad']) {
    r.put('site/package.json', { dependencies: { ['@helms-ai/' + name]: '^0.1.0' } });
    assert.equal(run().status, 1);
    assert.deepEqual(JSON.parse(r.read('package.json')), pkg);
  }
  r.put('site/package.json', null);
  assert.equal(run().status, 1);
  r.put('site/package.json', pkg);
  const report = run(
    '--scope',
    '@helms-ai/',
    '--dirs',
    '.,site,site',
    '--registry',
    'https://example.org',
    '--github-output',
    'result'
  );
  assert.equal(report.status, 0, report.stderr);
  assert.match(r.read('result'), /dirs=.,site/);
  assert.match(r.read('site/package.json'), /\^1.2.3/);
  assert.match(run().stdout, /up to date/);
  assert.ok(!existsSync(join(r.root, '.npmrc')));
});

test('repository discovery normalizes remotes and rejects escaping package directories', (t) => {
  const r = new FixtureRepo(t);
  const opts = { siteDir: r.root, dryRun: true };
  r.put('plugin.site.json', { name: 'demo' });
  r.put('deploy.config.json', { docs: { hygieneRoot: '.', ignorePaths: ['examples'] } });
  r.put('ui/package.json', {});
  r.put('ui/.npmrc', registry);
  assert.equal(configureDeploy(opts).config.repository, 'https://github.com/Helms-AI/demo');
  r.git('remote', 'add', 'origin', 'git@github.com:sample/tools.git');
  for (const url of ['git@github.com:sample/tools.git', repo + '.git']) {
    r.git('remote', 'set-url', 'origin', url);
    // A developer's global Git insteadOf rules can silently rewrite an SSH fixture.
    const result = r.run('site/scripts/configure-deploy.mjs', ['--site-dir', r.root, '--dry-run']);
    assert.equal(result.status, 0, result.stderr);
    const data: unknown = JSON.parse(result.stdout);
    assert.ok(data && typeof data === 'object' && 'config' in data);
    const { config } = data;
    assert.ok(config && typeof config === 'object' && 'repository' in config);
    assert.equal(config.repository, repo);
  }
  assert.throws(() => configureDeploy({ ...opts, orgDepDirs: ['../private'] }), /repository-relative/);
  assert.equal(extractRepoSlug('sample/tools'), 'sample/tools');
  assert.equal(resolveVendorSecret(r.root), null);
  r.put('packages/plugin/skills/demo/SKILL.md', 'demo');
  assert.match(
    JSON.stringify(configureDeploy({ ...opts, repoRoot: r.root, pluginPath: 'packages/plugin' }).config),
    /packages\/plugin/
  );
});
test('site validator reports parent version drift and configuration errors through both CLI formats', (t) => {
  const r = new FixtureRepo(t);
  r.put('.claude-plugin/plugin.json', { name: 'parent', version: '2.0.0' });
  r.put('site/deploy.config.json', {
    configured: true,
    pluginName: 'other',
    marketplace: 'example',
    repository: repo,
  });
  r.put('site/plugin.site.json', { version: '1.0.0', marketplace: 'different' });
  r.put('site/wrangler.jsonc', { account_id: '', routes: ['__DOMAIN__'] });
  const siteDir = join(r.root, 'site');
  const problems = validateDeployConfig({ siteDir }).errors.join(' ');
  for (const error of [/account_id/, /marketplace/, /parent/, /2\.0\.0/]) assert.match(problems, error);
  const validate = (...args: string[]) =>
    r.run('site/scripts/validate-deploy-config.mjs', ['--site-dir', siteDir, ...args]);
  assert.equal(validate().status, 1);
  const report = validate('--skip-docs', '--skip-rulebook', '--allow-template', '--json');
  assert.equal(report.status, 1);
  assert.match(report.stdout, /"ok": false/);
});

test('a dry run with no managed packages reports no update and leaves the manifest intact', (t) => {
  const r = new FixtureRepo(t);
  r.put('deploy.config.json', { orgDeps: {} });
  r.put('package.json', { dependencies: { react: '19.0.0' } });
  const original = r.read('package.json');
  const result = r.run('site/scripts/sync-ryanhelms-deps.mjs', ['--dry-run', '--github-output', 'result']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(r.read('result'), /^updated=false\ndirs=\n/);
  assert.equal(r.read('package.json'), original);
});

test('standalone deployment validation accepts complete offline metadata and diagnoses incomplete sites', async (t) => {
  const r = new FixtureRepo(t),
    siteDir = r.root;
  const run = (...args: string[]) =>
    r.run('site/scripts/validate-deploy-config.mjs', ['--site-dir', siteDir, ...args], '', {
      PATH: siteDir + ':' + process.env.PATH,
    });
  assert.throws(() => setupGithubDeploy({ ...{ write: true }, siteDir }), /read-only/);
  assert.equal(setupGithubDeploy({ siteDir, dryRun: true }).settingsUrl, null);
  assert.equal((await validateDeployConfigAsync({ siteDir })).ok, false);
  r.put('deploy.config.json', { configured: false });
  assert.match(run('--unknown', '--allow-template', '--json').stdout, /"templateMode": true/);
  r.put('package.json', { dependencies: deps });
  r.put('.npmrc', registry);
  r.put('.rules/config.json', { hub: { name: 'rulebook-global-hub' } });
  r.put('.github/workflows/vendor.yml', 'app-private-key: ${{ secrets.UNKNOWN }}');
  assert.equal(resolveVendorSecret(siteDir), null);
  r.put('.github/workflows/vendor.yml', 'app-private-key: ${{ secrets.APP_PRIVATE_KEY }}');
  assert.equal(resolveVendorSecret(siteDir), 'APP_PRIVATE_KEY');
  r.put(
    'gh',
    `#!/bin/sh
case "$2" in
graphql) echo User;;
*) printf '%s\\n' ${[...cloudflareSecrets, 'APP_PRIVATE_KEY', 'PACKAGE_READ'].join(' ')};;
esac`
  );
  const opts = { siteDir, pluginName: 'tools', repository: repo };
  configureDeploy(opts);
  r.put('.github/dependabot.yml', 'password: ${{ secrets.PACKAGE_READ }}');
  assert.deepEqual(parseDependabotSecretRefs(join(siteDir, '.github/dependabot.yml')), ['PACKAGE_READ']);
  const good = run('--check-github', '--skip-docs');
  assert.equal(good.status, 0, good.stderr + good.stdout);
  assert.equal(r.run('site/scripts/setup-github-deploy.mjs', ['--site-dir', siteDir, '--dry-run']).status, 0);
  r.put('gh', '#!/bin/sh\necho invalid');
  const failed = run('--check-secrets');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr + failed.stdout, /setup:github/);
  assert.match(renderDependabotConfig({ githubPackageDirs: ['/ui'], hasRootPackageJson: false }), /\/ui/);
  assert.throws(
    () => configureDeploy({ dryRun: true, pluginName: 'tools', repoRoot: siteDir, repository: repo }),
    /repository-relative/
  );
});
test('nested sites without root dependencies validate missing parents and fall back to local paths', (t) => {
  const r = new FixtureRepo(t);
  r.put('site/.npmrc', registry);
  r.put('site/package.json', {});
  r.git('remote', 'add', 'origin', 'https://sample.invalid/org/pkg');
  const siteDir = join(r.root, 'site');
  const result = configureDeploy({ siteDir, repoRoot: r.root, pluginPath: '/' });
  assert.match(result.config.pluginName, /^architect-case-/);
  assert.equal(result.config.orgDeps.commitMode, 'pr');
  assert.equal(validateDeployConfig({ siteDir }).ok, false);
  const invalid = r.run('site/scripts/configure-deploy.mjs', ['--site-dir', siteDir, '--unknown']);
  assert.equal(invalid.status, 1);
  r.put('site/deploy.config.json', { sitePath: 'site', orgDeps: { dirs: ['site'] } });
  const sync = spawnSync(process.execPath, [resolve('site/scripts/sync-ryanhelms-deps.mjs'), '--dry-run'], {
    cwd: siteDir,
    env: r.env,
    encoding: 'utf8',
  });
  assert.equal(sync.status, 0, sync.stderr);
  const rules = spawnSync(process.execPath, [resolve('site/scripts/check-rules.mjs')], {
    cwd: siteDir,
    env: r.env,
    encoding: 'utf8',
  });
  assert.equal(rules.status, 1);
});
test('staged parity checks understand plugin paths, missing metadata and template versions', (t) => {
  const r = new FixtureRepo(t);
  const staged = (files: string) =>
    r.run('site/scripts/check-docs-precommit.mjs', ['--unknown', '--staged-files', files]);
  r.put('site/deploy.config.json', { configured: true, pluginPath: '..' });
  r.put('site/scripts/validate-deploy-config.mjs', "console.log('valid')");
  assert.equal(staged('docs/log.md').status, 0);
  assert.equal(staged('lib/a.mts').status, 1);
  r.put('.claude-plugin/plugin.json', { version: '1.0.0' });
  r.put('site/plugin.site.json', { version: '__VERSION__' });
  assert.equal(staged('site/plugin.site.json').status, 0);
  assert.equal(staged('docs/log.md').status, 0);
});
