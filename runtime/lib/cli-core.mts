// Contract-Bound CLI Core — single deterministic JSON action layer shared in-process by both CLI and MCP (`MCP / CLI -> API`).
// Both scripts/harness-spi.mts and lib/mcp.mts invoke executeCliArgv / runCliAction directly in-process.
import fs from 'node:fs';
import path from 'node:path';
import {
  createCatalogClient,
  type CatalogBaseObjectResult,
  type CatalogDiscoverResult,
  type CatalogIndexSectionResult,
  type CatalogPatternResult,
  type CatalogProvidersResult,
  type CatalogSchemaResult,
  type CatalogSearchResult,
  type CatalogTemplateResult,
} from './catalog-client.mts';
import { planPluginConstruction, type ConstructPlanResult } from './construct.mts';
import {
  createPublisherToken,
  deleteContract,
  deprecateContract,
  diffContracts,
  fetchRegistryFeed,
  fetchRegistryProviders,
  initContractScaffold,
  lintContract,
  listPublisherTokens,
  loadContractDir,
  publishContract,
  publishProviderAttestation,
  registerFederatedDomain,
  registerPublisher,
  requestDomainChallenge,
  revokePublisherToken,
  syncFederatedDomain,
  unregisterFederatedDomain,
  verifyDomainChallenge,
  yankContractVersion,
  type ContractDeprecationResult,
  type ContractDiffResult,
  type ContractLintResult,
  type CreatePublisherTokenResult,
  type DeleteContractResult,
  type DomainChallengeResult,
  type DomainChallengeType,
  type DomainVerifyResult,
  type FederateRegisterResult,
  type FederateSyncResult,
  type FederateUnregisterResult,
  type FetchRegistryProvidersResult,
  type InitContractResult,
  type ListPublisherTokensResult,
  type PublishContractResult,
  type PublishProviderAttestationResult,
  type RegisterPublisherResult,
  type RegistryFeedResult,
  type RevokePublisherTokenResult,
  type YankContractVersionResult,
} from './contracts-lifecycle.mts';
import {
  bindContract,
  createSpiContainer,
  listProviders,
  listRegisteredContracts,
  readSpiConfig,
  readUserBindings,
  readWorkspaceBindings,
  registerProvider,
  unregisterProvider,
  type BindContractResult,
  type RegisterProviderResult,
  type UnregisterProviderResult,
} from './container.mts';
import {
  DLPDECISION_VALUES,
  DLPSEVERITY_VALUES,
  type DlpDecision,
  type DlpFinding,
  type DlpRedactResult,
  type DlpScanResult,
  type DlpSeverity,
} from './generated-contracts.mts';
import {
  createSpiEvent,
  dispatchContractEvent,
  listSubscriptions,
  type EventDispatchResult,
} from './events.mts';
import {
  generateLockfile,
  verifyLockfile,
  type GenerateLockfileResult,
} from './lockfile.mts';
import {
  SPI_VERSION,
  checkDescriptorPermissions,
  readJsonSafe,
  resolveSpiHome,
  spiCacheDir,
  spiConfigPath,
  spiRunDir,
  writeJsonAtomic,
} from './paths.mts';
import {
  buildStaticRegistry,
  exportWorkerTemplate,
  initRegistryScaffold,
  validateStaticRegistry,
  type BuildStaticRegistryResult,
  type ExportWorkerTemplateResult,
  type InitRegistryResult,
  type RegistrySigningKeyConfig,
  type ValidateStaticRegistryResult,
} from './registry-builder.mts';
import { generateRegistryKeypair } from './signing.mts';
import {
  compareSemver,
  contractVersionMatchesChannel,
  isValidSemver,
  isValidSemverRange,
  parseContractRef,
  resolveProviderContractVersion,
  satisfiesSemver,
  semverEpoch,
  type ParsedContractRef,
} from './semver.mts';
import {
  scaffoldLanguageTarget,
  SpiCodegenProfile,
  verifyLanguageTarget,
  type AddTargetResult,
  type VerifyTargetResult,
} from './spi-codegen/index.mts';
import { runTckVerification, type TckVerificationResult } from './tck.mts';
import type {
  CapabilitiesManifest,
  Cardinality,
  CatalogMode,
  ContractSpecification,
  ContractUriResolution,
  ExecTransportConfig,
  ExplainReport,
  FailMode,
  HealthCheckResult,
  LockVerifyResult,
  LockfileEnforcementMode,
  PermissionCheckResult,
  PipelineInvocationResult,
  ProviderDescriptor,
  SpiConfig,
  SpiError,
  SpiEventEnvelope,
  TckSuite,
  UserContractBinding,
  WorkspaceContractBinding,
} from './types.mts';
import {
  fetchContractFromUri,
  installLocalContract,
  resolveContractUri,
  type FetchContractResult,
  type FetchVersionsResult,
  type InstallLocalContractResult,
} from './uri-resolver.mts';
import {
  validateBindingsFile,
  validateCapabilitiesManifest,
  validateContractArtifact,
  validatePluginRepo,
  validateProviderDescriptor,
  validateWireOrEventEnvelope,
  type BindingsValidationResult,
  type CapabilitiesValidationResult,
  type ContractValidationResult,
  type DescriptorValidationResult,
  type EnvelopeValidationResult,
  type PluginValidationResult,
} from './validators.mts';

// --- Named CLI Action Argument & Result Contracts ---

export interface CliRunOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

export interface WorkspaceScopedArgs {
  readonly workspace?: string | null;
  readonly workspaceRoot?: string | null;
}

export interface EmptyActionArgs extends WorkspaceScopedArgs {}

export interface SearchActionArgs extends WorkspaceScopedArgs {
  readonly q?: string;
  readonly query?: string;
  readonly kind?: string | null;
  readonly cardinality?: string | null;
  readonly transport?: string | null;
  readonly lang?: string | null;
  readonly feature?: string | null;
  readonly tag?: string | null;
  readonly trust?: string | null;
  readonly status?: string | null;
  readonly namespace?: string | null;
  readonly sourceDomain?: string | null;
  readonly maxTokens?: number | string | null;
  readonly limit?: number | string | null;
  readonly offset?: number | string | null;
}

export interface IdActionArgs extends WorkspaceScopedArgs {
  readonly id?: string;
}

export interface BaseObjectGetArgs extends IdActionArgs {
  readonly lang?: string | null;
  readonly fields?: string | null;
}

export interface ContractTargetArgs extends WorkspaceScopedArgs {
  readonly id?: string;
  readonly contract?: string;
  readonly uri?: string;
  readonly version?: string | null;
  readonly range?: string | null;
}

export interface ContractGetArgs extends ContractTargetArgs {
  readonly fields?: string | null;
}

export interface ContractInitArgs extends WorkspaceScopedArgs {
  readonly contract?: string;
  readonly version?: string | null;
  readonly name?: string | null;
  readonly cardinality?: Cardinality | string;
  readonly failMode?: FailMode | string | null;
  readonly fail_mode?: FailMode | string | null;
  readonly summary?: string;
  readonly dir?: string;
}

export interface ContractLintArgs extends WorkspaceScopedArgs {
  readonly contractObj?: ContractSpecification;
  readonly tckObj?: TckSuite | null;
  readonly path?: string;
  readonly dir?: string;
  readonly target?: string;
  readonly version?: string | null;
}

export interface ContractValidateArgs extends WorkspaceScopedArgs {
  readonly target?: string;
  readonly path?: string;
  readonly dir?: string;
  readonly contract?: string;
  readonly uri?: string;
  readonly version?: string | null;
}

export interface ContractInstallLocalArgs extends WorkspaceScopedArgs {
  readonly dir?: string;
  readonly path?: string;
  readonly scope?: 'user' | 'workspace' | string;
}

export interface ContractDiffArgs extends WorkspaceScopedArgs {
  readonly oldPath?: string;
  readonly newPath?: string;
}

export interface ContractPublishArgs extends WorkspaceScopedArgs {
  readonly dir?: string;
  readonly path?: string;
  readonly registry?: string | null;
  readonly tokenEnv?: string;
  readonly token_env?: string;
}

export interface ValidateDescriptorArgs extends WorkspaceScopedArgs {
  readonly descriptorObj?: ProviderDescriptor | null;
  readonly file?: string;
  readonly path?: string;
  readonly checkContract?: boolean;
}

export interface ValidateCapabilitiesArgs extends WorkspaceScopedArgs {
  readonly path?: string;
  readonly dir?: string;
  readonly file?: string;
  readonly checkContracts?: boolean;
}

export interface ValidateEnvelopeArgs extends WorkspaceScopedArgs {
  readonly envelopeObj?: Record<string, unknown> | null;
  readonly file?: string;
  readonly path?: string;
  readonly kind?: 'auto' | 'request' | 'response' | 'event' | string;
  readonly contract?: string | null;
  readonly op?: string | null;
}

export interface ValidateBindingsArgs extends WorkspaceScopedArgs {
  readonly file?: string | null;
  readonly path?: string | null;
  readonly scope?: 'auto' | 'user' | 'workspace' | string;
}

export interface ValidatePluginArgs extends WorkspaceScopedArgs {
  readonly dir?: string;
  readonly path?: string;
  readonly runTck?: boolean;
  readonly run_tck?: boolean;
}

export interface SemverCheckArgs extends WorkspaceScopedArgs {
  readonly version?: string;
  readonly range?: string | null;
  readonly channel?: string | null;
  readonly compareTo?: string | null;
  readonly ref?: string | null;
  readonly includePrerelease?: boolean;
}

export interface FederateRegisterArgs extends WorkspaceScopedArgs {
  readonly wellKnownUrl?: string;
  readonly url?: string;
  readonly registry?: string | null;
  readonly tokenEnv?: string;
  readonly token_env?: string;
}

export interface FeedArgs extends WorkspaceScopedArgs {
  readonly registry?: string | null;
}

export interface ConstructPlanArgs extends WorkspaceScopedArgs {
  readonly contract?: string;
  readonly version?: string | null;
  readonly role?: string;
  readonly pluginName?: string | null;
  readonly plugin_name?: string | null;
  readonly providerId?: string | null;
  readonly provider_id?: string | null;
  readonly lang?: string;
  readonly transport?: string;
  readonly features?: readonly string[] | null;
}

export interface ProvidersListArgs extends WorkspaceScopedArgs {
  readonly contract?: string | null;
}

export interface ProvidersRegisterArgs extends WorkspaceScopedArgs {
  readonly descriptor?: ProviderDescriptor;
}

export interface ProvidersUnregisterArgs extends WorkspaceScopedArgs {
  readonly contract?: string;
  readonly provider?: string;
}

export interface ProvidersSyncPluginArgs extends WorkspaceScopedArgs {
  readonly dir?: string;
  readonly path?: string;
  readonly prune?: boolean;
  readonly dryRun?: boolean;
  readonly dry_run?: boolean;
}

export interface ExplainArgs extends WorkspaceScopedArgs {
  readonly contract?: string | null;
  readonly contractRange?: string | null;
  readonly contract_range?: string | null;
  readonly range?: string | null;
  readonly cardinality?: Cardinality | string;
  readonly requiredFeatures?: readonly string[];
  readonly includePrerelease?: boolean;
  readonly include_prerelease?: boolean;
  readonly lockfileMode?: LockfileEnforcementMode | string | null;
  readonly lockfile_mode?: LockfileEnforcementMode | string | null;
  readonly lockfilePath?: string | null;
  readonly lockfile_path?: string | null;
}

export interface BindArgs extends WorkspaceScopedArgs {
  readonly contract?: string;
  readonly provider?: string | null;
  readonly contractRange?: string | null;
  readonly contract_range?: string | null;
  readonly range?: string | null;
  readonly order?: readonly string[] | null;
  readonly disabled?: readonly string[] | null;
  readonly mode?: Cardinality | string | null;
  readonly failMode?: FailMode | string | null;
  readonly fail_mode?: FailMode | string | null;
  readonly scope?: 'user' | 'workspace' | string;
}

export interface VerifyArgs extends WorkspaceScopedArgs {
  readonly contract?: string;
  readonly provider?: string | null;
  readonly contractVersion?: string | null;
  readonly contract_version?: string | null;
  readonly descriptorPath?: string | null;
  readonly descriptor_path?: string | null;
  readonly strictNegative?: boolean;
  readonly strict_negative?: boolean;
  readonly runComposition?: boolean;
  readonly run_composition?: boolean;
}

export interface InvokeArgs extends WorkspaceScopedArgs {
  readonly contract?: string;
  readonly op?: string;
  readonly provider?: string | null;
  readonly params?: Record<string, unknown>;
  readonly mockResult?: unknown;
  readonly cardinality?: Cardinality | string | null;
  readonly contractRange?: string | null;
  readonly contract_range?: string | null;
  readonly range?: string | null;
  readonly policy?: string | null;
  readonly failMode?: FailMode | string | null;
  readonly validateOutput?: boolean;
  readonly validate_output?: boolean;
  readonly lockfileMode?: LockfileEnforcementMode | string | null;
  readonly lockfile_mode?: LockfileEnforcementMode | string | null;
  readonly lockfilePath?: string | null;
  readonly lockfile_path?: string | null;
  readonly prefetchedContractSpec?: ContractSpecification | null;
  readonly prefetchedContractUri?: string | null;
}

export interface CompareArgs extends WorkspaceScopedArgs {
  readonly contract?: string;
  readonly op?: string;
  readonly providers?: readonly string[] | null;
  readonly params?: Record<string, unknown>;
  readonly mockResult?: unknown;
  readonly contractRange?: string | null;
  readonly range?: string | null;
  readonly validateOutput?: boolean;
}

export interface EventsTestArgs extends WorkspaceScopedArgs {
  readonly contract?: string;
  readonly type?: string;
  readonly subject?: string | null;
  readonly data?: Record<string, unknown>;
}

export interface ConfigCatalogAddArgs extends WorkspaceScopedArgs {
  readonly id?: string;
  readonly source?: string;
  readonly priority?: number;
  readonly domains?: readonly string[];
  readonly scopes?: readonly string[];
  readonly authTokenEnv?: string | null;
  readonly verifyIntegrity?: boolean;
}

export interface ConfigCatalogRemoveArgs extends WorkspaceScopedArgs {
  readonly id?: string;
}

export interface ConfigModeArgs extends WorkspaceScopedArgs {
  readonly mode?: CatalogMode | string;
}

export interface DoctorArgs extends WorkspaceScopedArgs {
  readonly prune?: boolean;
}

export interface CodegenArgs extends WorkspaceScopedArgs {
  readonly contract?: string;
  readonly uri?: string;
  readonly lang?: string;
  readonly out?: string;
  readonly version?: string | null;
  readonly range?: string | null;
  readonly packageName?: string | null;
  readonly package_name?: string | null;
  readonly providerId?: string | null;
  readonly provider_id?: string | null;
  readonly pluginName?: string | null;
  readonly plugin_name?: string | null;
  readonly transport?: 'exec' | 'static' | 'state' | 'ipc' | 'hybrid';
  readonly spi?: boolean;
}

