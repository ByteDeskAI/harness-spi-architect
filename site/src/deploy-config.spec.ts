import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { configureDeploy, renderDependabotConfig, renderLocalSyncDepsWorkflow } from '../scripts/configure-deploy.mjs';
import { setupGithubDeploy } from '../scripts/setup-github-deploy.mjs';
import { parseDependabotSecretRefs, validateDeployConfig } from '../scripts/validate-deploy-config.mjs';

describe('Local deployment configuration and validation', () => {
  it('blocks unconfigured templated placeholders unless --allow-template is set', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'site-unconfigured-'));
    try {
      for (const f of ['wrangler.jsonc', 'plugin.site.json', 'package.json', '.npmrc', 'index.html']) {
        fs.copyFileSync(path.join(process.cwd(), f), path.join(tmp, f));
      }
      fs.writeFileSync(
        path.join(tmp, 'deploy.config.json'),
        JSON.stringify(
          {
            configured: false,
            pluginName: '__PLUGIN_NAME__',
            repository: 'https://github.com/Helms-AI/__PLUGIN_NAME__',
            marketplace: 'Helms-AI/marketplace',
            cloudflare: { workerName: '__WORKER_NAME__', customDomain: '' },
          },
          null,
          2,
        ),
      );
      fs.mkdirSync(path.join(tmp, '.github', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(tmp, '.github', 'workflows', 'deploy-site.yml'), 'name: deploy-site\n');

      const strict = validateDeployConfig({ siteDir: tmp, allowTemplate: false, skipRulebook: true });
      expect(strict.ok).toBe(false);
      expect(strict.needsConfiguration).toBe(true);

      const allowed = validateDeployConfig({ siteDir: tmp, allowTemplate: true, skipRulebook: true });
      expect(allowed.ok).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('validates the current site directory cleanly', () => {
    const deployCfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'deploy.config.json'), 'utf8'));
    const res = validateDeployConfig({
      siteDir: process.cwd(),
      allowTemplate: deployCfg.configured !== true,
      skipRulebook: true,
    });
    expect(res.ok).toBe(true);
    expect(res).not.toHaveProperty('vault');
  });

  it('configures templated files to repo-specific values, writes native GitHub settings, and passes strict validation', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'site-template-cfg-'));
    try {
      for (const f of ['deploy.config.json', 'wrangler.jsonc', 'plugin.site.json', 'package.json', '.npmrc', 'index.html']) {
        fs.copyFileSync(path.join(process.cwd(), f), path.join(tmp, f));
      }
      const res = configureDeploy({
        siteDir: tmp,
        repoRoot: tmp,
        pluginName: 'my-cool-plugin',
        customDomain: 'my-cool-plugin.helms.ai',
      });
      expect(res.ok).toBe(true);
      expect(res.config.configured).toBe(true);
      expect(res.config.cloudflare.workerName).toBe('my-cool-plugin-site');
      expect(res.config.cloudflare.customDomain).toBe('my-cool-plugin.helms.ai');
      expect(res.config).not.toHaveProperty('vault');
      expect(res.config.orgDeps.scope).toBe('@helms-ai');
      expect(res.config.marketplace).toBe('Helms-AI/marketplace');
      expect(res.config.repository).toBe('https://github.com/Helms-AI/my-cool-plugin');
      expect(res.config.rulebook).toEqual({
        hub: 'rulebook-global-hub',
        remote: 'https://github.com/ryanhelms/rulebook-global-hub.git',
        packs: ['plugin-full'],
        checkInCi: true,
      });
      expect(res.config.requiredSecrets).toEqual(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']);

      const dependabotRefs = parseDependabotSecretRefs(path.join(tmp, '.github', 'dependabot.yml'));
      expect(dependabotRefs).toEqual([]);

      const validated = validateDeployConfig({ siteDir: tmp, allowTemplate: false, skipRulebook: true });
      expect(validated.ok).toBe(true);
      expect(validated.needsUserAction).toBe(false);

      const plan = setupGithubDeploy({ siteDir: tmp, dryRun: true });
      expect(plan.ok).toBe(true);
      expect(plan.mode).toBe('github');
      expect(plan.repoSlug).toBe('Helms-AI/my-cool-plugin');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('recognizes Rulebook v3 multi-hub hubs[] config without warnings and warns on legacy v2 config', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'site-rulebook-v3-'));
    try {
      for (const f of ['deploy.config.json', 'wrangler.jsonc', 'plugin.site.json', 'package.json', '.npmrc', 'index.html']) {
        fs.copyFileSync(path.join(process.cwd(), f), path.join(tmp, f));
      }
      configureDeploy({
        siteDir: tmp,
        repoRoot: tmp,
        pluginName: 'v3-hub-demo',
        repository: 'https://github.com/ryanhelms/v3-hub-demo',
        customDomain: 'v3-hub-demo.helms.ai',
      });
      fs.mkdirSync(path.join(tmp, '.rules'), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, '.rules', 'config.json'),
        JSON.stringify(
          {
            version: 3,
            initialized: true,
            scope: 'project',
            harnesses: ['claude', 'codex', 'antigravity'],
            hubs: [
              { enabled: true, name: 'org-base-hub', packs: ['base'], include: [], exclude: [] },
              { enabled: true, name: 'rulebook-global-hub', packs: ['plugin-full'], include: [], exclude: [] },
            ],
          },
          null,
          2,
        ),
      );

      const v3 = validateDeployConfig({ siteDir: tmp, allowTemplate: false, skipRulebook: false });
      expect(v3.ok).toBe(true);
      expect(v3.warnings.filter((w) => /Rulebook/i.test(w))).toEqual([]);

      fs.writeFileSync(
        path.join(tmp, '.rules', 'config.json'),
        JSON.stringify(
          {
            version: 2,
            initialized: true,
            scope: 'project',
            hub: { enabled: true, name: 'rulebook-global-hub', packs: ['plugin-full'] },
          },
          null,
          2,
        ),
      );
      const v2 = validateDeployConfig({ siteDir: tmp, allowTemplate: false, skipRulebook: false });
      expect(v2.ok).toBe(true);
      expect(v2.warnings.some((w) => /legacy v1\/v2/i.test(w))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('renders sync-ryanhelms-deps workflow with direct commitMode default, App token minting, and verify PR fallback', () => {
    const wf = renderLocalSyncDepsWorkflow();
    expect(wf).toContain('COMMIT_MODE: "direct"');
    expect(wf).toContain("HAS_APP_KEY: ${{ (github.repository_owner == 'Helms-AI' && secrets.HELMS_SITE_APP_PRIVATE_KEY != '') || (github.repository_owner == 'ryanhelms' && secrets.APP_PRIVATE_KEY != '') }}");
    expect(wf).toContain("if: steps.check.outputs.updated == 'true' && env.HAS_APP_KEY == 'true' && github.event.repository.name != ''");
    expect(wf).toContain('uses: actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc # v3');
    expect(wf).toContain("client-id: ${{ github.repository_owner == 'Helms-AI' && 'Iv23likTK8TV55XKzwy1' || 'Iv23li2Mun2CoUeFOX45' }}");
    expect(wf).toContain("private-key: ${{ (github.repository_owner == 'Helms-AI' && secrets.HELMS_SITE_APP_PRIVATE_KEY) || (github.repository_owner == 'ryanhelms' && secrets.APP_PRIVATE_KEY) || '' }}");
    expect(wf).toContain('owner: ${{ github.repository_owner }}');
    expect(wf).toContain('repositories: ${{ github.event.repository.name }}');
    expect(wf).toContain('permission-contents: write');
    expect(wf).toContain('permission-pull-requests: write');
    expect(wf).toContain('continue-on-error: true');
    expect(wf).toContain("steps.verify.outcome == 'success'");
    expect(wf).toContain("steps.app.outcome == 'success' && steps.app.outputs.token != ''");
    expect(wf).toContain('gh pr create');
    expect(wf).not.toContain('git add -A');
    const ifLines = wf.split('\n').filter((l) => /^\s*if:/.test(l));
    for (const line of ifLines) {
      expect(line).not.toMatch(/secrets\./);
    }
  });

  it('uses native GitHub Packages authentication for mapped npm updates', () => {
    const nested = renderDependabotConfig({ sitePath: 'site', hasRootPackageJson: true });
    const [, root, site] = nested.split('  - package-ecosystem: npm\n');
    expect(root).toContain('directory: /\n    schedule:');
    expect(root).not.toContain('registries:');
    expect(site).toContain('directory: /site\n    schedule:');
    expect(renderDependabotConfig()).toContain('directory: /\n    schedule:');
    const mapped = renderDependabotConfig({ sitePath: 'site', githubPackageDirs: ['/', '/site'] });
    expect(mapped).not.toContain('registries:');
  });

  it('renders dependabot.yml with weekly schedule, PR limit 3, grouped dev toolchain, and ignored major bumps', () => {
    const cfg = renderDependabotConfig({ sitePath: 'site', hasRootPackageJson: true });
    expect(cfg).toContain('directory: /');
    expect(cfg).toContain('directory: /site');
    expect(cfg).toContain('interval: weekly');
    expect(cfg).toContain('open-pull-requests-limit: 3');
    expect(cfg).toContain('helms-ai-packages:');
    expect(cfg).toContain('dev-toolchain:');
    expect(cfg).toContain('dependency-type: "development"');
    expect(cfg).toContain('- "minor"');
    expect(cfg).toContain('- "patch"');
    for (const dep of [
      'vite',
      '@vitejs/plugin-react',
      'vitest',
      'typescript',
      'jsdom',
      '@testing-library/jest-dom',
      '@types/node',
    ]) {
      expect(cfg).toContain(`- dependency-name: "${dep}"`);
    }
    expect(cfg).toContain('- "version-update:semver-major"');
    expect(cfg).not.toContain('interval: daily');
  });
});
