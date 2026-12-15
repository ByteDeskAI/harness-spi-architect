import type { DeployValidationResult } from './validate-deploy-config.mjs';

export interface ConfigureDeployOptions {
  siteDir?: string;
  repoRoot?: string;
  pluginPath?: string;
  pluginName?: string;
  displayName?: string;
  repository?: string;
  marketplace?: string;
  marketplaceAlias?: string;
  workerName?: string;
  customDomain?: string;
  orgDepDirs?: string[];
  commitMode?: string;
  dryRun?: boolean;
  canWrite?: (absolutePath: string) => boolean;
}

export interface OrgDependencyConfig {
  scope: '@helms-ai';
  registry: 'https://npm.pkg.github.com';
  dirs: string[];
  commitMode: 'direct' | 'pr';
}

export interface RulebookSubscription {
  readonly hub: string;
  readonly remote: string;
  readonly packs: readonly string[];
  readonly checkInCi: boolean;
}

export interface ConfigureDeployResult {
  ok: boolean;
  dryRun: boolean;
  repoRoot: string;
  siteDir: string;
  config: {
    configured: boolean;
    sitePath: string;
    pluginName: string;
    repository: string;
    marketplace: string;
    cloudflare: { workerName: string; customDomain: string; compatibilityDate: string };
    orgDeps: OrgDependencyConfig;
    rulebook: RulebookSubscription;
    requiredSecrets: string[];
  };
  filesUpdated: string[];
  validation: DeployValidationResult | { ok: boolean; dryRun: boolean };
}

export function configureDeploy(opts?: ConfigureDeployOptions): ConfigureDeployResult;

export function renderLocalDeployWorkflow(opts?: { sitePath?: string; pluginPath?: string }): string;
export function renderLocalSyncDepsWorkflow(opts?: {
  sitePath?: string;
  dirs?: string[];
  commitMode?: string;
}): string;
export interface DependabotConfigOptions {
  sitePath?: string;
  hasRootPackageJson?: boolean;
  githubPackageDirs?: readonly string[];
}

export function renderDependabotConfig(opts?: DependabotConfigOptions): string;