export interface CodegenAddTargetArgs extends WorkspaceScopedArgs {
  readonly lang?: string;
  readonly out?: string;
}

export interface CodegenVerifyTargetArgs extends WorkspaceScopedArgs {
  readonly lang?: string;
  readonly out?: string | null;
}

export interface RegistryInitArgs extends WorkspaceScopedArgs {
  readonly dir?: string;
  readonly domain?: string;
  readonly registryId?: string;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly includeProviders?: boolean;
}

export interface RegistryBuildArgs extends WorkspaceScopedArgs {
  readonly dir?: string;
  readonly outDir?: string;
  readonly out?: string;
  readonly domain?: string;
  readonly registryId?: string;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly catalogVersion?: string;
  readonly trust?: string;
  readonly sign?: boolean;
  readonly signKeyPath?: string | null;
  readonly kid?: string | null;
}

export interface RegistryValidateArgs extends WorkspaceScopedArgs {
  readonly dir?: string;
}

export interface RegistryExportWorkerArgs extends WorkspaceScopedArgs {
  readonly outDir?: string;
  readonly out?: string;
  readonly domain?: string;
  readonly registryId?: string;
  readonly name?: string;
  readonly baseUrl?: string;
}

export interface ContractDeprecateArgs extends WorkspaceScopedArgs {
  readonly contract?: string;
  readonly reason?: string;
  readonly replacementId?: string | null;
  readonly registry?: string | null;
  readonly tokenEnv?: string;
}

export interface ContractYankArgs extends WorkspaceScopedArgs {
  readonly contract?: string;
  readonly version?: string;
  readonly reason?: string;
  readonly registry?: string | null;
  readonly tokenEnv?: string;
}

export interface ContractDeleteArgs extends WorkspaceScopedArgs {
  readonly contract?: string;
  readonly registry?: string | null;
  readonly tokenEnv?: string;
}

export interface FederateDomainArgs extends WorkspaceScopedArgs {
  readonly domain?: string;
  readonly registry?: string | null;
  readonly tokenEnv?: string;
}

export interface AuthRegisterArgs extends WorkspaceScopedArgs {
  readonly handle?: string;
  readonly githubToken?: string | null;
  readonly githubTokenEnv?: string;
  readonly oidcJwt?: string | null;
  readonly label?: string;
  readonly noSave?: boolean;
  readonly registry?: string | null;
  readonly tokenEnv?: string;
}

export interface AuthDomainChallengeArgs extends WorkspaceScopedArgs {
  readonly domain?: string;
  readonly method?: DomainChallengeType | string;
  readonly registry?: string | null;
  readonly tokenEnv?: string;
}

export interface AuthDomainVerifyArgs extends WorkspaceScopedArgs {
  readonly domain?: string;
  readonly challengeId?: string;
  readonly method?: DomainChallengeType | string;
  readonly registry?: string | null;
  readonly tokenEnv?: string;
}

export interface AuthTokenCreateArgs extends WorkspaceScopedArgs {
  readonly label?: string;
  readonly scopes?: readonly string[];
  readonly expiresInDays?: number;
  readonly registry?: string | null;
  readonly tokenEnv?: string;
}

export interface AuthTokenListArgs extends WorkspaceScopedArgs {
  readonly registry?: string | null;
  readonly tokenEnv?: string;
}

export interface AuthTokenRevokeArgs extends WorkspaceScopedArgs {
  readonly tokenId?: string;
  readonly registry?: string | null;
  readonly tokenEnv?: string;
}

export interface ProvidersDirectoryArgs extends WorkspaceScopedArgs {
  readonly contract?: string | null;
  readonly trust?: string | null;
  readonly providerId?: string | null;
  readonly tckPassed?: boolean | null;
  readonly registry?: string | null;
}

export interface ProvidersAttestArgs extends WorkspaceScopedArgs {
  readonly providerId?: string;
  readonly contractId?: string;
  readonly contractVersion?: string;
  readonly pluginName?: string;
  readonly pluginVersion?: string;
  readonly repositoryUrl?: string | null;
  readonly marketplace?: string | null;
  readonly tckPassed?: boolean;
  readonly tckChecksPassed?: number;
  readonly tckChecksTotal?: number;
  readonly tckSha256?: string | null;
  readonly summary?: string;
  readonly registry?: string | null;
  readonly tokenEnv?: string;
}

export interface LockGenerateArgs extends WorkspaceScopedArgs {
  readonly contracts?: readonly string[];
  readonly lockfileName?: string;
  readonly includeProviders?: boolean;
  readonly include_providers?: boolean;
}

export interface LockVerifyArgs extends WorkspaceScopedArgs {
  readonly lockfileName?: string;
}

export interface CodegenResult {
  readonly ok: boolean;
  readonly contract?: string;
  readonly contractVersion?: string;
  readonly resolvedContractUri?: string | null;
  readonly lang: string;
  readonly outDir?: string;
  readonly files?: readonly string[];
  readonly diagnostics?: readonly string[];
  readonly error?: string;
}

// --- Computed Action Result Interfaces ---

export interface OutputValueDiff {
  readonly identical: boolean;
  readonly added: string[];
  readonly removed: string[];
  readonly changed: string[];
  readonly matching: string[];
}

export interface SemverCompareSummary {
  readonly other: string;
  readonly result: number | null;
}

export interface SemverCheckResult {
  readonly ok: boolean;
  readonly version: string;
  readonly validVersion: boolean;
  readonly epoch: string | null;
  readonly range: string | null;
  readonly validRange: boolean | null;
  readonly satisfies: boolean | null;
  readonly channel: string | null;
  readonly channelMatch: boolean | null;
  readonly compareTo: SemverCompareSummary | null;
  readonly parsedRef: ParsedContractRef | null;
}

export interface ProviderListItem {
  readonly contract: string;
  readonly contractVersion: string | null;
  readonly id: string;
  readonly name?: string;
  readonly version?: string;
  readonly transport: string;
  readonly priority?: number;
  readonly stage?: string;
  readonly enabled?: boolean;
  readonly features: readonly string[];
  readonly health: HealthCheckResult;
  readonly permissions: PermissionCheckResult;
  readonly file: string;
}

export interface ProvidersListBindings {
  readonly user: Record<string, UserContractBinding>;
  readonly workspace: Record<string, WorkspaceContractBinding>;
}

export interface ProvidersListResult {
  readonly ok: true;
  readonly spiHome: string;
  readonly contracts: string[];
  readonly count: number;
  readonly providers: ProviderListItem[];
  readonly bindings: ProvidersListBindings;
}

export interface SyncedProviderItem {
  readonly contract: string;
  readonly id: string;
  readonly transport: string;
  readonly file: string | null;
  readonly descriptor: ProviderDescriptor;
}

export interface ProvidersSyncPluginResult {
  readonly ok: boolean;
  readonly pluginDir: string;
  readonly capabilitiesFile: string;
  readonly plugin: string | null;
  readonly version: string | null;
  readonly dryRun: boolean;
  readonly synced: SyncedProviderItem[];
  readonly skipped: string[];
  readonly pruned: string[];
  readonly errors: string[];
  readonly warnings: string[];
}

export interface ExplainAllResult {
  readonly ok: true;
  readonly spiHome: string;
  readonly workspaceRoot: string;
  readonly traces: ExplainReport[];
}

export type ExplainActionResult = ExplainReport | ExplainAllResult;

export interface ValidationSectionOutcome {
  readonly ok: boolean;
  readonly errors: string[];
  readonly warnings: string[];
}

export interface InvokeValidationSummary {
  readonly checked: boolean;
  readonly input: ValidationSectionOutcome | null;
  readonly output: ValidationSectionOutcome | null;
}

export interface InvokeActionResult<TOutput = unknown> {
  readonly ok: boolean;
  readonly contract: string;
  readonly resolvedContractUri?: string | null;
  readonly cardinality?: Cardinality;
  readonly op: string;
  readonly params?: Record<string, unknown>;
  readonly requestedProvider?: string;
  readonly provider: string | null;
  readonly contractVersion?: string | null;
  readonly transport?: string | null;
  readonly tier?: string;
  readonly durationMs?: number;
  readonly output?: TOutput;
  readonly error?: SpiError | null;
  readonly validation?: InvokeValidationSummary;
  readonly raw?: Record<string, unknown>;
}

export interface CompareProviderRun<TOutput = unknown> {
  readonly provider: string;
  readonly ok: boolean;
  readonly contractVersion: string | null;
  readonly transport: string | null;
  readonly tier: string | null;
  readonly durationMs: number;
  readonly output: TOutput;
  readonly error: SpiError | null;
  readonly schemaValid: boolean | null;
  readonly schemaErrors: string[];
  readonly diffFromBaseline: OutputValueDiff;
}

export interface CompareSummary {
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly identicalOutputs: boolean;
  readonly allSchemaValid: boolean;
  readonly fastestProvider: string | null;
  readonly fastestMs: number | null;
}

export interface CompareActionResult<TOutput = unknown> {
  readonly ok: boolean;
  readonly contract: string;
  readonly resolvedContractUri?: string | null;
  readonly op: string;
  readonly params: Record<string, unknown>;
  readonly baselineProvider?: string | null;
  readonly runs: CompareProviderRun<TOutput>[];
  readonly summary: CompareSummary;
  readonly error?: string;
}

export interface EventsTestResult extends EventDispatchResult {
  readonly contract: string;
  readonly subscriptionCount: number;
  readonly event: SpiEventEnvelope;
}

export interface ConfigGetResult {
  readonly ok: true;
  readonly file: string;
  readonly spiHome: string;
  readonly config: SpiConfig;
}

export interface ConfigCatalogAddResult {
  readonly ok: true;
  readonly file: string;
  readonly config: SpiConfig;
}

export interface ConfigCatalogRemoveResult {
  readonly ok: true;
  readonly removed: number;
  readonly file: string;
  readonly config: SpiConfig;
}

export interface ConfigModeResult {
  readonly ok: true;
  readonly file: string;
  readonly catalogMode: CatalogMode;
}

export interface ConfigCacheClearResult {
  readonly ok: true;
  readonly cleared: boolean;
  readonly cacheDir: string;
}

export interface DoctorIssue {
  readonly severity: 'error' | 'warn';
  readonly kind: 'permissions' | 'stale-provider';
  readonly contract: string;
  readonly id: string;
  readonly file: string;
  readonly detail?: string;
}

export interface DoctorSocketInfo {
  readonly file: string;
  readonly permissions: PermissionCheckResult;
}

export interface DoctorResult {
  readonly ok: boolean;
  readonly spiHome: string;
  readonly providersChecked: number;
  readonly sockets: DoctorSocketInfo[];
  readonly cachedCatalogs: string[];
  readonly issues: DoctorIssue[];
  readonly pruned: string[];
}

// --- Strongly-Typed Generic Action Map ---

export interface CliActionSpec<TArgs extends object, TResult> {
  readonly args: TArgs;
  readonly result: TResult;
}

export interface CliActionMap {
  'catalog.discover': CliActionSpec<EmptyActionArgs, CatalogDiscoverResult>;
  search: CliActionSpec<SearchActionArgs, CatalogSearchResult>;
  'schemas.list': CliActionSpec<EmptyActionArgs, CatalogIndexSectionResult>;
  'schemas.get': CliActionSpec<IdActionArgs, CatalogSchemaResult>;
  'patterns.list': CliActionSpec<EmptyActionArgs, CatalogIndexSectionResult>;
  'patterns.get': CliActionSpec<IdActionArgs, CatalogPatternResult>;
  'templates.list': CliActionSpec<EmptyActionArgs, CatalogIndexSectionResult>;
  'templates.get': CliActionSpec<IdActionArgs, CatalogTemplateResult>;
  'baseObjects.list': CliActionSpec<EmptyActionArgs, CatalogIndexSectionResult>;
  'baseObjects.get': CliActionSpec<BaseObjectGetArgs, CatalogBaseObjectResult>;
  'contract.resolve': CliActionSpec<ContractTargetArgs, ContractUriResolution>;
  'contract.get': CliActionSpec<ContractGetArgs, FetchContractResult>;
  'contract.versions': CliActionSpec<ContractTargetArgs, FetchVersionsResult>;
  'contract.init': CliActionSpec<ContractInitArgs, InitContractResult>;
  'contract.lint': CliActionSpec<ContractLintArgs, ContractLintResult | ContractValidationResult>;
  'contract.validate': CliActionSpec<ContractValidateArgs, ContractValidationResult>;
  'contract.installLocal': CliActionSpec<ContractInstallLocalArgs, InstallLocalContractResult>;
  'contract.diff': CliActionSpec<ContractDiffArgs, ContractDiffResult>;
  'contract.publish': CliActionSpec<ContractPublishArgs, PublishContractResult>;
  'validate.descriptor': CliActionSpec<ValidateDescriptorArgs, DescriptorValidationResult>;
  'validate.capabilities': CliActionSpec<ValidateCapabilitiesArgs, CapabilitiesValidationResult>;
  'validate.envelope': CliActionSpec<ValidateEnvelopeArgs, EnvelopeValidationResult>;
  'validate.bindings': CliActionSpec<ValidateBindingsArgs, BindingsValidationResult>;
  'validate.plugin': CliActionSpec<ValidatePluginArgs, PluginValidationResult>;
  'semver.check': CliActionSpec<SemverCheckArgs, SemverCheckResult>;
  'federate.register': CliActionSpec<FederateRegisterArgs, FederateRegisterResult>;
  'federate.unregister': CliActionSpec<FederateDomainArgs, FederateUnregisterResult>;
  'federate.sync': CliActionSpec<FederateDomainArgs, FederateSyncResult>;
  'registry.init': CliActionSpec<RegistryInitArgs, InitRegistryResult>;
  'registry.build': CliActionSpec<RegistryBuildArgs, BuildStaticRegistryResult>;
  'registry.validate': CliActionSpec<RegistryValidateArgs, ValidateStaticRegistryResult>;
  'registry.exportWorker': CliActionSpec<RegistryExportWorkerArgs, ExportWorkerTemplateResult>;
  'contract.deprecate': CliActionSpec<ContractDeprecateArgs, ContractDeprecationResult>;
  'contract.yank': CliActionSpec<ContractYankArgs, YankContractVersionResult>;
  'contract.delete': CliActionSpec<ContractDeleteArgs, DeleteContractResult>;
  'auth.register': CliActionSpec<AuthRegisterArgs, RegisterPublisherResult>;
  'auth.domainChallenge': CliActionSpec<AuthDomainChallengeArgs, DomainChallengeResult>;
  'auth.domainVerify': CliActionSpec<AuthDomainVerifyArgs, DomainVerifyResult>;
  'auth.tokenCreate': CliActionSpec<AuthTokenCreateArgs, CreatePublisherTokenResult>;
  'auth.tokenList': CliActionSpec<AuthTokenListArgs, ListPublisherTokensResult>;
  'auth.tokenRevoke': CliActionSpec<AuthTokenRevokeArgs, RevokePublisherTokenResult>;
  feed: CliActionSpec<FeedArgs, RegistryFeedResult>;
  'construct.plan': CliActionSpec<ConstructPlanArgs, ConstructPlanResult>;
  'providers.list': CliActionSpec<ProvidersListArgs, ProvidersListResult>;
  'providers.directory': CliActionSpec<ProvidersDirectoryArgs, FetchRegistryProvidersResult | CatalogProvidersResult>;
  'providers.attest': CliActionSpec<ProvidersAttestArgs, PublishProviderAttestationResult>;
  'providers.register': CliActionSpec<ProvidersRegisterArgs, RegisterProviderResult>;
  'providers.unregister': CliActionSpec<ProvidersUnregisterArgs, UnregisterProviderResult>;
  'providers.syncPlugin': CliActionSpec<ProvidersSyncPluginArgs, ProvidersSyncPluginResult>;
  'lock.generate': CliActionSpec<LockGenerateArgs, GenerateLockfileResult>;
  'lock.verify': CliActionSpec<LockVerifyArgs, LockVerifyResult>;
  explain: CliActionSpec<ExplainArgs, ExplainActionResult>;
  bind: CliActionSpec<BindArgs, BindContractResult>;
  verify: CliActionSpec<VerifyArgs, TckVerificationResult>;
  invoke: CliActionSpec<InvokeArgs, InvokeActionResult>;
  compare: CliActionSpec<CompareArgs, CompareActionResult>;
  'events.test': CliActionSpec<EventsTestArgs, EventsTestResult>;
  'config.get': CliActionSpec<EmptyActionArgs, ConfigGetResult>;
  'config.catalogAdd': CliActionSpec<ConfigCatalogAddArgs, ConfigCatalogAddResult>;
  'config.catalogRemove': CliActionSpec<ConfigCatalogRemoveArgs, ConfigCatalogRemoveResult>;
  'config.mode': CliActionSpec<ConfigModeArgs, ConfigModeResult>;
  'config.cacheClear': CliActionSpec<EmptyActionArgs, ConfigCacheClearResult>;
  doctor: CliActionSpec<DoctorArgs, DoctorResult>;
  codegen: CliActionSpec<CodegenArgs, CodegenResult>;
  'codegen.addTarget': CliActionSpec<CodegenAddTargetArgs, AddTargetResult>;
  'codegen.verifyTarget': CliActionSpec<CodegenVerifyTargetArgs, VerifyTargetResult>;
}

export type CliActionName = keyof CliActionMap;
export type CliActionArgs<TAction extends CliActionName = CliActionName> = CliActionMap[TAction]['args'];
export type CliActionResult<TAction extends CliActionName = CliActionName> = CliActionMap[TAction]['result'];
export type CliActionResultUnion = CliActionMap[CliActionName]['result'];

function canonicalizeForDiff(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForDiff);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalizeForDiff((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

function canonicalString(value: unknown): string {
  return JSON.stringify(canonicalizeForDiff(value));
}

function diffOutputValues(baseline: unknown, candidate: unknown): OutputValueDiff {
  const identical = canonicalString(baseline) === canonicalString(candidate);
  if (
    !baseline ||
    !candidate ||
    typeof baseline !== 'object' ||
    typeof candidate !== 'object' ||
    Array.isArray(baseline) ||
    Array.isArray(candidate)
  ) {
    return { identical, added: [], removed: [], changed: identical ? [] : ['$'], matching: identical ? ['$'] : [] };
  }
  const bRec = baseline as Record<string, unknown>;
  const cRec = candidate as Record<string, unknown>;
  const allKeys = [...new Set([...Object.keys(bRec), ...Object.keys(cRec)])].sort();
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  const matching: string[] = [];
  for (const k of allKeys) {
    const inB = Object.prototype.hasOwnProperty.call(bRec, k);
    const inC = Object.prototype.hasOwnProperty.call(cRec, k);
    if (!inB && inC) added.push(k);
    else if (inB && !inC) removed.push(k);
    else if (canonicalString(bRec[k]) === canonicalString(cRec[k])) matching.push(k);
    else changed.push(k);
  }
  return { identical, added, removed, changed, matching };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeDlpDecision(value: unknown): DlpDecision {
  const normalized = typeof value === 'string' ? value.toLowerCase() : 'allow';
  return (DLPDECISION_VALUES as readonly string[]).includes(normalized)
    ? (normalized as DlpDecision)
    : 'allow';
}

function normalizeDlpSeverity(value: unknown): DlpSeverity {
  const normalized = typeof value === 'string' ? value.toLowerCase() : 'high';
  return (DLPSEVERITY_VALUES as readonly string[]).includes(normalized)
    ? (normalized as DlpSeverity)
    : 'high';
}

function extractDlpFindings(stageResult: unknown): DlpFinding[] {
  if (!isPlainRecord(stageResult) || !Array.isArray(stageResult.findings)) return [];
  const findings: DlpFinding[] = [];
  for (const entry of stageResult.findings) {
    if (!isPlainRecord(entry)) continue;
    const pathVal = typeof entry.path === 'string' || entry.path === null ? entry.path : undefined;
    const previewVal = typeof entry.matchPreview === 'string' || entry.matchPreview === null ? entry.matchPreview : undefined;
    const messageVal = typeof entry.message === 'string' || entry.message === null ? entry.message : undefined;
    findings.push({
      ruleId: typeof entry.ruleId === 'string' && entry.ruleId.length > 0 ? entry.ruleId : 'dlp.finding',
      category: typeof entry.category === 'string' && entry.category.length > 0 ? entry.category : 'secret',
      severity: normalizeDlpSeverity(entry.severity),
      ...(pathVal !== undefined ? { path: pathVal } : {}),
      ...(previewVal !== undefined ? { matchPreview: previewVal } : {}),
      ...(messageVal !== undefined ? { message: messageVal } : {}),
    });
  }
  return findings;
}

function synthesizeDlpScanResult(
  out: PipelineInvocationResult<unknown>,
  resolvedProvider: string,
): DlpScanResult {
  const findings: DlpFinding[] = [];
  for (const stage of out.stages) {
    if (stage.ok) findings.push(...extractDlpFindings(stage.result));
  }
  const verdict = isPlainRecord(out.verdict) ? out.verdict : null;
  const decision = normalizeDlpDecision(verdict?.decision);
  const reason = typeof verdict?.reason === 'string' ? verdict.reason : null;
  const provider = typeof verdict?.provider === 'string' ? verdict.provider : resolvedProvider || null;
  return {
    decision,
    clean: decision === 'allow' && findings.length === 0,
    findings,
    findingCount: findings.length,
    reason,
    provider,
    ...(typeof verdict?.failClosed === 'boolean' ? { failClosed: verdict.failClosed } : {}),
  };
}

function synthesizeDlpRedactResult(
  out: PipelineInvocationResult<unknown>,
  params: Record<string, unknown>,
  resolvedProvider: string,
): DlpRedactResult {
  const findings: DlpFinding[] = [];
  let changed = false;
  let latestText: string | null | undefined =
    typeof params.text === 'string' || params.text === null ? params.text : undefined;
  let latestPayload: Record<string, unknown> | null | undefined =
    isPlainRecord(params.payload) || params.payload === null ? params.payload : undefined;

  for (const stage of out.stages) {
    if (!stage.ok || !isPlainRecord(stage.result)) continue;
    findings.push(...extractDlpFindings(stage.result));
    if (stage.result.changed === true) changed = true;
    if (typeof stage.result.redactedText === 'string') latestText = stage.result.redactedText;
    if (isPlainRecord(stage.result.redactedPayload)) latestPayload = stage.result.redactedPayload;
  }

  return {
    clean: findings.length === 0,
    changed,
    ...(latestText !== undefined ? { redactedText: latestText } : {}),
    ...(latestPayload !== undefined ? { redactedPayload: latestPayload } : {}),
    findings,
    findingCount: findings.length,
    provider: resolvedProvider || null,
  };
}

export async function runCliAction<TAction extends CliActionName>(
  action: TAction,
  args?: CliActionArgs<TAction>,
  opts?: CliRunOptions,
): Promise<CliActionResult<TAction>>;
export async function runCliAction(
  action: string,
  args?: Record<string, unknown>,
  opts?: CliRunOptions,
): Promise<CliActionResultUnion>;
export async function runCliAction(
  action: string,
  rawArgs: WorkspaceScopedArgs & Record<string, unknown> = {},
  { env = process.env, cwd = process.cwd() }: CliRunOptions = {},
): Promise<CliActionResultUnion> {
  const workspaceRoot: string = rawArgs.workspace || rawArgs.workspaceRoot || cwd;

  switch (action) {
    case 'catalog.discover': {
      const client = createCatalogClient({ env });
      return client.discoverCatalogs();
    }

    case 'search': {
      const args = rawArgs as SearchActionArgs;
      const client = createCatalogClient({ env });
      return client.searchFramework({
        q: args.q || args.query || '',
        kind: args.kind || null,
        cardinality: args.cardinality || null,
        transport: args.transport || null,
        lang: args.lang || null,
        feature: args.feature || null,
        tag: args.tag || null,
        trust: args.trust || null,
        status: args.status || null,
        namespace: args.namespace || null,
        sourceDomain: args.sourceDomain || null,
        maxTokens: args.maxTokens ? Number(args.maxTokens) : null,
        limit: args.limit ? Number(args.limit) : 10,
        offset: args.offset ? Number(args.offset) : null,
      });
    }

    case 'schemas.list': {
      const client = createCatalogClient({ env });
      return client.listIndexSection('schemas');
    }

    case 'schemas.get': {
      const args = rawArgs as IdActionArgs;
      if (!args.id) throw new Error('Missing schema id');
      const client = createCatalogClient({ env });
      return client.getSchema(args.id);
    }

    case 'patterns.list': {
      const client = createCatalogClient({ env });
      return client.listIndexSection('patterns');
    }

    case 'patterns.get': {
      const args = rawArgs as IdActionArgs;
      if (!args.id) throw new Error('Missing pattern id');
      const client = createCatalogClient({ env });
      return client.getPattern(args.id);
    }

    case 'templates.list': {
      const client = createCatalogClient({ env });
      return client.listIndexSection('templates');
    }

    case 'templates.get': {
      const args = rawArgs as IdActionArgs;
      if (!args.id) throw new Error('Missing template id');
      const client = createCatalogClient({ env });
      return client.getTemplate(args.id);
    }

    case 'baseObjects.list': {
      const client = createCatalogClient({ env });
      return client.listIndexSection('base-objects');
    }

    case 'baseObjects.get': {
      const args = rawArgs as BaseObjectGetArgs;
      if (!args.id) throw new Error('Missing base object id');
      const client = createCatalogClient({ env });
      return client.getBaseObject(args.id, { lang: args.lang || null, fields: args.fields || null });
    }

    case 'contract.resolve': {
      const args = rawArgs as ContractTargetArgs;
      const target = args.id || args.contract || args.uri;
      if (!target) throw new Error('Missing contract id or URI');
      return resolveContractUri(target, { version: args.version || null, range: args.range || null, env, cwd });
    }

    case 'contract.get': {
      const args = rawArgs as ContractGetArgs;
      const target = args.id || args.contract || args.uri;
      if (!target) throw new Error('Missing contract id or URI');
      const client = createCatalogClient({ env });
      return client.getContract(target, {
        version: args.version || null,
        range: args.range || null,
        fields: args.fields || null,
        cwd,
      });
    }

    case 'contract.versions': {
      const args = rawArgs as ContractTargetArgs;
      const target = args.id || args.contract || args.uri;
      if (!target) throw new Error('Missing contract id or URI');
      const client = createCatalogClient({ env });
      return client.getContractVersions(target, { cwd });
    }

    case 'contract.init': {
      const args = rawArgs as ContractInitArgs;
      if (!args.contract) throw new Error('Missing contract id');
      return initContractScaffold({
        contractId: args.contract,
        version: args.version || null,
        name: args.name || null,
        cardinality: (args.cardinality || 'singleton') as Cardinality,
        failMode: (args.failMode || args.fail_mode || null) as FailMode | null,
        summary: args.summary || '',
        dir: args.dir || cwd,
      });
    }

    case 'contract.lint': {
      const args = rawArgs as ContractLintArgs;
      if (args.contractObj) {
        return lintContract({ contract: args.contractObj, tck: args.tckObj || null });
      }
      const target = args.path || args.dir || args.target;
      if (!target) throw new Error('Missing contract directory, file path, or URI');
      if (fs.existsSync(path.resolve(cwd, target))) {
        const loaded = loadContractDir(path.resolve(cwd, target));
        return lintContract(loaded);
      }
      return validateContractArtifact(target, { version: args.version || null, env, cwd });
    }

    case 'contract.validate': {
      const args = rawArgs as ContractValidateArgs;
      const target = args.target || args.path || args.dir || args.contract || args.uri;
      if (!target) throw new Error('Missing contract id, path, or URI to validate');
      return validateContractArtifact(target, { version: args.version || null, env, cwd });
    }

    case 'contract.installLocal': {
      const args = rawArgs as ContractInstallLocalArgs;
      const target = args.dir || args.path;
      if (!target) throw new Error('Missing contract directory or file path');
      return installLocalContract(path.resolve(cwd, target), {
        scope: (args.scope || 'user') as 'user' | 'workspace',
        workspaceRoot,
        env,
      });
    }

    case 'contract.diff': {
      const args = rawArgs as ContractDiffArgs;
      if (!args.oldPath || !args.newPath) throw new Error('Both oldPath and newPath are required');
      const loadSide = async (ref: string): Promise<ContractSpecification | null> => {
        const abs = path.resolve(cwd, ref);
        if (fs.existsSync(abs)) return loadContractDir(abs).contract;
        const res = await fetchContractFromUri(ref, { env, cwd });
        if (!res.ok || !res.contract) throw new Error(`Failed to resolve contract "${ref}": ${res.error}`);
        return res.contract;
      };
      const [oldContract, newContract] = await Promise.all([loadSide(args.oldPath), loadSide(args.newPath)]);
      return diffContracts(oldContract, newContract);
    }

    case 'contract.publish': {
      const args = rawArgs as ContractPublishArgs;
      const target = args.dir || args.path;
      if (!target) throw new Error('Missing contract directory path');
      return publishContract({
        dir: path.resolve(cwd, target),
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || args.token_env || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'validate.descriptor': {
      const args = rawArgs as ValidateDescriptorArgs;
      const target = args.descriptorObj || args.file || args.path;
      if (!target) throw new Error('Missing provider descriptor file path or JSON');
      return validateProviderDescriptor(target, {
        checkContract: args.checkContract !== false,
        env,
        cwd,
      });
    }

    case 'validate.capabilities': {
      const args = rawArgs as ValidateCapabilitiesArgs;
      const target = args.path || args.dir || args.file || cwd;
      return validateCapabilitiesManifest(target, {
        checkContracts: args.checkContracts !== false,
        env,
        cwd,
      });
    }

    case 'validate.envelope': {
      const args = rawArgs as ValidateEnvelopeArgs;
      const target = args.envelopeObj || args.file || args.path;
      if (!target) throw new Error('Missing envelope file path or JSON');
      return validateWireOrEventEnvelope(target, {
        kind: args.kind || 'auto',
        contract: args.contract || null,
        op: args.op || null,
        env,
        cwd,
      });
    }

    case 'validate.bindings': {
      const args = rawArgs as ValidateBindingsArgs;
      return validateBindingsFile(args.file || args.path || null, {
        scope: (args.scope || 'auto') as 'auto' | 'user' | 'workspace',
        workspaceRoot,
        env,
      });
    }

    case 'validate.plugin': {
      const args = rawArgs as ValidatePluginArgs;
      const target = args.dir || args.path || cwd;
      return validatePluginRepo(target, {
        runTck: Boolean(args.runTck || args.run_tck),
        env,
        cwd,
      });
    }

    case 'semver.check': {
      const args = rawArgs as SemverCheckArgs;
      const version = String(args.version || '').trim();
      const range = args.range ? String(args.range).trim() : null;
      const channel = args.channel ? String(args.channel).trim() : null;
      const validVersion = isValidSemver(version);
      const validRange = range ? isValidSemverRange(range) : null;
      const satisfies =
        validVersion && validRange && range
          ? satisfiesSemver(version, range, { includePrerelease: Boolean(args.includePrerelease) })
          : null;
      const channelMatch = validVersion && channel ? contractVersionMatchesChannel(channel, version) : null;
      const compareTo = args.compareTo && validVersion && isValidSemver(args.compareTo) ? compareSemver(version, args.compareTo) : null;
      const parsedRef = args.ref ? parseContractRef(args.ref) : null;
      return {
        ok: validVersion && (range ? Boolean(validRange) : true),
        version,
        validVersion,
        epoch: validVersion ? semverEpoch(version) : null,
        range,
        validRange,
        satisfies,
        channel,
        channelMatch,
        compareTo: args.compareTo ? { other: args.compareTo, result: compareTo } : null,
        parsedRef,
      };
    }

    case 'federate.register': {
      const args = rawArgs as FederateRegisterArgs;
      const wellKnownUrl = args.wellKnownUrl || args.url;
      if (!wellKnownUrl) throw new Error('Missing wellKnownUrl');
      return registerFederatedDomain({
        wellKnownUrl,
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || args.token_env || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'feed': {
      const args = rawArgs as FeedArgs;
      return fetchRegistryFeed({ registryUrl: args.registry || null, env });
    }

    case 'construct.plan': {
      const args = rawArgs as ConstructPlanArgs;
      if (!args.contract) throw new Error('Missing contract id or URI');
      return planPluginConstruction({
        contractId: args.contract,
        version: args.version || null,
        role: args.role || 'provider',
        pluginName: args.pluginName || args.plugin_name || null,
        providerId: args.providerId || args.provider_id || null,
        lang: args.lang || 'esm',
        transport: args.transport || 'exec',
        features: Array.isArray(args.features) ? args.features : null,
        env,
        cwd,
      });
    }

    case 'providers.list': {
      const args = rawArgs as ProvidersListArgs;
      const providers = listProviders(args.contract || null, { env });
      const contracts = listRegisteredContracts({ env });
      const userBindings = readUserBindings({ env });
      const wsBindings = readWorkspaceBindings(workspaceRoot);
      return {
        ok: true,
        spiHome: resolveSpiHome(env),
        contracts,
        count: providers.length,
        providers: providers.map((p) => ({
          contract: p.contract,
          contractVersion: resolveProviderContractVersion(p.descriptor),
          id: p.id,
          name: p.descriptor.name,
          version: p.descriptor.version,
          transport: p.descriptor.transport,
          priority: p.descriptor.priority,
          stage: p.descriptor.stage,
          enabled: p.descriptor.enabled,
          features: p.descriptor.features || [],
          health: p.health,
          permissions: p.permissions,
          file: p.file,
        })),
        bindings: {
          user: userBindings.contracts,
          workspace: wsBindings?.bindings || {},
        },
      };
    }

    case 'providers.register': {
      const args = rawArgs as ProvidersRegisterArgs;
      if (!args.descriptor) throw new Error('Missing provider descriptor');
      return registerProvider(args.descriptor, { env });
    }

    case 'providers.unregister': {
      const args = rawArgs as ProvidersUnregisterArgs;
      if (!args.contract || !args.provider) throw new Error('Missing contract or provider id');
      return unregisterProvider(args.contract, args.provider, { env });
    }

    case 'providers.syncPlugin': {
      const args = rawArgs as ProvidersSyncPluginArgs;
      const rawTarget = args.dir || args.path || workspaceRoot || cwd;
      const absTarget = path.resolve(cwd, rawTarget);
      const isFile = fs.existsSync(absTarget) && fs.statSync(absTarget).isFile();
      const pluginDir = isFile ? path.dirname(absTarget) : absTarget;
      const capabilitiesFile = isFile ? absTarget : path.join(pluginDir, 'capabilities.json');
      const dryRun = Boolean(args.dryRun || args.dry_run);

      const capVal = await validateCapabilitiesManifest(capabilitiesFile, {
        checkContracts: false,
        env,
        cwd: pluginDir,
      });
      const manifest = readJsonSafe<CapabilitiesManifest | null>(capabilitiesFile, null);
      if (!capVal.ok || !manifest) {
        return {
          ok: false,
          pluginDir,
          capabilitiesFile,
          plugin: capVal.plugin,
          version: capVal.version,
          dryRun,
          synced: [],
          skipped: [],
          pruned: [],
          errors: capVal.errors,
          warnings: capVal.warnings,
        };
      }

      const errors: string[] = [...capVal.errors];
      const warnings: string[] = [...capVal.warnings];
      const synced: SyncedProviderItem[] = [];
      const skipped: string[] = [];
      const pruned: string[] = [];
      const syncedKeys = new Set<string>();

      for (const entry of manifest.provides ?? []) {
        let baseDesc: ProviderDescriptor | null = null;
        if (entry.descriptorFile) {
          const descPath = path.resolve(pluginDir, entry.descriptorFile);
          const loaded = readJsonSafe<ProviderDescriptor | null>(descPath, null);
          if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
            errors.push(`Unreadable descriptorFile for ${entry.contract}/${entry.id}: ${descPath}`);
            continue;
          }
          baseDesc = loaded;
        } else if (entry.entrypoint) {
          const absEntry = path.resolve(pluginDir, entry.entrypoint);
          const ext = path.extname(absEntry).toLowerCase();
          const isNodeScript = ext === '.js' || ext === '.mjs' || ext === '.mts' || ext === '.cjs';
          const execCfg: ExecTransportConfig = isNodeScript
            ? {
                ...(entry.exec ?? {}),
                command: process.execPath,
                args: [absEntry, ...(entry.args ?? [])],
              }
            : {
                ...(entry.exec ?? {}),
                command: absEntry,
                ...(entry.args ? { args: [...entry.args] } : {}),
              };
          baseDesc = {
            spiVersion: manifest.spiVersion || SPI_VERSION,
            contract: entry.contract,
            id: entry.id,
            transport: entry.transport ?? 'exec',
            exec: execCfg,
            health: entry.health ?? { mode: 'file-exists', path: absEntry },
          };
        } else if (entry.exec || entry.state || entry.ipc || entry.static) {
          const inferredTransport =
            entry.transport ?? (entry.exec ? 'exec' : entry.state ? 'state' : entry.ipc ? 'ipc' : 'static');
          baseDesc = {
            spiVersion: manifest.spiVersion || SPI_VERSION,
            contract: entry.contract,
            id: entry.id,
            transport: inferredTransport,
            ...(entry.static ? { static: entry.static } : {}),
            ...(entry.state ? { state: entry.state } : {}),
            ...(entry.exec ? { exec: entry.exec } : {}),
            ...(entry.ipc ? { ipc: entry.ipc } : {}),
            ...(entry.health ? { health: entry.health } : {}),
          };
        } else {
          skipped.push(`${entry.contract}/${entry.id}`);
          continue;
        }

        const existingMeta =
          baseDesc.metadata && typeof baseDesc.metadata === 'object' && !Array.isArray(baseDesc.metadata)
            ? baseDesc.metadata
            : {};

        const descriptor: ProviderDescriptor = {
          ...baseDesc,
          spiVersion: baseDesc.spiVersion ?? manifest.spiVersion ?? SPI_VERSION,
          contract: entry.contract || baseDesc.contract,
          ...(entry.contractVersion !== undefined
            ? { contractVersion: entry.contractVersion }
            : baseDesc.contractVersion !== undefined
              ? { contractVersion: baseDesc.contractVersion }
              : {}),
          ...(entry.contractUri !== undefined
            ? { contractUri: entry.contractUri }
            : baseDesc.contractUri !== undefined
              ? { contractUri: baseDesc.contractUri }
              : {}),
          id: entry.id || baseDesc.id,
          ...(entry.name !== undefined
            ? { name: entry.name }
            : baseDesc.name !== undefined
              ? { name: baseDesc.name }
              : {}),
          version: baseDesc.version ?? manifest.version,
          ...(entry.enabled !== undefined
            ? { enabled: entry.enabled }
            : baseDesc.enabled !== undefined
              ? { enabled: baseDesc.enabled }
              : {}),
          ...(entry.priority !== undefined
            ? { priority: entry.priority }
            : baseDesc.priority !== undefined
              ? { priority: baseDesc.priority }
              : {}),
          ...(entry.stage !== undefined
            ? { stage: entry.stage }
            : baseDesc.stage !== undefined
              ? { stage: baseDesc.stage }
              : {}),
          ...(entry.features !== undefined
            ? { features: [...entry.features] }
            : baseDesc.features !== undefined
              ? { features: [...baseDesc.features] }
              : {}),
          ...(entry.transport !== undefined ? { transport: entry.transport } : {}),
          ...(entry.opRouting !== undefined
            ? { opRouting: entry.opRouting }
            : baseDesc.opRouting !== undefined
              ? { opRouting: baseDesc.opRouting }
              : {}),
          ...(entry.health !== undefined
            ? { health: entry.health }
            : baseDesc.health !== undefined
              ? { health: baseDesc.health }
              : {}),
          ...(entry.static !== undefined && baseDesc.static === undefined ? { static: entry.static } : {}),
          ...(entry.state !== undefined && baseDesc.state === undefined ? { state: entry.state } : {}),
          ...(entry.exec !== undefined && baseDesc.exec === undefined ? { exec: entry.exec } : {}),
          ...(entry.ipc !== undefined && baseDesc.ipc === undefined ? { ipc: entry.ipc } : {}),
          metadata: {
            ...existingMeta,
            plugin: manifest.plugin,
            pluginVersion: manifest.version,
            syncedFromCapabilities: true,
          },
        };

        let registeredFile: string | null = null;
        if (!dryRun) {
          const reg = registerProvider(descriptor, { env });
          registeredFile = reg.file;
        }
        const key = `${descriptor.contract}/${descriptor.id}`;
        syncedKeys.add(key);
        synced.push({
          contract: descriptor.contract,
          id: descriptor.id,
          transport: descriptor.transport,
          file: registeredFile,
          descriptor,
        });
      }

      if (args.prune === true) {
        const allRegistered = listProviders(null, { env });
        for (const p of allRegistered) {
          const meta = p.descriptor.metadata;
          if (
            meta &&
            typeof meta === 'object' &&
            meta.plugin === manifest.plugin &&
            meta.syncedFromCapabilities === true
          ) {
            const key = `${p.contract}/${p.id}`;
            if (!syncedKeys.has(key)) {
              if (!dryRun) {
                unregisterProvider(p.contract, p.id, { env });
              }
              pruned.push(key);
            }
          }
        }
      }

      return {
        ok: errors.length === 0,
        pluginDir,
        capabilitiesFile,
        plugin: manifest.plugin,
        version: manifest.version,
        dryRun,
        synced,
        skipped,
        pruned,
        errors,
        warnings,
      };
    }

    case 'explain': {
      const args = rawArgs as ExplainArgs;
      const rawLockMode = args.lockfileMode ?? args.lockfile_mode;
      const lockfileMode =
        rawLockMode === 'strict' || rawLockMode === 'warn' || rawLockMode === 'off' ? rawLockMode : undefined;
      const lockfilePath = args.lockfilePath ?? args.lockfile_path ?? undefined;
      const container = createSpiContainer({ env, workspaceRoot, lockfileMode, lockfilePath });
      if (args.contract) {
        const ref = parseContractRef(args.contract);
        const channel = ref ? ref.contract : args.contract;
        const contractRange = args.contractRange || args.contract_range || args.range || ref?.contractRange || null;
        return container.explain(channel, {
          cardinality: (args.cardinality || 'singleton') as Cardinality,
          requiredFeatures: Array.isArray(args.requiredFeatures) ? args.requiredFeatures : [],
          contractRange,
          includePrerelease: Boolean(args.includePrerelease || args.include_prerelease),
        });
      }
      const contracts = listRegisteredContracts({ env });
      const traces = contracts.map((cid) => container.explain(cid));
      return { ok: true, spiHome: resolveSpiHome(env), workspaceRoot, traces };
    }

    case 'bind': {
      const args = rawArgs as BindArgs;
      if (!args.contract) throw new Error('Missing contract id');
      const ref = parseContractRef(args.contract);
      const channel = ref ? ref.contract : args.contract;
      return bindContract(channel, {
        provider: args.provider ?? null,
        contractRange: args.contractRange ?? args.contract_range ?? args.range ?? ref?.contractRange ?? null,
        order: args.order ?? null,
        disabled: args.disabled ?? null,
        mode: (args.mode ?? null) as Cardinality | null,
        failMode: (args.failMode ?? args.fail_mode ?? null) as FailMode | null,
        scope: (args.scope || 'user') as 'user' | 'workspace',
        workspaceRoot,
        env,
      });
    }

    case 'verify': {
      const args = rawArgs as VerifyArgs;
      if (!args.contract) throw new Error('Missing contract id or URI');
      const runComposition =
        args.runComposition !== undefined
          ? args.runComposition
          : args.run_composition !== undefined
            ? args.run_composition
            : true;
      return runTckVerification({
        contractId: args.contract,
        contractVersion: args.contractVersion || args.contract_version || null,
        providerId: args.provider || null,
        descriptorPath: args.descriptorPath || args.descriptor_path || null,
        strictNegative: Boolean(args.strictNegative || args.strict_negative),
        runComposition,
        env,
        workspaceRoot,
      });
    }

    case 'invoke': {
      const args = rawArgs as InvokeArgs;
      if (!args.contract) throw new Error('Missing contract id or URI');
      if (!args.op) throw new Error('Missing operation name (op)');
      const rawContract = String(args.contract).trim();
      const op = String(args.op).trim();
      const params: Record<string, unknown> =
        args.params && typeof args.params === 'object' && !Array.isArray(args.params)
          ? args.params
          : {};

      const ref = parseContractRef(rawContract);
      let channel = ref ? ref.contract : rawContract;
      const contractRange: string | null = args.contractRange ?? args.contract_range ?? args.range ?? ref?.contractRange ?? null;
      const validateOutput = args.validateOutput !== false && args.validate_output !== false;

      // Best-effort authoritative Contract URI fetch for auto-cardinality + schema validation
      let contractSpec: ContractSpecification | null = args.prefetchedContractSpec ?? null;
      let resolvedContractUri: string | null = args.prefetchedContractUri ?? null;
      if (args.prefetchedContractSpec !== undefined) {
        if (contractSpec?.id) channel = contractSpec.id;
      } else {
        const fetched = await fetchContractFromUri(rawContract, { range: contractRange, env, cwd });
        if (fetched.ok && fetched.contract) {
          contractSpec = fetched.contract;
          resolvedContractUri = fetched.meta?.resolvedUri || null;
          if (fetched.contract.id) channel = fetched.contract.id;
        }
      }

      const cardinality: Cardinality = (args.cardinality || contractSpec?.cardinality || 'singleton') as Cardinality;
      const requestedProvider = args.provider ? String(args.provider).trim() : 'auto';
      const hasMock = args.mockResult !== undefined && args.mockResult !== null;
      const started = Date.now();

      let execOk = false;
      let resolvedProvider: string | null = null;
      let resolvedVersion: string | null = null;
      let resolvedTransport: string | null = null;
      let resolvedTier: string = 'auto-priority';
      let output: unknown = null;
      let rawResult: Record<string, unknown> = {};
      let errorObj: SpiError | null = null;

      if (requestedProvider === 'mock' || requestedProvider === 'inline-mock') {
        if (!hasMock) {
          return {
            ok: false,
            contract: channel,
            op,
            provider: requestedProvider,
            error: { code: 'INVALID_PARAMS', message: 'Missing mockResult payload for inline mock provider' },
          };
        }
        const mockContainer = createSpiContainer({
          env,
          workspaceRoot,
          caller: 'harness-spi-playground@0.8.0',
        }).inject(channel, {
          id: 'inline-mock',
          contractVersion: contractSpec?.version || '1.0.0',
          features: contractSpec?.features?.optional?.includes('mentions') ? [op, 'mentions'] : [op],
          invoke: () => args.mockResult,
        });
        const out = await mockContainer.invokeSingleton(channel, op, params);
        execOk = out.ok;
        resolvedProvider = out.provider || 'inline-mock';
        resolvedVersion = out.contractVersion || contractSpec?.version || null;
        resolvedTransport = out.transport || 'injected';
        resolvedTier = out.tier;
        output = out.result ?? null;
        errorObj = out.error ?? null;
        rawResult = out as unknown as Record<string, unknown>;
      } else if (requestedProvider && requestedProvider !== 'auto' && requestedProvider !== 'builtin') {
        // Explicit swap to a specific registered provider WITHOUT mutating ~/.config/harness-spi/bindings.json!
        const all = listProviders(channel, { env });
        const target = all.find((p) => p.id === requestedProvider);
        if (!target) {
          return {
            ok: false,
            contract: channel,
            op,
            provider: requestedProvider,
            durationMs: Date.now() - started,
            error: {
              code: 'UNAVAILABLE',
              message: `Provider "${requestedProvider}" is not registered for "${channel}" (available: ${all.map((p) => p.id).join(', ') || 'none'})`,
            },
          };
        }
        const container = createSpiContainer({ env, workspaceRoot, caller: 'harness-spi-playground@0.7.1' });
        const out = await container.invokeDescriptor(target, op, params);
        execOk = out.ok;
        resolvedProvider = target.id;
        resolvedVersion = resolveProviderContractVersion(target.descriptor);
        resolvedTransport = out.transport || target.descriptor.transport;
        resolvedTier = 'explicit-swap';
        output = out.result ?? null;
        errorObj = out.error ?? null;
        rawResult = out as unknown as Record<string, unknown>;
      } else {
        const rawLockMode = args.lockfileMode ?? args.lockfile_mode;
        const lockfileMode =
          rawLockMode === 'strict' || rawLockMode === 'warn' || rawLockMode === 'off' ? rawLockMode : undefined;
        const lockfilePath = args.lockfilePath ?? args.lockfile_path ?? undefined;
        const container = createSpiContainer({ env, workspaceRoot, lockfileMode, lockfilePath });
        if (cardinality === 'collection') {
          const out = await container.invokeCollection(channel, op, params, { contractRange });
          execOk = out.ok;
          resolvedProvider = out.results.map((r) => r.provider).join(', ') || 'none';
          resolvedTransport = 'collection';
          resolvedTier = out.tier;
          output = { results: out.results, errors: out.errors };
          rawResult = out as unknown as Record<string, unknown>;
        } else if (cardinality === 'pipeline') {
          const isDlpContract = channel === 'dlp-sanitizer@0.1';
          const opPipelinePolicy = contractSpec?.operations?.[op]?.pipelinePolicy;
          const defaultPolicy =
            opPipelinePolicy ||
            (isDlpContract && op === 'redact-payload'
              ? 'dlp-redact-chain'
              : contractSpec?.pipelinePolicy || 'fail-fast-deny');
          const out = await container.invokePipeline(channel, op, params, {
            policy: args.policy || defaultPolicy,
            failMode: (args.failMode || contractSpec?.failMode || 'fail-closed') as FailMode,
            contractRange,
          });
          execOk = out.ok;
          resolvedProvider = out.disabled
            ? 'disabled'
            : out.provider || out.stages.map((s) => s.provider).join(' -> ') || 'pipeline';
          resolvedTransport = 'pipeline';
          resolvedTier = out.tier || 'auto-priority';
          if (!execOk) {
            output = null;
          } else if (isDlpContract && op === 'redact-payload') {
            output = synthesizeDlpRedactResult(out, params, resolvedProvider);
          } else if (isDlpContract && op === 'scan-payload') {
            output = synthesizeDlpScanResult(out, resolvedProvider);
          } else {
            output = out.verdict ?? out.result ?? { stages: out.stages };
          }
          errorObj = out.error ?? null;
          rawResult = out as unknown as Record<string, unknown>;
        } else {
          const out = await container.invokeSingleton(channel, op, params, {
            contractRange,
            failMode: (args.failMode || contractSpec?.failMode || 'fail-open') as FailMode,
            ...(hasMock
              ? {
                  fallback: () => args.mockResult,
                }
              : {}),
          });
          execOk = out.ok;
          resolvedProvider = out.provider;
          resolvedVersion = out.contractVersion ?? null;
          resolvedTransport = out.transport ?? null;
          resolvedTier = out.tier;
          output = out.result ?? null;
          errorObj = out.error ?? null;
          rawResult = out as unknown as Record<string, unknown>;
        }
      }

      const durationMs = Date.now() - started;

      // Validate both input params and output payload against the authoritative Contract URI schemas!
      let inputValidation: ValidationSectionOutcome | null = null;
      let outputValidation: ValidationSectionOutcome | null = null;
      if (validateOutput && contractSpec) {
        const reqVal = await validateWireOrEventEnvelope(
          { spi: SPI_VERSION, id: 'playground-req', contract: channel, ...(resolvedVersion ? { contractVersion: resolvedVersion } : {}), op, params },
          { kind: 'request', contract: rawContract, op, contractSpec, resolvedContractUri, env, cwd },
        );
        inputValidation = { ok: reqVal.ok, errors: reqVal.errors, warnings: reqVal.warnings };

        const isMergedCollection = cardinality === 'collection' && resolvedTransport === 'collection';
        if (execOk && !isMergedCollection) {
          const respVal = await validateWireOrEventEnvelope(
            { spi: SPI_VERSION, id: 'playground-res', ok: true, provider: resolvedProvider || 'unknown', result: output },
            { kind: 'response', contract: rawContract, op, contractSpec, resolvedContractUri, env, cwd },
          );
          outputValidation = { ok: respVal.ok, errors: respVal.errors, warnings: respVal.warnings };
        }
      }

      return {
        ok: execOk,
        contract: channel,
        resolvedContractUri,
        cardinality,
        op,
        params,
        requestedProvider,
        provider: resolvedProvider,
        contractVersion: resolvedVersion,
        transport: resolvedTransport,
        tier: resolvedTier,
        durationMs,
        output,
        error: errorObj,
        validation: {
          checked: Boolean(contractSpec && validateOutput),
          input: inputValidation,
          output: outputValidation,
        },
        raw: rawResult,
      };
    }

    case 'compare': {
      const args = rawArgs as CompareArgs;
      if (!args.contract) throw new Error('Missing contract id or URI');
      if (!args.op) throw new Error('Missing operation name (op)');
      const rawContract = String(args.contract).trim();
      const op = String(args.op).trim();
      const params: Record<string, unknown> =
        args.params && typeof args.params === 'object' && !Array.isArray(args.params)
          ? args.params
          : {};
      const ref = parseContractRef(rawContract);
      let channel = ref ? ref.contract : rawContract;
      const contractRange: string | null = args.contractRange ?? args.range ?? ref?.contractRange ?? null;
      const hasMock = args.mockResult !== undefined && args.mockResult !== null;

      let prefetchedContractSpec: ContractSpecification | null = null;
      let prefetchedContractUri: string | null = null;
      const fetched = await fetchContractFromUri(rawContract, { range: contractRange, env, cwd });
      if (fetched.ok && fetched.contract) {
        prefetchedContractSpec = fetched.contract;
        prefetchedContractUri = fetched.meta?.resolvedUri || null;
        if (fetched.contract.id) channel = fetched.contract.id;
      }

      let targets: string[] = Array.isArray(args.providers) && args.providers.length > 0
        ? args.providers.map((p: unknown) => String(p).trim()).filter(Boolean)
        : listProviders(channel, { env }).map((p) => p.id);

      if (hasMock && !targets.includes('inline-mock') && !targets.includes('mock')) {
        targets = [...targets, 'inline-mock'];
      }
      if (targets.length === 0) {
        return {
          ok: false,
          contract: channel,
          op,
          params,
          runs: [],
          summary: {
            total: 0,
            succeeded: 0,
            failed: 0,
            identicalOutputs: false,
            allSchemaValid: false,
            fastestProvider: null,
            fastestMs: null,
          },
          error: `No registered providers found for "${channel}" to compare. Register providers or supply --mock-json.`,
        };
      }

      const rawRuns: InvokeActionResult[] = await Promise.all(
        targets.map((pid) =>
          runCliAction(
            'invoke',
            {
              contract: rawContract,
              op,
              params,
              provider: pid,
              mockResult: pid === 'mock' || pid === 'inline-mock' ? args.mockResult : undefined,
              contractRange,
              validateOutput: args.validateOutput !== false,
              workspace: workspaceRoot,
              prefetchedContractSpec,
              prefetchedContractUri,
            },
            { env, cwd },
          ),
        ),
      );

      const baseline = rawRuns.find((r) => r.ok) || rawRuns[0];
      const runs: CompareProviderRun[] = rawRuns.map((r) => {
        const diff =
          baseline && r.ok && baseline.ok
            ? diffOutputValues(baseline.output, r.output)
            : { identical: false, added: [], removed: [], changed: [], matching: [] };
        return {
          provider: r.provider || r.requestedProvider || 'unknown',
          ok: Boolean(r.ok),
          contractVersion: r.contractVersion ?? null,
          transport: r.transport ?? null,
          tier: r.tier ?? null,
          durationMs: r.durationMs ?? 0,
          output: r.output ?? null,
          error: r.error ?? null,
          schemaValid: r.validation?.output ? r.validation.output.ok : null,
          schemaErrors: r.validation?.output?.errors || [],
          diffFromBaseline: diff,
        };
      });

      const succeeded = runs.filter((r) => r.ok);
      const fastest = [...succeeded].sort((a, b) => a.durationMs - b.durationMs)[0] || null;
      const identicalOutputs = succeeded.length > 1 ? succeeded.every((r) => r.diffFromBaseline.identical) : succeeded.length === 1;
      const allSchemaValid = succeeded.every((r) => r.schemaValid !== false);

      return {
        ok: succeeded.length > 0,
        contract: baseline?.contract || channel,
        resolvedContractUri: baseline?.resolvedContractUri || null,
        op,
        params,
        baselineProvider: baseline?.provider || baseline?.requestedProvider || null,
        runs,
        summary: {
          total: runs.length,
          succeeded: succeeded.length,
          failed: runs.length - succeeded.length,
          identicalOutputs,
          allSchemaValid,
          fastestProvider: fastest?.provider || null,
          fastestMs: fastest?.durationMs ?? null,
        },
      };
    }

    case 'events.test': {
      const args = rawArgs as EventsTestArgs;
      if (!args.contract) throw new Error('Missing contract id');
      const subs = listSubscriptions(args.contract, { env });
      const ev = createSpiEvent({
        contract: args.contract,
        type: args.type || 'instruction.changed',
        source: 'harness-spi-studio@0.8.0',
        subject: args.subject || null,
        data: args.data || { scope: 'global', harness: 'claude', synthetic: true },
      });
      const out = dispatchContractEvent(ev, { env, sync: true, ignoreCooldown: true });
      return { ...out, contract: args.contract, subscriptionCount: subs.length, event: ev };
    }

    case 'config.get': {
      const config = readSpiConfig({ env });
      return { ok: true, file: spiConfigPath(env), spiHome: resolveSpiHome(env), config };
    }

    case 'config.catalogAdd': {
      const args = rawArgs as ConfigCatalogAddArgs;
      if (!args.id || !args.source) throw new Error('Both --id and --source are required');
      const cfg = readSpiConfig({ env });
      const next = (cfg.catalogs || []).filter((c) => c.id !== args.id);
      next.push({
        id: String(args.id),
        source: String(args.source),
        priority: Number(args.priority ?? 200),
        enabled: true,
        ...(Array.isArray(args.domains) && args.domains.length > 0 ? { domains: args.domains } : {}),
        ...(Array.isArray(args.scopes) && args.scopes.length > 0 ? { scopes: args.scopes } : {}),
        ...(args.authTokenEnv ? { authTokenEnv: String(args.authTokenEnv) } : {}),
        verifyIntegrity: args.verifyIntegrity !== false,
      });
      const payload: SpiConfig = { ...cfg, spiVersion: SPI_VERSION, catalogs: next, updatedAt: new Date().toISOString() };
      writeJsonAtomic(spiConfigPath(env), payload);
      return { ok: true, file: spiConfigPath(env), config: payload };
    }

    case 'config.catalogRemove': {
      const args = rawArgs as ConfigCatalogRemoveArgs;
      if (!args.id) throw new Error('Missing catalog id');
      const cfg = readSpiConfig({ env });
      const prevLen = (cfg.catalogs || []).length;
      const next = (cfg.catalogs || []).filter((c) => c.id !== args.id);
      const payload: SpiConfig = { ...cfg, spiVersion: SPI_VERSION, catalogs: next, updatedAt: new Date().toISOString() };
      writeJsonAtomic(spiConfigPath(env), payload);
      return { ok: true, removed: prevLen - next.length, file: spiConfigPath(env), config: payload };
    }

    case 'config.mode': {
      const args = rawArgs as ConfigModeArgs;
      const valid: readonly CatalogMode[] = ['http-with-cache', 'http-only', 'local-only'];
      const mode = args.mode as CatalogMode;
      if (!valid.includes(mode)) throw new Error(`Invalid catalogMode "${String(args.mode)}" (valid: ${valid.join(', ')})`);
      const cfg = readSpiConfig({ env });
      const payload: SpiConfig = { ...cfg, spiVersion: SPI_VERSION, catalogMode: mode, updatedAt: new Date().toISOString() };
      writeJsonAtomic(spiConfigPath(env), payload);
      return { ok: true, file: spiConfigPath(env), catalogMode: mode };
    }

    case 'config.cacheClear': {
      const cacheDir = spiCacheDir(env);
      const existed = fs.existsSync(cacheDir);
      if (existed) fs.rmSync(cacheDir, { recursive: true, force: true });
      return { ok: true, cleared: existed, cacheDir };
    }

    case 'doctor': {
      const args = rawArgs as DoctorArgs;
      const home = resolveSpiHome(env);
      const providers = listProviders(null, { env });
      const issues: DoctorIssue[] = [];
      const pruned: string[] = [];

      for (const p of providers) {
        if (!p.permissions.ok) {
          issues.push({
            severity: 'error',
            kind: 'permissions',
            contract: p.contract,
            id: p.id,
            file: p.file,
            detail: p.permissions.reason,
          });
        }
        if (!p.health.ok) {
          issues.push({
            severity: 'warn',
            kind: 'stale-provider',
            contract: p.contract,
            id: p.id,
            file: p.file,
            detail: p.health.reason,
          });
          if (args.prune) {
            try {
              fs.unlinkSync(p.file);
              pruned.push(p.file);
            } catch {
              // ignore
            }
          }
        }
      }

      const runDir = spiRunDir(env);
      const sockets: DoctorSocketInfo[] = [];
      if (fs.existsSync(runDir)) {
        for (const ent of fs.readdirSync(runDir)) {
          if (ent.endsWith('.sock')) {
            const full = path.join(runDir, ent);
            const perm = checkDescriptorPermissions(full);
            sockets.push({ file: full, permissions: perm });
          }
        }
      }

      const cacheDir = spiCacheDir(env);
      const cachedCatalogs = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];

      return {
        ok: issues.filter((i) => i.severity === 'error').length === 0,
        spiHome: home,
        providersChecked: providers.length,
        sockets,
        cachedCatalogs,
        issues,
        pruned,
      };
    }

    case 'codegen': {
      const args = rawArgs as CodegenArgs;
      const targetRef = args.contract || args.uri;
      if (!targetRef) throw new Error('Missing contract id or URI');
      const lang = (args.lang || 'ts').trim().toLowerCase();
      const outDir = path.resolve(cwd, args.out || path.join('generated', targetRef.replace(/[^a-zA-Z0-9._@-]+/g, '_')));

      let contractSpec: ContractSpecification | null = null;
      let tckSuite: TckSuite | null = null;
      let resolvedContractUri: string | null = null;

      const localCandidate = path.resolve(cwd, targetRef);
      if (fs.existsSync(localCandidate)) {
        const loaded = loadContractDir(localCandidate);
        contractSpec = loaded.contract;
        tckSuite = loaded.tck;
        resolvedContractUri = `file://${localCandidate}`;
      } else {
        const fetched = await fetchContractFromUri(targetRef, {
          version: args.version || null,
          range: args.range || null,
          env,
          cwd,
        });
        if (!fetched.ok || !fetched.contract) {
          return {
            ok: false,
            lang,
            error: fetched.error || `Failed to resolve contract "${targetRef}"`,
          };
        }
        contractSpec = fetched.contract;
        resolvedContractUri = fetched.meta?.resolvedUri || null;
        const client = createCatalogClient({ env });
        const tckRes = await client.getTckSuite(targetRef, { version: contractSpec.version, cwd });
        if (tckRes.ok && tckRes.suite) {
          tckSuite = tckRes.suite;
        }
      }

      if (!contractSpec) {
        return { ok: false, lang, error: `Unreadable contract "${targetRef}"` };
      }

      const profile = new SpiCodegenProfile();
      const bundle = profile.generateForTarget(contractSpec, tckSuite, lang, {
        packageName: args.packageName || args.package_name || undefined,
        providerId: args.providerId || args.provider_id || undefined,
        pluginName: args.pluginName || args.plugin_name || undefined,
        transport: args.transport,
      });

      fs.mkdirSync(outDir, { recursive: true });
      const writtenFiles: string[] = [];
      const allFiles = args.spi === false ? bundle.coreBundle.files : [...bundle.coreBundle.files, ...bundle.spiFiles];
      for (const f of allFiles) {
        const dest = path.resolve(outDir, f.path);
        if (!dest.startsWith(outDir + path.sep) && dest !== outDir) {
          throw new Error(`Refusing path traversal output "${f.path}"`);
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, f.content, 'utf8');
        writtenFiles.push(dest);
      }

      return {
        ok: true,
        contract: bundle.contractId,
        contractVersion: bundle.contractVersion,
        resolvedContractUri,
        lang: bundle.coreBundle.targetId,
        outDir,
        files: writtenFiles,
        diagnostics: bundle.ir.diagnostics,
      };
    }

    case 'codegen.addTarget': {
      const args = rawArgs as CodegenAddTargetArgs;
      if (!args.lang) throw new Error('Missing --lang <target>');
      const outDir = path.resolve(cwd, args.out || path.join('lib', 'codegen-core', 'targets'));
      return scaffoldLanguageTarget({ lang: args.lang, outDir });
    }

    case 'codegen.verifyTarget': {
      const args = rawArgs as CodegenVerifyTargetArgs;
      if (!args.lang) throw new Error('Missing --lang <target>');
      return verifyLanguageTarget({
        lang: args.lang,
        outDir: args.out ? path.resolve(cwd, args.out) : null,
        env,
        workspaceRoot,
      });
    }

    case 'registry.init': {
      const args = rawArgs as RegistryInitArgs;
      if (!args.domain) throw new Error('Missing --domain <domain.tld>');
      return initRegistryScaffold({
        dir: args.dir ? path.resolve(cwd, args.dir) : cwd,
        domain: args.domain,
        registryId: args.registryId,
        name: args.name,
        baseUrl: args.baseUrl,
        includeProviders: args.includeProviders,
      });
    }

    case 'registry.build': {
      const args = rawArgs as RegistryBuildArgs;
      const sourceDir = path.resolve(cwd, args.dir || '.');
      let signingKey: RegistrySigningKeyConfig | null = null;
      if (args.signKeyPath) {
        const rawKey = JSON.parse(fs.readFileSync(path.resolve(cwd, args.signKeyPath), 'utf8')) as RegistrySigningKeyConfig;
        signingKey = rawKey;
      } else if (args.sign) {
        const kp = generateRegistryKeypair(args.kid || undefined);
        signingKey = { kid: kp.kid, privateKeyPem: kp.privateKeyPem, publicKeyPem: kp.publicKeyPem };
      }
      return buildStaticRegistry({
        dir: sourceDir,
        ...(args.outDir || args.out ? { outDir: path.resolve(cwd, args.outDir || args.out!) } : {}),
        signingKey,
        domain: args.domain,
        registryId: args.registryId,
        name: args.name,
        baseUrl: args.baseUrl,
        catalogVersion: args.catalogVersion,
        trust: args.trust,
      });
    }

    case 'registry.validate': {
      const args = rawArgs as RegistryValidateArgs;
      return validateStaticRegistry(path.resolve(cwd, args.dir || '.'));
    }

    case 'registry.exportWorker': {
      const args = rawArgs as RegistryExportWorkerArgs;
      return exportWorkerTemplate({
        outDir: path.resolve(cwd, args.outDir || args.out || 'worker-registry'),
        domain: args.domain,
        registryId: args.registryId,
        name: args.name,
        baseUrl: args.baseUrl,
      });
    }

    case 'contract.deprecate': {
      const args = rawArgs as ContractDeprecateArgs;
      if (!args.contract) throw new Error('Missing contract id');
      return deprecateContract({
        contractId: args.contract,
        reason: args.reason,
        replacementId: args.replacementId,
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'contract.yank': {
      const args = rawArgs as ContractYankArgs;
      if (!args.contract || !args.version) throw new Error('Both contract id and version are required');
      return yankContractVersion({
        contractId: args.contract,
        version: args.version,
        reason: args.reason,
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'contract.delete': {
      const args = rawArgs as ContractDeleteArgs;
      if (!args.contract) throw new Error('Missing contract id');
      return deleteContract({
        contractId: args.contract,
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'federate.unregister': {
      const args = rawArgs as FederateDomainArgs;
      if (!args.domain) throw new Error('Missing domain');
      return unregisterFederatedDomain({
        domain: args.domain,
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'federate.sync': {
      const args = rawArgs as FederateDomainArgs;
      if (!args.domain) throw new Error('Missing domain');
      return syncFederatedDomain({
        domain: args.domain,
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'auth.register': {
      const args = rawArgs as AuthRegisterArgs;
      if (!args.handle) throw new Error('Missing handle');
      const ghEnv = args.githubTokenEnv || 'GITHUB_TOKEN';
      const githubToken = args.githubToken || (env[ghEnv] ? String(env[ghEnv]).trim() : null);
      return registerPublisher({
        handle: args.handle,
        githubToken,
        oidcJwt: args.oidcJwt || null,
        label: args.label,
        noSave: args.noSave,
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'auth.domainChallenge': {
      const args = rawArgs as AuthDomainChallengeArgs;
      if (!args.domain) throw new Error('Missing domain');
      return requestDomainChallenge({
        domain: args.domain,
        challengeType: (args.method as DomainChallengeType) || 'well-known',
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'auth.domainVerify': {
      const args = rawArgs as AuthDomainVerifyArgs;
      if (!args.domain) throw new Error('Missing domain');
      return verifyDomainChallenge({
        domain: args.domain,
        challengeId: args.challengeId,
        challengeType: (args.method as DomainChallengeType) || undefined,
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'auth.tokenCreate': {
      const args = rawArgs as AuthTokenCreateArgs;
      return createPublisherToken({
        label: args.label,
        scopes: args.scopes,
        expiresInDays: args.expiresInDays,
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'auth.tokenList': {
      const args = rawArgs as AuthTokenListArgs;
      return listPublisherTokens({
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'auth.tokenRevoke': {
      const args = rawArgs as AuthTokenRevokeArgs;
      if (!args.tokenId) throw new Error('Missing tokenId');
      return revokePublisherToken({
        tokenId: args.tokenId,
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'providers.directory': {
      const args = rawArgs as ProvidersDirectoryArgs;
      if (args.registry || args.providerId || args.tckPassed !== undefined) {
        return fetchRegistryProviders({
          contract: args.contract ?? null,
          trust: args.trust ?? null,
          providerId: args.providerId ?? null,
          tckPassed: args.tckPassed ?? null,
          registryUrl: args.registry || null,
          env,
        });
      }
      const client = createCatalogClient({ env });
      return client.listProviders({
        contract: args.contract ?? undefined,
        trust: args.trust ?? undefined,
      });
    }

    case 'providers.attest': {
      const args = rawArgs as ProvidersAttestArgs;
      if (!args.providerId || !args.contractId || !args.contractVersion) {
        throw new Error('providerId, contractId, and contractVersion are required');
      }
      return publishProviderAttestation({
        attestation: {
          providerId: args.providerId,
          contractId: args.contractId,
          contractVersion: args.contractVersion,
          pluginName: args.pluginName,
          pluginVersion: args.pluginVersion,
          repositoryUrl: args.repositoryUrl,
          marketplace: args.marketplace,
          tckPassed: Boolean(args.tckPassed),
          tckChecksPassed: args.tckChecksPassed,
          tckChecksTotal: args.tckChecksTotal,
          tckSha256: args.tckSha256,
          summary: args.summary,
        },
        registryUrl: args.registry || null,
        tokenEnv: args.tokenEnv || 'HARNESS_SPI_TOKEN',
        env,
      });
    }

    case 'lock.generate': {
      const args = rawArgs as LockGenerateArgs;
      return generateLockfile({
        workspaceRoot,
        contracts: args.contracts,
        env,
        lockfileName: args.lockfileName,
        includeProviders: Boolean(args.includeProviders || args.include_providers),
      });
    }

    case 'lock.verify': {
      const args = rawArgs as LockVerifyArgs;
      return verifyLockfile({
        workspaceRoot,
        env,
        lockfileName: args.lockfileName,
      });
    }

    default:
      throw new Error(`Unknown harness-spi action: "${action}"`);
  }
}

interface ParsedCliArgs {
  readonly positional: string[];
  readonly flags: Record<string, string | boolean>;
}

export interface CliArgvExecOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface CliArgvExecutionOutcome {
  readonly kind: 'action' | 'help' | 'daemon';
  readonly ok: boolean;
  readonly exitCode: number;
  readonly result?: CliActionResultUnion;
  readonly text?: string;
}

export function parseCliFlags(argv: readonly string[]): ParsedCliArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

export function flagStr(flags: Record<string, string | boolean>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = flags[key];
    if (typeof val === 'string') return val;
  }
  return undefined;
}

function flagCsv(flags: Record<string, string | boolean>, key: string): string[] | null {
  const raw = flagStr(flags, key);
  return raw !== undefined ? raw.split(',').map((s) => s.trim()).filter(Boolean) : null;
}

function parseJsonFlag(raw: string, name: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON for --${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function cliUsage(): string {
  return `harness-spi — Contract-Bound SDK, URI Resolver, Validator, IoC Inspector & TCK Runner

Usage:
  harness-spi catalog discover [--json]
  harness-spi search <query> [--kind ...] [--cardinality ...] [--lang ...] [--transport ...] [--feature ...] [--tag ...] [--trust ...] [--status ...] [--namespace ...] [--source-domain ...] [--offset N] [--max-tokens N] [--limit N] [--json]
  harness-spi schemas list [--json]
  harness-spi schemas get <id> [--json]
  harness-spi patterns list [--json]
  harness-spi patterns get <id> [--json]
  harness-spi templates list [--json]
  harness-spi templates get <id> [--json]
  harness-spi base-objects list [--json]
  harness-spi base-objects get <id> [--lang ...] [--fields ...] [--json]
  harness-spi contract resolve <contract-id|uri> [--version <semver>] [--range <range>] [--json]
  harness-spi contract get <contract-id|uri> [--version <semver>] [--range <range>] [--fields ...] [--json]
  harness-spi contract versions <contract-id|uri> [--json]
  harness-spi contract init <contract-id> [--version <semver>] [--name ...] [--summary ...] [--cardinality singleton|collection|pipeline] [--fail-mode fail-open|fail-closed] [--dir <dir>] [--json]
  harness-spi contract lint <dir|file|uri> [--json]
  harness-spi contract validate <dir|file|contract-id|uri> [--version <semver>] [--json]
  harness-spi contract diff <old-path-or-uri> <new-path-or-uri> [--json]
  harness-spi contract install-local <dir|contract.json> [--scope user|workspace] [--workspace <dir>] [--json]
  harness-spi contract publish <dir> [--registry <url>] [--token-env HARNESS_SPI_TOKEN] [--json]
  harness-spi contract deprecate <contract-id> --reason <text> [--replacement <id>] [--registry <url>] [--token-env HARNESS_SPI_TOKEN] [--json]
  harness-spi contract yank <contract-id> <version> [--reason <text>] [--registry <url>] [--token-env HARNESS_SPI_TOKEN] [--json]
  harness-spi contract delete <contract-id> [--registry <url>] [--token-env HARNESS_SPI_TOKEN] [--json]
  harness-spi registry init --domain <domain.tld> [--dir <dir>] [--registry-id <id>] [--name <name>] [--base-url <url>] [--json]
  harness-spi registry build [dir] [--out <dir>] [--domain <domain.tld>] [--sign] [--sign-key <file>] [--kid <id>] [--json]
  harness-spi registry validate [dir] [--json]
  harness-spi registry export-worker [--out <dir>] [--domain <domain.tld>] [--registry-id <id>] [--name <name>] [--base-url <url>] [--json]
  harness-spi auth register <@handle> [--github-token-env GITHUB_TOKEN] [--oidc-jwt <jwt>] [--registry <url>] [--no-save] [--json]
  harness-spi auth domain-challenge <domain.tld> [--method well-known|dns-txt] [--registry <url>] [--token-env HARNESS_SPI_TOKEN] [--json]
  harness-spi auth domain-verify <domain.tld> [--challenge-id <id>] [--method well-known|dns-txt] [--registry <url>] [--token-env HARNESS_SPI_TOKEN] [--json]
  harness-spi auth token-create [--label <name>] [--scopes publish,deprecate] [--expires-in-days N] [--registry <url>] [--json]
  harness-spi auth token-list [--registry <url>] [--json]
  harness-spi auth token-revoke <token-id> [--registry <url>] [--json]
  harness-spi validate contract <target> [--version <semver>] [--json]
  harness-spi validate descriptor [file] [--json-input '<json>'] [--no-contract-check] [--json]
  harness-spi validate capabilities [file-or-dir] [--no-contract-check] [--json]
  harness-spi validate envelope [file] [--json-input '<json>'] [--kind auto|request|response|event] [--contract <id|uri>] [--op <op>] [--json]
  harness-spi validate bindings [file] [--scope auto|user|workspace] [--workspace <dir>] [--json]
  harness-spi validate plugin [dir] [--run-tck] [--json]
  harness-spi semver check <version> [range] [--channel <contract-id>] [--compare-to <semver>] [--ref <ref>] [--include-prerelease] [--json]
  harness-spi federate register <https://domain/.well-known/harness-spi.json> [--registry <url>] [--json]
  harness-spi federate sync <domain.tld> [--registry <url>] [--json]
  harness-spi federate unregister <domain.tld> [--registry <url>] [--json]
  harness-spi feed [--registry <url>] [--json]
  harness-spi lock generate [--contracts a,b] [--include-providers] [--workspace <dir>] [--file <name>] [--json]
  harness-spi lock verify [--workspace <dir>] [--file <name>] [--json]
  harness-spi construct plan --contract <id|uri> [--version <semver>] [--role provider|consumer|extension-contributor|pipeline-guard] [--plugin-name ...] [--provider-id ...] [--lang esm|ts|python|go|bash] [--transport static|state|exec|ipc|hybrid] [--features a,b] [--json]
  harness-spi codegen <contract-id|uri> [--lang ts|py|go|bridge] [--out <dir>] [--version <semver>] [--range <range>] [--package-name <name>] [--provider-id <id>] [--plugin-name <name>] [--transport exec|static|state|ipc|hybrid] [--no-spi] [--json]
  harness-spi codegen add-target <lang> [--out <dir>] [--json]
  harness-spi codegen verify-target <lang> [--out <dir>] [--json]
  harness-spi providers list [--contract <id>] [--workspace <dir>] [--json]
  harness-spi providers directory [--contract <id>] [--trust ...] [--provider-id <id>] [--tck-passed] [--registry <url>] [--json]
  harness-spi providers attest --provider-id <id> --contract-id <id> --contract-version <semver> [--tck-passed] [--plugin-name ...] [--plugin-version ...] [--registry <url>] [--json]
  harness-spi providers register --file <descriptor.json> [--json]
  harness-spi providers unregister <contract-id> <provider-id> [--json]
  harness-spi providers sync-plugin [dir] [--prune] [--dry-run] [--json]
  harness-spi explain [contract-id] [--range <semver-range>] [--include-prerelease] [--cardinality singleton|collection|pipeline] [--lockfile-mode off|warn|strict] [--lockfile <file>] [--workspace <dir>] [--json]
  harness-spi bind <contract-id> [provider-id|builtin|disabled|auto] [--range <semver-range>] [--order a,b] [--disabled a,b] [--mode ...] [--fail-mode ...] [--scope user|workspace] [--workspace <dir>] [--json]
  harness-spi invoke <contract-id|uri> <op> [--provider <id|auto|inline-mock>] [--params '<json>'] [--mock-json '<json>'] [--cardinality singleton|collection|pipeline] [--range <semver>] [--policy ...] [--fail-mode ...] [--lockfile-mode off|warn|strict] [--lockfile <file>] [--no-validate-output] [--workspace <dir>] [--json]
  harness-spi compare <contract-id|uri> <op> [--providers a,b,...] [--params '<json>'] [--mock-json '<json>'] [--range <semver>] [--no-validate-output] [--workspace <dir>] [--json]
  harness-spi verify <contract-id|uri> [provider-id] [--contract-version <semver>] [--descriptor <file>] [--strict-negative] [--no-composition] [--workspace <dir>] [--json]
  harness-spi events test <contract-id> [--type <event-type>] [--subject <path>] [--data '<json>'] [--json]
  harness-spi config get [--json]
  harness-spi config catalog-add --id <id> --source <url-or-file> [--priority N] [--domains a,b] [--scopes @org/*] [--auth-token-env ENV] [--json]
  harness-spi config catalog-remove <id> [--json]
  harness-spi config mode <http-with-cache|http-only|local-only> [--json]
  harness-spi config cache-clear [--json]
  harness-spi doctor [--prune] [--json]
  harness-spi serve [--port 4173] [--host 127.0.0.1] [--catalog-dir <dir>] [--writable] [--data-dir <dir>] [--admin-token-env HARNESS_SPI_ADMIN_TOKEN]
  harness-spi worker-stdio
  harness-spi mcp
`;
}

export async function executeCliArgv(
  argv: readonly string[],
  execOpts?: CliArgvExecOptions,
): Promise<CliArgvExecutionOutcome> {
  const cwd = execOpts?.cwd ?? process.cwd();
  const env = execOpts?.env ?? process.env;
  const runOpts: CliRunOptions = { env, cwd };

  const { positional, flags } = parseCliFlags(argv);
  const [cmd, sub, arg1, arg2] = positional;

  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    return { kind: 'help', ok: true, exitCode: 0, text: cliUsage() };
  }

  let res: CliActionResultUnion;
  if (cmd === 'catalog' && (sub === 'discover' || !sub)) {
    res = await runCliAction('catalog.discover', {}, runOpts);
  } else if (cmd === 'search') {
    res = await runCliAction(
      'search',
      {
        q: flagStr(flags, 'q') ?? positional.slice(1).join(' '),
        kind: flagStr(flags, 'kind'),
        cardinality: flagStr(flags, 'cardinality'),
        transport: flagStr(flags, 'transport'),
        lang: flagStr(flags, 'lang'),
        feature: flagStr(flags, 'feature'),
        tag: flagStr(flags, 'tag'),
        trust: flagStr(flags, 'trust'),
        status: flagStr(flags, 'status'),
        namespace: flagStr(flags, 'namespace'),
        sourceDomain: flagStr(flags, 'source-domain'),
        maxTokens: flagStr(flags, 'max-tokens'),
        limit: flagStr(flags, 'limit'),
        offset: flagStr(flags, 'offset'),
      },
      runOpts,
    );
  } else if (cmd === 'schemas' && (sub === 'list' || !sub)) {
    res = await runCliAction('schemas.list', {}, runOpts);
  } else if (cmd === 'schemas' && sub === 'get') {
    res = await runCliAction('schemas.get', { id: arg1 || flagStr(flags, 'id') }, runOpts);
  } else if (cmd === 'patterns' && (sub === 'list' || !sub)) {
    res = await runCliAction('patterns.list', {}, runOpts);
  } else if (cmd === 'patterns' && sub === 'get') {
    res = await runCliAction('patterns.get', { id: arg1 || flagStr(flags, 'id') }, runOpts);
  } else if (cmd === 'templates' && (sub === 'list' || !sub)) {
    res = await runCliAction('templates.list', {}, runOpts);
  } else if (cmd === 'templates' && sub === 'get') {
    res = await runCliAction('templates.get', { id: arg1 || flagStr(flags, 'id') }, runOpts);
  } else if (cmd === 'base-objects' && (sub === 'list' || !sub)) {
    res = await runCliAction('baseObjects.list', {}, runOpts);
  } else if (cmd === 'base-objects' && sub === 'get') {
    res = await runCliAction(
      'baseObjects.get',
      {
        id: arg1 || flagStr(flags, 'id'),
        lang: flagStr(flags, 'lang'),
        fields: flagStr(flags, 'fields'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'resolve') {
    res = await runCliAction(
      'contract.resolve',
      {
        contract: arg1 || flagStr(flags, 'contract', 'uri'),
        version: flagStr(flags, 'version') || null,
        range: flagStr(flags, 'range') || null,
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'get') {
    res = await runCliAction(
      'contract.get',
      {
        contract: arg1 || flagStr(flags, 'contract', 'uri'),
        version: flagStr(flags, 'version') || null,
        range: flagStr(flags, 'range') || null,
        fields: flagStr(flags, 'fields'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'versions') {
    res = await runCliAction('contract.versions', { contract: arg1 || flagStr(flags, 'contract', 'uri') }, runOpts);
  } else if (cmd === 'contract' && sub === 'init') {
    res = await runCliAction(
      'contract.init',
      {
        contract: arg1 || flagStr(flags, 'contract'),
        version: flagStr(flags, 'version') || null,
        name: flagStr(flags, 'name'),
        cardinality: flagStr(flags, 'cardinality') || 'singleton',
        failMode: flagStr(flags, 'fail-mode'),
        summary: flagStr(flags, 'summary') || '',
        dir: flagStr(flags, 'dir') || cwd,
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'lint') {
    res = await runCliAction('contract.lint', { path: arg1 || flagStr(flags, 'dir', 'file', 'target') }, runOpts);
  } else if ((cmd === 'contract' && sub === 'validate') || (cmd === 'validate' && sub === 'contract')) {
    res = await runCliAction(
      'contract.validate',
      {
        target: arg1 || flagStr(flags, 'target', 'contract', 'uri', 'dir', 'file'),
        version: flagStr(flags, 'version') || null,
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'install-local') {
    res = await runCliAction(
      'contract.installLocal',
      {
        dir: arg1 || flagStr(flags, 'dir', 'file'),
        scope: flagStr(flags, 'scope') || 'user',
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'diff') {
    res = await runCliAction(
      'contract.diff',
      {
        oldPath: arg1 || flagStr(flags, 'old'),
        newPath: arg2 || flagStr(flags, 'new'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'publish') {
    res = await runCliAction(
      'contract.publish',
      {
        dir: arg1 || flagStr(flags, 'dir'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'deprecate') {
    res = await runCliAction(
      'contract.deprecate',
      {
        contract: arg1 || flagStr(flags, 'contract'),
        reason: flagStr(flags, 'reason'),
        replacementId: flagStr(flags, 'replacement') || null,
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'yank') {
    res = await runCliAction(
      'contract.yank',
      {
        contract: arg1 || flagStr(flags, 'contract'),
        version: arg2 || flagStr(flags, 'version'),
        reason: flagStr(flags, 'reason'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'delete') {
    res = await runCliAction(
      'contract.delete',
      {
        contract: arg1 || flagStr(flags, 'contract'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'registry' && sub === 'init') {
    res = await runCliAction(
      'registry.init',
      {
        dir: arg1 || flagStr(flags, 'dir') || cwd,
        domain: flagStr(flags, 'domain'),
        registryId: flagStr(flags, 'registry-id'),
        name: flagStr(flags, 'name'),
        baseUrl: flagStr(flags, 'base-url'),
      },
      runOpts,
    );
  } else if (cmd === 'registry' && sub === 'build') {
    res = await runCliAction(
      'registry.build',
      {
        dir: arg1 || flagStr(flags, 'dir') || cwd,
        outDir: flagStr(flags, 'out', 'out-dir'),
        domain: flagStr(flags, 'domain'),
        registryId: flagStr(flags, 'registry-id'),
        name: flagStr(flags, 'name'),
        baseUrl: flagStr(flags, 'base-url'),
        sign: Boolean(flags.sign),
        signKeyPath: flagStr(flags, 'sign-key') || null,
        kid: flagStr(flags, 'kid') || null,
      },
      runOpts,
    );
  } else if (cmd === 'registry' && sub === 'validate') {
    res = await runCliAction(
      'registry.validate',
      {
        dir: arg1 || flagStr(flags, 'dir') || cwd,
      },
      runOpts,
    );
  } else if (cmd === 'registry' && sub === 'export-worker') {
    res = await runCliAction(
      'registry.exportWorker',
      {
        outDir: arg1 || flagStr(flags, 'out', 'out-dir'),
        domain: flagStr(flags, 'domain'),
        registryId: flagStr(flags, 'registry-id'),
        name: flagStr(flags, 'name'),
        baseUrl: flagStr(flags, 'base-url'),
      },
      runOpts,
    );
  } else if (cmd === 'auth' && sub === 'register') {
    res = await runCliAction(
      'auth.register',
      {
        handle: arg1 || flagStr(flags, 'handle'),
        githubTokenEnv: flagStr(flags, 'github-token-env') || 'GITHUB_TOKEN',
        oidcJwt: flagStr(flags, 'oidc-jwt') || null,
        label: flagStr(flags, 'label'),
        noSave: Boolean(flags['no-save']),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'auth' && sub === 'domain-challenge') {
    res = await runCliAction(
      'auth.domainChallenge',
      {
        domain: arg1 || flagStr(flags, 'domain'),
        method: flagStr(flags, 'method') || 'well-known',
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'auth' && sub === 'domain-verify') {
    res = await runCliAction(
      'auth.domainVerify',
      {
        domain: arg1 || flagStr(flags, 'domain'),
        challengeId: flagStr(flags, 'challenge-id'),
        method: flagStr(flags, 'method'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'auth' && sub === 'token-create') {
    res = await runCliAction(
      'auth.tokenCreate',
      {
        label: flagStr(flags, 'label'),
        scopes: flagCsv(flags, 'scopes') ?? undefined,
        expiresInDays: flagStr(flags, 'expires-in-days') ? Number(flagStr(flags, 'expires-in-days')) : undefined,
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'auth' && sub === 'token-list') {
    res = await runCliAction(
      'auth.tokenList',
      {
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'auth' && sub === 'token-revoke') {
    res = await runCliAction(
      'auth.tokenRevoke',
      {
        tokenId: arg1 || flagStr(flags, 'id', 'token-id'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'validate' && sub === 'descriptor') {
    const jsonInput = flagStr(flags, 'json-input');
    res = await runCliAction(
      'validate.descriptor',
      {
        file: arg1 || flagStr(flags, 'file'),
        descriptorObj: jsonInput ? (parseJsonFlag(jsonInput, 'json-input') as ProviderDescriptor) : null,
        checkContract: !flags['no-contract-check'],
      },
      runOpts,
    );
  } else if (cmd === 'validate' && sub === 'capabilities') {
    res = await runCliAction(
      'validate.capabilities',
      {
        path: arg1 || flagStr(flags, 'path', 'dir', 'file') || cwd,
        checkContracts: !flags['no-contract-check'],
      },
      runOpts,
    );
  } else if (cmd === 'validate' && sub === 'envelope') {
    const jsonInput = flagStr(flags, 'json-input');
    res = await runCliAction(
      'validate.envelope',
      {
        file: arg1 || flagStr(flags, 'file'),
        envelopeObj: jsonInput ? (parseJsonFlag(jsonInput, 'json-input') as Record<string, unknown>) : null,
        kind: flagStr(flags, 'kind') || 'auto',
        contract: flagStr(flags, 'contract') || null,
        op: flagStr(flags, 'op') || null,
      },
      runOpts,
    );
  } else if (cmd === 'validate' && sub === 'bindings') {
    res = await runCliAction(
      'validate.bindings',
      {
        file: arg1 || flagStr(flags, 'file') || null,
        scope: flagStr(flags, 'scope') || 'auto',
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'validate' && sub === 'plugin') {
    res = await runCliAction(
      'validate.plugin',
      {
        dir: arg1 || flagStr(flags, 'dir') || cwd,
        runTck: Boolean(flags['run-tck']),
      },
      runOpts,
    );
  } else if (cmd === 'semver' && (sub === 'check' || !sub)) {
    res = await runCliAction(
      'semver.check',
      {
        version: arg1 || flagStr(flags, 'version'),
        range: arg2 || flagStr(flags, 'range') || null,
        channel: flagStr(flags, 'channel') || null,
        compareTo: flagStr(flags, 'compare-to') || null,
        ref: flagStr(flags, 'ref') || null,
        includePrerelease: Boolean(flags['include-prerelease']),
      },
      runOpts,
    );
  } else if (cmd === 'federate' && (sub === 'register' || !sub)) {
    res = await runCliAction(
      'federate.register',
      {
        wellKnownUrl: arg1 || sub || flagStr(flags, 'url'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'federate' && sub === 'sync') {
    res = await runCliAction(
      'federate.sync',
      {
        domain: arg1 || flagStr(flags, 'domain'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'federate' && sub === 'unregister') {
    res = await runCliAction(
      'federate.unregister',
      {
        domain: arg1 || flagStr(flags, 'domain'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'lock' && sub === 'generate') {
    res = await runCliAction(
      'lock.generate',
      {
        contracts: flagCsv(flags, 'contracts') ?? undefined,
        workspace: flagStr(flags, 'workspace'),
        lockfileName: flagStr(flags, 'file'),
        includeProviders: Boolean(flags['include-providers']),
      },
      runOpts,
    );
  } else if (cmd === 'lock' && sub === 'verify') {
    res = await runCliAction(
      'lock.verify',
      {
        workspace: flagStr(flags, 'workspace'),
        lockfileName: flagStr(flags, 'file'),
      },
      runOpts,
    );
  } else if (cmd === 'feed') {
    res = await runCliAction('feed', { registry: flagStr(flags, 'registry') }, runOpts);
  } else if (cmd === 'construct' && sub === 'plan') {
    res = await runCliAction(
      'construct.plan',
      {
        contract: flagStr(flags, 'contract') || arg1,
        version: flagStr(flags, 'version') || null,
        role: flagStr(flags, 'role') || 'provider',
        pluginName: flagStr(flags, 'plugin-name'),
        providerId: flagStr(flags, 'provider-id'),
        lang: flagStr(flags, 'lang') || 'esm',
        transport: flagStr(flags, 'transport') || 'exec',
        features: flagCsv(flags, 'features'),
      },
      runOpts,
    );
  } else if (cmd === 'providers' && (sub === 'list' || !sub)) {
    res = await runCliAction(
      'providers.list',
      {
        contract: flagStr(flags, 'contract') || arg1,
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'providers' && sub === 'directory') {
    res = await runCliAction(
      'providers.directory',
      {
        contract: flagStr(flags, 'contract') || arg1 || null,
        trust: flagStr(flags, 'trust') || null,
        providerId: flagStr(flags, 'provider-id') || null,
        tckPassed: flags['tck-passed'] ? true : null,
        registry: flagStr(flags, 'registry') || null,
      },
      runOpts,
    );
  } else if (cmd === 'providers' && sub === 'attest') {
    const checksPassedStr = flagStr(flags, 'checks-passed');
    const checksTotalStr = flagStr(flags, 'checks-total');
    res = await runCliAction(
      'providers.attest',
      {
        providerId: flagStr(flags, 'provider-id') || arg1,
        contractId: flagStr(flags, 'contract-id', 'contract') || arg2,
        contractVersion: flagStr(flags, 'contract-version', 'version'),
        pluginName: flagStr(flags, 'plugin-name'),
        pluginVersion: flagStr(flags, 'plugin-version'),
        repositoryUrl: flagStr(flags, 'repo', 'repository-url') || null,
        marketplace: flagStr(flags, 'marketplace') || null,
        tckPassed: flags['tck-passed'] === false ? false : Boolean(flags['tck-passed'] ?? true),
        tckChecksPassed: checksPassedStr ? Number(checksPassedStr) : undefined,
        tckChecksTotal: checksTotalStr ? Number(checksTotalStr) : undefined,
        tckSha256: flagStr(flags, 'tck-sha256') || null,
        summary: flagStr(flags, 'summary'),
        registry: flagStr(flags, 'registry') || null,
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'providers' && sub === 'register') {
    const jsonInput = flagStr(flags, 'json-input');
    const descriptor: ProviderDescriptor = jsonInput
      ? (parseJsonFlag(jsonInput, 'json-input') as ProviderDescriptor)
      : (() => {
          const file = flagStr(flags, 'file') || arg1;
          if (!file) throw new Error('Missing --file <descriptor.json> or --json-input');
          return JSON.parse(fs.readFileSync(path.resolve(cwd, file), 'utf8')) as ProviderDescriptor;
        })();
    res = await runCliAction('providers.register', { descriptor }, runOpts);
  } else if (cmd === 'providers' && sub === 'unregister') {
    res = await runCliAction(
      'providers.unregister',
      {
        contract: arg1 || flagStr(flags, 'contract'),
        provider: arg2 || flagStr(flags, 'provider'),
      },
      runOpts,
    );
  } else if (cmd === 'providers' && sub === 'sync-plugin') {
    res = await runCliAction(
      'providers.syncPlugin',
      {
        dir: arg1 || flagStr(flags, 'dir', 'path') || cwd,
        prune: Boolean(flags.prune),
        dryRun: Boolean(flags['dry-run']),
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'explain') {
    res = await runCliAction(
      'explain',
      {
        contract: sub || flagStr(flags, 'contract') || null,
        contractRange: flagStr(flags, 'range', 'contract-range') || null,
        includePrerelease: Boolean(flags['include-prerelease']),
        cardinality: flagStr(flags, 'cardinality') || 'singleton',
        lockfileMode: flagStr(flags, 'lockfile-mode') || null,
        lockfilePath: flagStr(flags, 'lockfile') || null,
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'bind') {
    res = await runCliAction(
      'bind',
      {
        contract: sub || flagStr(flags, 'contract'),
        provider: arg1 || flagStr(flags, 'provider') || null,
        contractRange: flagStr(flags, 'range', 'contract-range') ?? null,
        order: flagCsv(flags, 'order'),
        disabled: flagCsv(flags, 'disabled'),
        mode: flagStr(flags, 'mode') ?? null,
        failMode: flagStr(flags, 'fail-mode') ?? null,
        scope: flagStr(flags, 'scope') || 'user',
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'invoke') {
    const paramsRaw = flagStr(flags, 'params');
    const mockRaw = flagStr(flags, 'mock-json');
    res = await runCliAction(
      'invoke',
      {
        contract: sub || flagStr(flags, 'contract'),
        op: arg1 || flagStr(flags, 'op'),
        provider: flagStr(flags, 'provider') || 'auto',
        params: paramsRaw ? (parseJsonFlag(paramsRaw, 'params') as Record<string, unknown>) : {},
        mockResult: mockRaw ? parseJsonFlag(mockRaw, 'mock-json') : undefined,
        cardinality: flagStr(flags, 'cardinality') || null,
        contractRange: flagStr(flags, 'range', 'contract-range') || null,
        policy: flagStr(flags, 'policy') || null,
        failMode: flagStr(flags, 'fail-mode') || null,
        validateOutput: !flags['no-validate-output'],
        lockfileMode: flagStr(flags, 'lockfile-mode') || null,
        lockfilePath: flagStr(flags, 'lockfile') || null,
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'compare') {
    const paramsRaw = flagStr(flags, 'params');
    const mockRaw = flagStr(flags, 'mock-json');
    res = await runCliAction(
      'compare',
      {
        contract: sub || flagStr(flags, 'contract'),
        op: arg1 || flagStr(flags, 'op'),
        providers: flagCsv(flags, 'providers'),
        params: paramsRaw ? (parseJsonFlag(paramsRaw, 'params') as Record<string, unknown>) : {},
        mockResult: mockRaw ? parseJsonFlag(mockRaw, 'mock-json') : undefined,
        contractRange: flagStr(flags, 'range', 'contract-range') || null,
        validateOutput: !flags['no-validate-output'],
        lockfileMode: flagStr(flags, 'lockfile-mode') || null,
        lockfilePath: flagStr(flags, 'lockfile') || null,
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'verify') {
    res = await runCliAction(
      'verify',
      {
        contract: sub || flagStr(flags, 'contract'),
        provider: arg1 || flagStr(flags, 'provider') || null,
        contractVersion: flagStr(flags, 'contract-version', 'version') || null,
        descriptorPath: flagStr(flags, 'descriptor') || null,
        strictNegative: Boolean(flags['strict-negative']),
        runComposition: !flags['no-composition'],
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'events' && sub === 'test') {
    const dataRaw = flagStr(flags, 'data');
    res = await runCliAction(
      'events.test',
      {
        contract: arg1 || flagStr(flags, 'contract'),
        type: flagStr(flags, 'type'),
        subject: flagStr(flags, 'subject'),
        data: dataRaw ? (parseJsonFlag(dataRaw, 'data') as Record<string, unknown>) : undefined,
      },
      runOpts,
    );
  } else if (cmd === 'config' && (sub === 'get' || !sub)) {
    res = await runCliAction('config.get', {}, runOpts);
  } else if (cmd === 'config' && sub === 'catalog-add') {
    const priorityRaw = flagStr(flags, 'priority');
    res = await runCliAction(
      'config.catalogAdd',
      {
        id: flagStr(flags, 'id') || arg1,
        source: flagStr(flags, 'source') || arg2,
        priority: priorityRaw ? Number(priorityRaw) : 200,
        domains: flagCsv(flags, 'domains') ?? [],
        scopes: flagCsv(flags, 'scopes') ?? [],
        authTokenEnv: flagStr(flags, 'auth-token-env') || null,
        verifyIntegrity: !flags['no-verify-integrity'],
      },
      runOpts,
    );
  } else if (cmd === 'config' && sub === 'catalog-remove') {
    res = await runCliAction('config.catalogRemove', { id: arg1 || flagStr(flags, 'id') }, runOpts);
  } else if (cmd === 'config' && sub === 'mode') {
    res = await runCliAction('config.mode', { mode: arg1 || flagStr(flags, 'mode') }, runOpts);
  } else if (cmd === 'config' && sub === 'cache-clear') {
    res = await runCliAction('config.cacheClear', {}, runOpts);
  } else if (cmd === 'codegen' && sub === 'add-target') {
    res = await runCliAction(
      'codegen.addTarget',
      {
        lang: arg1 || flagStr(flags, 'lang'),
        out: flagStr(flags, 'out', 'dir'),
      },
      runOpts,
    );
  } else if (cmd === 'codegen' && sub === 'verify-target') {
    res = await runCliAction(
      'codegen.verifyTarget',
      {
        lang: arg1 || flagStr(flags, 'lang'),
        out: flagStr(flags, 'out', 'dir') || null,
      },
      runOpts,
    );
  } else if (cmd === 'codegen') {
    res = await runCliAction(
      'codegen',
      {
        contract: sub || flagStr(flags, 'contract', 'uri'),
        lang: flagStr(flags, 'lang') || 'ts',
        out: flagStr(flags, 'out', 'dir'),
        version: flagStr(flags, 'version') || null,
        range: flagStr(flags, 'range') || null,
        packageName: flagStr(flags, 'package-name') || null,
        providerId: flagStr(flags, 'provider-id') || null,
        pluginName: flagStr(flags, 'plugin-name') || null,
        transport: (flagStr(flags, 'transport') as 'exec' | 'static' | 'state' | 'ipc' | 'hybrid' | undefined) ?? undefined,
        spi: !flags['no-spi'],
      },
      runOpts,
    );
  } else if (cmd === 'doctor') {
    res = await runCliAction('doctor', { prune: Boolean(flags.prune) }, runOpts);
  } else {
    throw new Error(`Unknown command: ${positional.join(' ')}`);
  }

  const ok = !(res && 'ok' in res && res.ok === false);
  return {
    kind: 'action',
    ok,
    exitCode: ok ? 0 : 1,
    result: res,
  };
}
