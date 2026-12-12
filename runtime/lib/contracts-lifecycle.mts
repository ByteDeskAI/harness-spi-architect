// Contract Lifecycle Management: init, lint, SemVer breaking-change diff, publish, federate, and What's New feed.
import fs from 'node:fs';
import path from 'node:path';
import { resolveRegistryBearerToken, saveRegistryCredential } from './auth-store.mts';
import { createCatalogClient } from './catalog-client.mts';
import {
  DEFAULT_CATALOG_URL,
  SPI_VERSION,
  assertValidContractId,
  assertValidProviderId,
  classifyContractNamespace,
  contractSlug,
  isValidContractId,
  readJsonSafe,
} from './paths.mts';
import {
  channelToDefaultVersion,
  compareSemver,
  contractVersionMatchesChannel,
  parseSemver,
} from './semver.mts';
import type {
  Cardinality,
  ContractJsonSchema,
  ContractModelDef,
  ContractNamespaceInfo,
  ContractSpecification,
  FailMode,
  TckSuite,
} from './types.mts';

export { parseSemver, compareSemver };

const VALID_CARDINALITIES: readonly string[] = ['singleton', 'collection', 'pipeline'];
const VALID_FAIL_MODES: readonly string[] = ['fail-open', 'fail-closed'];
const VALID_TRANSPORTS: readonly string[] = ['static', 'state', 'exec', 'ipc', 'hybrid', 'injected'];

export interface InitContractOptions {
  readonly contractId: string;
  readonly version?: string | null;
  readonly name?: string | null;
  readonly cardinality?: Cardinality;
  readonly failMode?: FailMode | null;
  readonly summary?: string;
  readonly dir?: string;
}

export interface ContractLintResult {
  readonly ok: boolean;
  readonly contractId?: string | null;
  readonly version?: string | null;
  readonly errors: string[];
  readonly warnings: string[];
}

export interface ContractDiffResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly oldId?: string;
  readonly newId?: string;
  readonly oldVersion?: string;
  readonly newVersion?: string;
  readonly requiredBump?: 'major' | 'minor' | 'patch' | 'none';
  readonly versionCompliant?: boolean;
  readonly versionReason?: string;
  readonly breaking?: string[];
  readonly minor?: string[];
  readonly patch?: string[];
}

export interface InitContractResult {
  readonly ok: true;
  readonly contractId: string;
  readonly namespace: ContractNamespaceInfo;
  readonly outDir: string;
  readonly files: readonly string[];
  readonly contract: ContractSpecification;
  readonly tck: TckSuite;
}

export interface LoadedContractDir {
  readonly dir: string;
  readonly contract: ContractSpecification | null;
  readonly tck: TckSuite | null;
}

export interface PublishContractResult {
  readonly ok: boolean;
  readonly stage?: string;
  readonly status?: number;
  readonly registry?: string;
  readonly error?: string;
  readonly errors?: string[];
  readonly warnings?: string[];
  readonly [key: string]: unknown;
}

export interface FederateRegisterResult {
  readonly ok?: boolean;
  readonly status: number;
  readonly registry: string;
  readonly error?: string;
  readonly [key: string]: unknown;
}

export interface RegistryFeedItem {
  readonly contract: string;
  readonly version: string;
  readonly trust: string;
  readonly summary?: string;
  readonly [key: string]: unknown;
}

export interface RegistryFeedResult {
  readonly ok?: boolean;
  readonly source: string;
  readonly registry?: string;
  readonly items?: readonly RegistryFeedItem[];
  readonly [key: string]: unknown;
}

export interface RegistryAuthActionOptions {
  readonly registryUrl?: string | null;
  readonly token?: string | null;
  readonly tokenEnv?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface DeprecateContractOptions extends RegistryAuthActionOptions {
  readonly contractId: string;
  readonly reason?: string;
  readonly replacementId?: string | null;
}

export interface ContractDeprecationResult {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly contractId?: string;
  readonly reason?: string;
  readonly replacementId?: string | null;
  readonly deprecatedAt?: string;
  readonly error?: string;
}

export interface YankContractVersionOptions extends RegistryAuthActionOptions {
  readonly contractId: string;
  readonly version: string;
  readonly reason?: string;
}

export interface YankContractVersionResult {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly contractId?: string;
  readonly version?: string;
  readonly latest?: string | null;
  readonly reason?: string;
  readonly yankedAt?: string;
  readonly error?: string;
}

export interface DeleteContractOptions extends RegistryAuthActionOptions {
  readonly contractId: string;
}

export interface DeleteContractResult {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly contractId?: string;
  readonly deleted?: boolean;
  readonly error?: string;
}

export interface FederateDomainActionOptions extends RegistryAuthActionOptions {
  readonly domain: string;
}

export interface FederateUnregisterResult {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly domain: string;
  readonly deleted?: boolean;
  readonly error?: string;
}

export interface FederateSyncResult {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly domain: string;
  readonly synced?: number;
  readonly contracts?: number;
  readonly error?: string;
}

export interface RegisterPublisherOptions extends RegistryAuthActionOptions {
  readonly handle: string;
  readonly githubToken?: string | null;
  readonly oidcJwt?: string | null;
  readonly label?: string;
  readonly noSave?: boolean;
}

export interface RegisterPublisherResult {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly handle?: string;
  readonly publisherId?: string;
  readonly trust?: string;
  readonly scopes?: readonly string[];
  readonly token?: string;
  readonly tokenId?: string;
  readonly expiresAt?: string | null;
  readonly savedTo?: string | null;
  readonly error?: string;
}

export type DomainChallengeType = 'well-known' | 'dns-txt';

export interface RequestDomainChallengeOptions extends RegistryAuthActionOptions {
  readonly domain: string;
  readonly challengeType?: DomainChallengeType;
}

export interface DomainChallengeResult {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly challengeId?: string;
  readonly domain?: string;
  readonly challengeType?: DomainChallengeType | string;
  readonly challengeToken?: string;
  readonly verifyPath?: string;
  readonly dnsRecord?: string;
  readonly expiresAt?: string;
  readonly error?: string;
}

export interface VerifyDomainChallengeOptions extends RegistryAuthActionOptions {
  readonly domain: string;
  readonly challengeId?: string;
  readonly challengeType?: DomainChallengeType;
}

export interface DomainVerifyResult {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly verified?: boolean;
  readonly domain?: string;
  readonly trust?: string;
  readonly scopes?: readonly string[];
  readonly error?: string;
}

export interface PublisherTokenSummary {
  readonly id: string;
  readonly label?: string | null;
  readonly scopes?: readonly string[];
  readonly expiresAt?: string | null;
  readonly revokedAt?: string | null;
  readonly createdAt?: string;
}

export interface CreatePublisherTokenOptions extends RegistryAuthActionOptions {
  readonly label?: string;
  readonly scopes?: readonly string[];
  readonly expiresInDays?: number;
  readonly expiresAt?: string;
}

export interface CreatePublisherTokenResult {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly id?: string;
  readonly token?: string;
  readonly label?: string | null;
  readonly scopes?: readonly string[];
  readonly expiresAt?: string | null;
  readonly error?: string;
}

export interface ListPublisherTokensResult {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly tokens: readonly PublisherTokenSummary[];
  readonly error?: string;
}

export interface RevokePublisherTokenOptions extends RegistryAuthActionOptions {
  readonly tokenId: string;
}

export interface RevokePublisherTokenResult {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly tokenId: string;
  readonly revoked?: boolean;
  readonly error?: string;
}

export interface ProviderAttestationPayload {
  readonly providerId: string;
  readonly contractId: string;
  readonly contractVersion: string;
  readonly pluginName?: string;
  readonly pluginVersion?: string;
  readonly repositoryUrl?: string | null;
  readonly marketplace?: string | null;
  readonly tckPassed: boolean;
  readonly tckChecksPassed?: number;
  readonly tckChecksTotal?: number;
  readonly tckSha256?: string | null;
  readonly summary?: string;
}

export interface PublishProviderAttestationOptions extends RegistryAuthActionOptions {
  readonly attestation: ProviderAttestationPayload;
}

export interface PublishProviderAttestationResult {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly id?: string;
  readonly providerId?: string;
  readonly contractId?: string;
  readonly contractVersion?: string;
  readonly trust?: string;
  readonly error?: string;
}

export interface FetchRegistryProvidersOptions {
  readonly contract?: string | null;
  readonly trust?: string | null;
  readonly providerId?: string | null;
  readonly tckPassed?: boolean | null;
  readonly registryUrl?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RegistryProviderAttestationItem {
  readonly id?: string;
  readonly providerId: string;
  readonly contractId: string;
  readonly contractVersion: string;
  readonly pluginName?: string;
  readonly pluginVersion?: string;
  readonly repositoryUrl?: string | null;
  readonly marketplace?: string | null;
  readonly tckPassed: boolean;
  readonly tckChecksPassed?: number;
  readonly tckChecksTotal?: number;
  readonly tckSha256?: string | null;
  readonly publisherHandle?: string;
  readonly trust?: string;
  readonly summary?: string;
  readonly updatedAt?: string;
}

export interface FetchRegistryProvidersResult {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly count: number;
  readonly items: readonly RegistryProviderAttestationItem[];
  readonly error?: string;
}

export function initContractScaffold({
  contractId,
  version = null,
  name = null,
  cardinality = 'singleton',
  failMode = null,
  summary = '',
  dir = process.cwd(),
}: InitContractOptions): InitContractResult {
  const ns = classifyContractNamespace(contractId);
  const resolvedVersion: string = version ? String(version).trim() : (channelToDefaultVersion(contractId) ?? '1.0.0');
  if (!parseSemver(resolvedVersion)) {
    throw new Error(`Invalid SemVer version "${resolvedVersion}"`);
  }
  if (!contractVersionMatchesChannel(contractId, resolvedVersion)) {
    throw new Error(`Version "${resolvedVersion}" does not match compatibility-epoch channel "${contractId}"`);
  }
  if (!VALID_CARDINALITIES.includes(cardinality)) {
    throw new Error(`Invalid cardinality "${cardinality}" (valid: ${VALID_CARDINALITIES.join(', ')})`);
  }
  const resolvedFailMode: FailMode = failMode || (cardinality === 'pipeline' ? 'fail-closed' : 'fail-open');
  if (!VALID_FAIL_MODES.includes(resolvedFailMode)) {
    throw new Error(`Invalid failMode "${resolvedFailMode}"`);
  }

  const slug = contractSlug(contractId);
  const outDir = path.resolve(dir, slug);
  fs.mkdirSync(outDir, { recursive: true });

  const displayName =
    name ||
    ns.name
      .split('-')
      .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
      .join(' ');
  const defaultOp = cardinality === 'collection' ? 'list' : cardinality === 'pipeline' ? 'evaluate' : 'query';

  const contract: ContractSpecification = {
    id: contractId,
    name: displayName,
    version: resolvedVersion,
    spiVersion: SPI_VERSION,
    status: ns.preReleaseChannel ? 'experimental' : 'stable',
    namespace: ns.tier,
    owner: ns.owner,
    cardinality,
    ...(cardinality === 'pipeline' ? { pipelinePolicy: 'fail-fast-deny' as const } : {}),
    failMode: resolvedFailMode,
    allowWorkspaceStatic: cardinality === 'collection',
    summary: summary || `${displayName} capability contract for Harness SPI.`,
    tags: [ns.name, cardinality, ...(ns.owner ? [ns.owner] : [])],
    synonyms: [],
    supportedTransports:
      cardinality === 'pipeline' ? ['exec', 'ipc', 'hybrid', 'injected'] : ['static', 'state', 'exec', 'ipc', 'hybrid', 'injected'],
    features: {
      required: [defaultOp],
      optional: [],
    },
    operations: {
      [defaultOp]: {
        required: true,
        summary: `Primary ${defaultOp} operation for ${contractId}.`,
        inputSchema: { type: 'object', properties: {} },
        outputSchema:
          cardinality === 'pipeline'
            ? {
                type: 'object',
                required: ['decision'],
                properties: { decision: { enum: ['allow', 'ask', 'deny'] }, reason: { type: ['string', 'null'] } },
              }
            : cardinality === 'collection'
              ? { type: 'object', required: ['items'], properties: { items: { type: 'array', items: { type: 'object' } } } }
              : { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
      },
    },
    events: [],
    aiHints: {
      constructorRecipe: `Implement ${defaultOp} and return UNSUPPORTED_OP for unknown operations.`,
      invariants: ['Ignore unknown fields in wire requests and responses for forward compatibility.'],
    },
  };

  const tck: TckSuite = {
    spiVersion: SPI_VERSION,
    contract: contractId,
    version: resolvedVersion,
    summary: `Conformance suite for ${contractId} (v${resolvedVersion}).`,
    requiredFeatures: [defaultOp],
    checks: [
      {
        id: `${defaultOp}-basic`,
        title: `${defaultOp}() returns a valid response shape`,
        op: defaultOp,
        params: {},
        expectOk: true,
        assertions:
          cardinality === 'pipeline'
            ? [{ path: 'decision', enum: ['allow', 'ask', 'deny'] }]
            : cardinality === 'collection'
              ? [{ path: 'items', type: 'array' }]
              : [{ path: 'ok', type: 'boolean' }],
      },
      {
        id: 'unknown-op-clean-error',
        title: 'Unknown operation returns structured UNSUPPORTED_OP error',
        op: '__tck_nonexistent_op__',
        params: {},
        expectOk: false,
        expectErrorCode: 'UNSUPPORTED_OP',
      },
    ],
  };

  const contractFile = path.join(outDir, 'contract.json');
  const tckFile = path.join(outDir, 'tck.json');
  const readmeFile = path.join(outDir, 'README.md');
  fs.writeFileSync(contractFile, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  fs.writeFileSync(tckFile, `${JSON.stringify(tck, null, 2)}\n`, 'utf8');
  fs.writeFileSync(
    readmeFile,
    `# ${displayName} (\`${contractId}\`)\n\n${contract.summary}\n\n## Validate & Publish\n\n\`\`\`bash\nharness-spi contract lint ${outDir}\nharness-spi contract publish ${outDir}\n\`\`\`\n`,
    'utf8',
  );

  return { ok: true as const, contractId, namespace: ns, outDir, files: [contractFile, tckFile, readmeFile], contract, tck };
}

export function loadContractDir(targetPath: string): LoadedContractDir {
  const abs = path.resolve(targetPath);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    const contract = readJsonSafe<ContractSpecification | null>(path.join(abs, 'contract.json'), null);
    const tck = readJsonSafe<TckSuite | null>(path.join(abs, 'tck.json'), null);
    return { dir: abs, contract, tck };
  }
  const contract = readJsonSafe<ContractSpecification | null>(abs, null);
  const tck = readJsonSafe<TckSuite | null>(path.join(path.dirname(abs), 'tck.json'), null);
  return { dir: path.dirname(abs), contract, tck };
}

export function lintContract({
  contract,
  tck = null,
}: { readonly contract?: Partial<ContractSpecification> | null; readonly tck?: Partial<TckSuite> | null } = {}): ContractLintResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!contract || typeof contract !== 'object') {
    return { ok: false, errors: ['Contract JSON is missing or unreadable'], warnings };
  }
  if (!isValidContractId(contract.id)) {
    errors.push(
      `Invalid contract id "${contract.id}". Use <name>@<major|0.minor>, @<org>/<name>@<major|0.minor>, <domain>/<name>@<major|0.minor>, or local/<name>@<major|0.minor>.`,
    );
  }
  const sv = parseSemver(contract.version);
  if (!sv) {
    errors.push(`Invalid SemVer version "${contract.version}" (expected major.minor.patch[-prerelease]).`);
  } else if (isValidContractId(contract.id) && !contractVersionMatchesChannel(contract.id!, sv)) {
    const ns = classifyContractNamespace(contract.id!);
    errors.push(
      `Contract version "${contract.version}" does not match compatibility-epoch channel "@${ns.epoch}" (${ns.preReleaseChannel ? `requires 0.${ns.minor}.x` : `requires ${ns.major}.x.y`}).`,
    );
  }
  if (typeof contract.name !== 'string' || !contract.name.trim()) errors.push('Missing non-empty "name".');
  if (typeof contract.summary !== 'string' || contract.summary.trim().length < 12) {
    errors.push('Missing descriptive "summary" (>= 12 chars for AI search discoverability).');
  }
  if (!VALID_CARDINALITIES.includes(String(contract.cardinality))) {
    errors.push(`Invalid cardinality "${contract.cardinality}" (valid: ${VALID_CARDINALITIES.join(', ')}).`);
  }
  if (!VALID_FAIL_MODES.includes(String(contract.failMode))) {
    errors.push(`Invalid failMode "${contract.failMode}" (valid: ${VALID_FAIL_MODES.join(', ')}).`);
  }
  if (!contract.operations || typeof contract.operations !== 'object' || Object.keys(contract.operations).length === 0) {
    errors.push('Contract must define at least one operation in "operations".');
  }
  const reqFeatures = Array.isArray(contract.features?.required) ? contract.features.required : [];
  if (reqFeatures.length === 0) {
    warnings.push('No required features listed in features.required[].');
  }
  for (const t of contract.supportedTransports || []) {
    if (!VALID_TRANSPORTS.includes(t)) errors.push(`Unsupported transport "${t}" in supportedTransports.`);
  }
  if (contract.cardinality === 'pipeline' && contract.failMode !== 'fail-closed') {
    warnings.push('Pipeline contracts handling security/guard logic SHOULD default to failMode: "fail-closed".');
  }
  if (!Array.isArray(contract.tags) || contract.tags.length === 0) {
    warnings.push('Add tags[] so AI agents can discover this contract via faceted search.');
  }

  const mergedModels: Record<string, ContractModelDef> = {
    ...(contract.$defs ?? {}),
    ...(contract.models ?? {}),
  };

  const collectRefs = (schema: ContractJsonSchema | undefined, label: string): void => {
    if (!schema || typeof schema !== 'object') return;
    if (typeof schema.$ref === 'string') {
      const refName = schema.$ref.startsWith('#/models/')
        ? schema.$ref.slice('#/models/'.length)
        : schema.$ref.startsWith('#/$defs/')
          ? schema.$ref.slice('#/$defs/'.length)
          : schema.$ref;
      if (!Object.prototype.hasOwnProperty.call(mergedModels, refName)) {
        errors.push(`${label} references unknown model "${schema.$ref}".`);
      }
    }
    if (schema.items) collectRefs(schema.items, `${label}.items`);
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      collectRefs(schema.additionalProperties, `${label}.additionalProperties`);
    }
    for (const [k, prop] of Object.entries(schema.properties || {})) {
      collectRefs(prop, `${label}.properties.${k}`);
    }
    for (const branch of schema.oneOf || []) collectRefs(branch, `${label}.oneOf`);
    for (const branch of schema.anyOf || []) collectRefs(branch, `${label}.anyOf`);
  };

  for (const [modelName, modelDef] of Object.entries(mergedModels)) {
    if (!modelDef || typeof modelDef !== 'object') {
      errors.push(`models.${modelName} must be an object schema.`);
      continue;
    }
    const kind = modelDef.kind ?? (modelDef.enumKind ? `${modelDef.enumKind}-enum` : undefined);
    if ((kind === 'closed-enum' || kind === 'open-enum') && (!Array.isArray(modelDef.enum) || modelDef.enum.length === 0)) {
      errors.push(`models.${modelName} (${kind}) must declare a non-empty enum array.`);
    }
    collectRefs(modelDef, `models.${modelName}`);
  }

  for (const [opName, opDef] of Object.entries(contract.operations || {})) {
    collectRefs(opDef?.inputSchema, `operations.${opName}.inputSchema`);
    collectRefs(opDef?.outputSchema, `operations.${opName}.outputSchema`);
  }

  for (const [idx, ev] of (Array.isArray(contract.events) ? contract.events : []).entries()) {
    if (ev?.payload !== undefined) {
      if (!ev.payload || typeof ev.payload !== 'object' || Array.isArray(ev.payload)) {
        errors.push(`events[${idx}].payload must be a JSON Schema object.`);
      } else {
        collectRefs(ev.payload, `events[${idx}].payload`);
      }
    }
  }

  for (const [idx, errSpec] of (Array.isArray(contract.errors) ? contract.errors : []).entries()) {
    if (!errSpec || typeof errSpec.code !== 'string' || !errSpec.code.trim()) {
      errors.push(`errors[${idx}] must declare a non-empty "code".`);
    }
    if (errSpec?.detailSchema) {
      collectRefs(errSpec.detailSchema, `errors[${idx}].detailSchema`);
    }
  }

  if (!tck) {
    warnings.push('No companion tck.json found; publishing stable contracts to the public registry requires a TCK suite.');
  } else {
    if (tck.contract !== contract.id) {
      errors.push(`TCK contract "${tck.contract}" does not match contract id "${contract.id}".`);
    }
    if (tck.version && contract.version && tck.version !== contract.version) {
      errors.push(`TCK version "${tck.version}" must match contract version "${contract.version}".`);
    }
    const checks = Array.isArray(tck.checks) ? tck.checks : [];
    if (checks.length === 0) errors.push('TCK suite must contain at least one check in checks[].');
    const opsCovered = new Set(checks.map((c) => c.op));
    for (const [opName, opDef] of Object.entries(contract.operations || {})) {
      if (opDef?.required && !opsCovered.has(opName)) {
        errors.push(`Required operation "${opName}" has no test check in tck.json.`);
      }
    }
    const hasUnsupportedOpCheck = checks.some((c) => c.expectOk === false && c.expectErrorCode === 'UNSUPPORTED_OP');
    if (!hasUnsupportedOpCheck) {
      errors.push('TCK suite must include an unknown-op check expecting error code "UNSUPPORTED_OP".');
    }
    for (const [idx, fix] of (Array.isArray(tck.fixtures) ? tck.fixtures : []).entries()) {
      if (!fix?.id || !fix?.op) {
        errors.push(`tck.fixtures[${idx}] must declare both "id" and "op".`);
      } else if (contract.operations && !contract.operations[fix.op]) {
        errors.push(`tck.fixtures[${idx}] ("${fix.id}") targets undefined operation "${fix.op}".`);
      }
    }
    for (const [idx, neg] of (Array.isArray(tck.negative) ? tck.negative : []).entries()) {
      if (!neg?.id || !neg?.op || !neg?.expectErrorCode) {
        errors.push(`tck.negative[${idx}] must declare "id", "op", and "expectErrorCode".`);
      }
    }
  }

  return { ok: errors.length === 0, contractId: contract.id || null, version: contract.version || null, errors, warnings };
}

type SchemaDiffDirection = 'input' | 'output';

interface ResolvedSchemaNode {
  readonly schema: ContractJsonSchema;
  readonly refKey: string | null;
  readonly models: Record<string, ContractModelDef>;
}

interface SchemaDiffContext {
  readonly direction: SchemaDiffDirection;
  readonly path: string;
  readonly oldModels: Record<string, ContractModelDef>;
  readonly newModels: Record<string, ContractModelDef>;
  readonly visitedPairs: Set<string>;
  readonly depth: number;
  readonly breaking: string[];
  readonly minor: string[];
}

const MAX_SCHEMA_DIFF_DEPTH = 32;

function lookupModelRef(ref: string, models: Record<string, ContractModelDef>): ContractJsonSchema | null {
  if (ref.startsWith('#/models/')) {
    return models[ref.slice('#/models/'.length)] ?? null;
  }
  if (ref.startsWith('#/$defs/')) {
    return models[ref.slice('#/$defs/'.length)] ?? null;
  }
  if (ref.startsWith('#/definitions/')) {
    return models[ref.slice('#/definitions/'.length)] ?? null;
  }
  return models[ref] ?? null;
}

function resolveSchemaDeep(
  schema: ContractJsonSchema,
  models: Record<string, ContractModelDef>,
): ResolvedSchemaNode {
  let cur: ContractJsonSchema = schema;
  let mergedModels: Record<string, ContractModelDef> = cur.$defs ? { ...models, ...cur.$defs } : models;
  let lastRef: string | null = null;
  const seenRefs = new Set<string>();

  while (typeof cur.$ref === 'string') {
    if (seenRefs.has(cur.$ref)) {
      return { schema: cur, refKey: cur.$ref, models: mergedModels };
    }
    seenRefs.add(cur.$ref);
    lastRef = cur.$ref;
    const target = lookupModelRef(cur.$ref, mergedModels);
    if (!target) {
      return { schema: cur, refKey: lastRef, models: mergedModels };
    }
    cur = target;
    if (cur.$defs) {
      mergedModels = { ...mergedModels, ...cur.$defs };
    }
  }

  return { schema: cur, refKey: lastRef, models: mergedModels };
}

function isOpenEnumNode(schema: ContractJsonSchema): boolean {
  const model = schema as ContractModelDef;
  return (
    model.kind === 'open-enum' ||
    model.enumKind === 'open' ||
    schema['x-enumKind'] === 'open' ||
    schema['x-enum-kind'] === 'open' ||
    schema['x-open-enum'] === true
  );
}

function extractSchemaTypes(schema: ContractJsonSchema): Set<string> | null {
  if (schema.type !== undefined) {
    const list = Array.isArray(schema.type) ? schema.type : [schema.type];
    return new Set(list.map(String));
  }
  if (schema.properties !== undefined || schema.required !== undefined) {
    return new Set(['object']);
  }
  if (schema.items !== undefined) {
    return new Set(['array']);
  }
  if (schema.const !== undefined) {
    if (schema.const === null) return new Set(['null']);
    if (typeof schema.const === 'number') {
      return new Set([Number.isInteger(schema.const) ? 'integer' : 'number']);
    }
    return new Set([typeof schema.const]);
  }
  return null;
}

function isPrimitiveTypeCompatible(subType: string, superTypes: Set<string>): boolean {
  return superTypes.has(subType) || (subType === 'integer' && superTypes.has('number'));
}

function diffSchemaTypes(
  oldS: ContractJsonSchema,
  newS: ContractJsonSchema,
  ctx: SchemaDiffContext,
): void {
  const oldTypes = extractSchemaTypes(oldS);
  const newTypes = extractSchemaTypes(newS);

  if (ctx.direction === 'input') {
    if (oldTypes === null && newTypes !== null) {
      ctx.breaking.push(`${ctx.path}: input type narrowed from unconstrained to ${[...newTypes].join('|')}`);
      return;
    }
    if (oldTypes !== null && newTypes !== null) {
      const incompatible = [...oldTypes].filter((t) => !isPrimitiveTypeCompatible(t, newTypes));
      if (incompatible.length > 0) {
        ctx.breaking.push(
          `${ctx.path}: input type narrowed/changed (${[...oldTypes].join('|')} -> ${[...newTypes].join('|')})`,
        );
      } else {
        const widened = [...newTypes].some((t) => !isPrimitiveTypeCompatible(t, oldTypes));
        if (widened) {
          ctx.minor.push(`${ctx.path}: input type widened (${[...oldTypes].join('|')} -> ${[...newTypes].join('|')})`);
        }
      }
    }
    return;
  }

  // Output / Event payload (covariant)
  if (oldTypes !== null && newTypes === null) {
    ctx.breaking.push(`${ctx.path}: output type widened from ${[...oldTypes].join('|')} to unconstrained`);
    return;
  }
  if (oldTypes !== null && newTypes !== null) {
    const incompatible = [...newTypes].filter((t) => !isPrimitiveTypeCompatible(t, oldTypes));
    if (incompatible.length > 0) {
      if (incompatible.includes('null') && !oldTypes.has('null')) {
        ctx.breaking.push(
          `${ctx.path}: output became nullable unexpectedly (${[...oldTypes].join('|')} -> ${[...newTypes].join('|')})`,
        );
      } else {
        ctx.breaking.push(
          `${ctx.path}: output type changed/widened incompatibly (${[...oldTypes].join('|')} -> ${[...newTypes].join('|')})`,
        );
      }
    } else if (oldTypes.has('null') && !newTypes.has('null')) {
      ctx.minor.push(`${ctx.path}: output tightened non-nullable (${[...oldTypes].join('|')} -> ${[...newTypes].join('|')})`);
    }
  }
}

function diffSchemaEnums(
  oldS: ContractJsonSchema,
  newS: ContractJsonSchema,
  ctx: SchemaDiffContext,
): void {
  if (oldS.const !== undefined || newS.const !== undefined) {
    if (oldS.const !== undefined && newS.const !== oldS.const) {
      ctx.breaking.push(
        `${ctx.path}: const value changed (${JSON.stringify(oldS.const)} -> ${JSON.stringify(newS.const)})`,
      );
    } else if (oldS.const === undefined && newS.const !== undefined) {
      if (ctx.direction === 'input') {
        ctx.breaking.push(`${ctx.path}: input constrained to const ${JSON.stringify(newS.const)}`);
      } else {
        ctx.minor.push(`${ctx.path}: output narrowed to const ${JSON.stringify(newS.const)}`);
      }
    }
  }

  const oldEnum = Array.isArray(oldS.enum) ? oldS.enum : null;
  const newEnum = Array.isArray(newS.enum) ? newS.enum : null;

  if (oldEnum && newEnum) {
    const oldMap = new Map(oldEnum.map((v) => [JSON.stringify(v), v]));
    const newMap = new Map(newEnum.map((v) => [JSON.stringify(v), v]));

    if (ctx.direction === 'input') {
      const removed = [...oldMap.entries()].filter(([k]) => !newMap.has(k)).map(([, v]) => JSON.stringify(v));
      if (removed.length > 0) {
        ctx.breaking.push(`${ctx.path}: removed input enum value(s) [${removed.join(', ')}]`);
      }
      const added = [...newMap.entries()].filter(([k]) => !oldMap.has(k)).map(([, v]) => JSON.stringify(v));
      if (added.length > 0) {
        ctx.minor.push(`${ctx.path}: added input enum value(s) [${added.join(', ')}]`);
      }
      return;
    }

    const oldOpen = isOpenEnumNode(oldS);
    const newOpen = isOpenEnumNode(newS);
    if (!oldOpen && newOpen) {
      ctx.breaking.push(`${ctx.path}: closed output enum weakened to open-enum`);
    }
    const added = [...newMap.entries()].filter(([k]) => !oldMap.has(k)).map(([, v]) => JSON.stringify(v));
    if (added.length > 0) {
      if (!oldOpen) {
        ctx.breaking.push(`${ctx.path}: added closed output enum value(s) [${added.join(', ')}]`);
      } else {
        ctx.minor.push(`${ctx.path}: added open output enum value(s) [${added.join(', ')}]`);
      }
    }
    const removed = [...oldMap.entries()].filter(([k]) => !newMap.has(k)).map(([, v]) => JSON.stringify(v));
    if (removed.length > 0) {
      ctx.minor.push(`${ctx.path}: narrowed output enum value(s) [${removed.join(', ')}]`);
    }
  } else if (oldEnum && !newEnum) {
    if (ctx.direction === 'output') {
      ctx.breaking.push(`${ctx.path}: removed enum constraint from output`);
    } else {
      ctx.minor.push(`${ctx.path}: relaxed enum constraint on input`);
    }
  } else if (!oldEnum && newEnum) {
    if (ctx.direction === 'input') {
      ctx.breaking.push(`${ctx.path}: added enum constraint to input`);
    } else {
      ctx.minor.push(`${ctx.path}: narrowed output to enum`);
    }
  }
}

function diffSchemaUnions(
  oldBranches: readonly ContractJsonSchema[],
  newBranches: readonly ContractJsonSchema[],
  ctx: SchemaDiffContext,
): void {
  const probeBranch = (
    a: ContractJsonSchema,
    b: ContractJsonSchema,
    label: string,
  ): { readonly breaking: string[]; readonly minor: string[] } => {
    const subBreaking: string[] = [];
    const subMinor: string[] = [];
    diffSchemasRecursive(a, b, {
      ...ctx,
      path: label,
      visitedPairs: new Set(ctx.visitedPairs),
      depth: ctx.depth + 1,
      breaking: subBreaking,
      minor: subMinor,
    });
    return { breaking: subBreaking, minor: subMinor };
  };

  if (ctx.direction === 'input') {
    for (let i = 0; i < oldBranches.length; i += 1) {
      const oldBr = oldBranches[i]!;
      let matched = false;
      let bestFailures: string[] | null = null;
      for (let j = 0; j < newBranches.length; j += 1) {
        const res = probeBranch(oldBr, newBranches[j]!, `${ctx.path}.union[${i}]`);
        if (res.breaking.length === 0) {
          matched = true;
          ctx.minor.push(...res.minor);
          break;
        }
        if (
          bestFailures === null ||
          res.breaking.length < bestFailures.length ||
          (res.breaking.length === bestFailures.length && j === i)
        ) {
          bestFailures = res.breaking;
        }
      }
      if (!matched) {
        if (bestFailures && bestFailures.length > 0) {
          ctx.breaking.push(...bestFailures);
        } else {
          ctx.breaking.push(`${ctx.path}: input union branch[${i}] is no longer accepted`);
        }
      }
    }
    if (newBranches.length > oldBranches.length) {
      ctx.minor.push(`${ctx.path}: added input union branch`);
    }
    return;
  }

  for (let i = 0; i < newBranches.length; i += 1) {
    const newBr = newBranches[i]!;
    let matched = false;
    let bestFailures: string[] | null = null;
    for (let j = 0; j < oldBranches.length; j += 1) {
      const res = probeBranch(oldBranches[j]!, newBr, `${ctx.path}.union[${i}]`);
      if (res.breaking.length === 0) {
        matched = true;
        ctx.minor.push(...res.minor);
        break;
      }
      if (
        bestFailures === null ||
        res.breaking.length < bestFailures.length ||
        (res.breaking.length === bestFailures.length && j === i)
      ) {
        bestFailures = res.breaking;
      }
    }
    if (!matched) {
      if (bestFailures && bestFailures.length > 0) {
        ctx.breaking.push(...bestFailures);
      } else {
        ctx.breaking.push(`${ctx.path}: output union branch[${i}] is incompatible with previous schema`);
      }
    }
  }
  if (newBranches.length < oldBranches.length) {
    ctx.minor.push(`${ctx.path}: narrowed output union branches`);
  }
}

function diffSchemaObjects(
  oldS: ContractJsonSchema,
  newS: ContractJsonSchema,
  ctx: SchemaDiffContext,
): void {
  const oldReq = new Set(oldS.required ?? []);
  const newReq = new Set(newS.required ?? []);
  const oldProps = oldS.properties ?? {};
  const newProps = newS.properties ?? {};

  if (ctx.direction === 'input') {
    for (const field of newReq) {
      if (!oldReq.has(field)) {
        ctx.breaking.push(`${ctx.path}: added required input field "${field}"`);
      }
    }
    for (const field of oldReq) {
      if (!newReq.has(field)) {
        ctx.minor.push(`${ctx.path}: input field "${field}" became optional`);
      }
    }
    for (const [propName, newProp] of Object.entries(newProps)) {
      if (!Object.prototype.hasOwnProperty.call(oldProps, propName)) {
        if (!newReq.has(propName)) {
          ctx.minor.push(`${ctx.path}: added optional input property "${propName}"`);
        }
      } else {
        const oldProp = oldProps[propName];
        if (oldProp) {
          diffSchemasRecursive(oldProp, newProp, {
            ...ctx,
            path: `${ctx.path}.properties.${propName}`,
            visitedPairs: new Set(ctx.visitedPairs),
            depth: ctx.depth + 1,
          });
        }
      }
    }
    if (oldS.additionalProperties === false) {
      for (const propName of Object.keys(oldProps)) {
        if (!Object.prototype.hasOwnProperty.call(newProps, propName)) {
          ctx.breaking.push(`${ctx.path}: removed input property "${propName}" with additionalProperties: false`);
        }
      }
    }
  } else {
    for (const field of oldReq) {
      if (!newReq.has(field)) {
        ctx.breaking.push(`${ctx.path}: removed required output field "${field}"`);
      }
    }
    for (const field of newReq) {
      if (!oldReq.has(field) && Object.prototype.hasOwnProperty.call(oldProps, field)) {
        ctx.minor.push(`${ctx.path}: output field "${field}" became required`);
      }
    }
    for (const [propName, oldProp] of Object.entries(oldProps)) {
      const newProp = newProps[propName];
      if (newProp) {
        diffSchemasRecursive(oldProp, newProp, {
          ...ctx,
          path: `${ctx.path}.properties.${propName}`,
          visitedPairs: new Set(ctx.visitedPairs),
          depth: ctx.depth + 1,
        });
      }
    }
    for (const propName of Object.keys(newProps)) {
      if (!Object.prototype.hasOwnProperty.call(oldProps, propName)) {
        ctx.minor.push(`${ctx.path}: added output property "${propName}"`);
      }
    }
  }

  const oldAdd = oldS.additionalProperties;
  const newAdd = newS.additionalProperties;
  const oldAddIsObj = typeof oldAdd === 'object' && oldAdd !== null;
  const newAddIsObj = typeof newAdd === 'object' && newAdd !== null;

  if (oldAdd !== false && newAdd === false) {
    if (ctx.direction === 'input') {
      ctx.breaking.push(`${ctx.path}: input additionalProperties tightened to false`);
    } else {
      ctx.minor.push(`${ctx.path}: output additionalProperties tightened to false`);
    }
  } else if (oldAdd === false && newAdd !== false) {
    if (ctx.direction === 'input') {
      ctx.minor.push(`${ctx.path}: input additionalProperties relaxed`);
    } else {
      ctx.minor.push(`${ctx.path}: output additionalProperties relaxed`);
    }
  } else if (oldAddIsObj && newAddIsObj) {
    diffSchemasRecursive(oldAdd, newAdd, {
      ...ctx,
      path: `${ctx.path}.additionalProperties`,
      visitedPairs: new Set(ctx.visitedPairs),
      depth: ctx.depth + 1,
    });
  } else if ((oldAdd === undefined || oldAdd === true) && newAddIsObj) {
    if (ctx.direction === 'input') {
      ctx.breaking.push(`${ctx.path}: input additionalProperties tightened to schema`);
    } else {
      ctx.minor.push(`${ctx.path}: output additionalProperties narrowed to schema`);
    }
  } else if (oldAddIsObj && (newAdd === undefined || newAdd === true)) {
    if (ctx.direction === 'input') {
      ctx.minor.push(`${ctx.path}: input additionalProperties relaxed from schema`);
    } else {
      ctx.breaking.push(`${ctx.path}: output additionalProperties widened from schema to unrestricted`);
    }
  }
}

function diffSchemasRecursive(
  oldRaw: ContractJsonSchema | undefined,
  newRaw: ContractJsonSchema | undefined,
  ctx: SchemaDiffContext,
): void {
  if (ctx.depth > MAX_SCHEMA_DIFF_DEPTH) return;
  if (!oldRaw && !newRaw) return;
  if (!oldRaw && newRaw) {
    if (ctx.direction === 'input' && Array.isArray(newRaw.required) && newRaw.required.length > 0) {
      ctx.breaking.push(`${ctx.path}: added required input field(s) [${newRaw.required.join(', ')}]`);
    } else {
      ctx.minor.push(`${ctx.path}: added schema`);
    }
    return;
  }
  if (oldRaw && !newRaw) {
    if (ctx.direction === 'output') {
      ctx.breaking.push(`${ctx.path}: removed output schema`);
    } else {
      ctx.minor.push(`${ctx.path}: removed input schema constraint`);
    }
    return;
  }

  const oldRes = resolveSchemaDeep(oldRaw!, ctx.oldModels);
  const newRes = resolveSchemaDeep(newRaw!, ctx.newModels);

  const nextVisited = new Set(ctx.visitedPairs);
  if (oldRes.refKey && newRes.refKey) {
    const pairKey = `${oldRes.refKey}::${newRes.refKey}`;
    if (nextVisited.has(pairKey)) return;
    nextVisited.add(pairKey);
  }

  const nextCtx: SchemaDiffContext = {
    ...ctx,
    oldModels: oldRes.models,
    newModels: newRes.models,
    visitedPairs: nextVisited,
  };

  const oldS = oldRes.schema;
  const newS = newRes.schema;
  const oldUnion = oldS.oneOf ?? oldS.anyOf;
  const newUnion = newS.oneOf ?? newS.anyOf;

  if (oldUnion || newUnion) {
    diffSchemaUnions(oldUnion ?? [oldS], newUnion ?? [newS], nextCtx);
    return;
  }

  diffSchemaTypes(oldS, newS, nextCtx);
  diffSchemaEnums(oldS, newS, nextCtx);
  diffSchemaObjects(oldS, newS, nextCtx);

  if (oldS.items && newS.items) {
    diffSchemasRecursive(oldS.items, newS.items, {
      ...nextCtx,
      path: `${ctx.path}.items`,
      visitedPairs: new Set(nextVisited),
      depth: ctx.depth + 1,
    });
  } else if (!oldS.items && newS.items) {
    const oldTypes = extractSchemaTypes(oldS);
    if (ctx.direction === 'input' && oldTypes?.has('array')) {
      ctx.breaking.push(`${ctx.path}.items: added item schema constraint to input array`);
    } else {
      ctx.minor.push(`${ctx.path}.items: added array item schema`);
    }
  } else if (oldS.items && !newS.items) {
    if (ctx.direction === 'output') {
      ctx.breaking.push(`${ctx.path}.items: removed item schema from output array`);
    } else {
      ctx.minor.push(`${ctx.path}.items: relaxed array item schema`);
    }
  }
}

export function diffContracts(oldC: ContractSpecification | null | undefined, newC: ContractSpecification | null | undefined): ContractDiffResult {
  const breaking: string[] = [];
  const minor: string[] = [];
  const patch: string[] = [];

  if (!oldC || !newC) {
    return { ok: false, error: 'Both oldContract and newContract are required' };
  }

  if (oldC.id !== newC.id) {
    const oldNs = classifyContractNamespace(oldC.id);
    const newNs = classifyContractNamespace(newC.id);
    if (oldNs.name !== newNs.name || oldNs.owner !== newNs.owner) {
      breaking.push(`Contract identity changed (${oldC.id} -> ${newC.id})`);
    } else {
      const epochAdvanced =
        newNs.major > oldNs.major ||
        (oldNs.major === 0 && newNs.major === 0 && (newNs.minor ?? 0) > (oldNs.minor ?? 0));
      if (!epochAdvanced) {
        breaking.push(`Contract compatibility epoch decreased or did not advance (${oldC.id} -> ${newC.id})`);
      }
    }
  }

  if (oldC.cardinality !== newC.cardinality) {
    breaking.push(`Cardinality changed (${oldC.cardinality} -> ${newC.cardinality})`);
  }
  if (oldC.failMode === 'fail-closed' && newC.failMode === 'fail-open') {
    breaking.push('Security weakening: failMode changed from fail-closed to fail-open');
  } else if (oldC.failMode !== newC.failMode) {
    minor.push(`failMode changed (${oldC.failMode} -> ${newC.failMode})`);
  }

  const oldReqFeat = new Set(oldC.features?.required || []);
  const newReqFeat = new Set(newC.features?.required || []);
  const oldOptFeat = new Set(oldC.features?.optional || []);
  const newOptFeat = new Set(newC.features?.optional || []);

  for (const f of oldReqFeat) {
    if (!newReqFeat.has(f)) breaking.push(`Removed required feature "${f}"`);
  }
  for (const f of newReqFeat) {
    if (!oldReqFeat.has(f)) breaking.push(`Added new required feature "${f}" (must be optional in minor release)`);
  }
  for (const f of newOptFeat) {
    if (!oldOptFeat.has(f) && !oldReqFeat.has(f)) minor.push(`Added optional feature "${f}"`);
  }

  const oldModels: Record<string, ContractModelDef> = { ...(oldC.$defs ?? {}), ...(oldC.models ?? {}) };
  const newModels: Record<string, ContractModelDef> = { ...(newC.$defs ?? {}), ...(newC.models ?? {}) };

  const oldOps = oldC.operations || {};
  const newOps = newC.operations || {};
  for (const [opName, oldOp] of Object.entries(oldOps)) {
    const newOp = newOps[opName];
    if (!newOp) {
      breaking.push(`Removed operation "${opName}"`);
      continue;
    }
    if (!oldOp.required && newOp.required) {
      breaking.push(`Operation "${opName}" changed from optional to required`);
    }
    diffSchemasRecursive(oldOp.inputSchema, newOp.inputSchema, {
      direction: 'input',
      path: `operations.${opName}.inputSchema`,
      oldModels,
      newModels,
      visitedPairs: new Set<string>(),
      depth: 0,
      breaking,
      minor,
    });
    diffSchemasRecursive(oldOp.outputSchema, newOp.outputSchema, {
      direction: 'output',
      path: `operations.${opName}.outputSchema`,
      oldModels,
      newModels,
      visitedPairs: new Set<string>(),
      depth: 0,
      breaking,
      minor,
    });
  }
  for (const [opName, newOp] of Object.entries(newOps)) {
    if (!oldOps[opName]) {
      if (newOp.required) breaking.push(`Added new required operation "${opName}"`);
      else minor.push(`Added new optional operation "${opName}"`);
    }
  }

  const oldEventsMap = new Map((oldC.events || []).map((e) => [e.type, e]));
  const newEventsMap = new Map((newC.events || []).map((e) => [e.type, e]));
  for (const [evType, oldEv] of oldEventsMap.entries()) {
    const newEv = newEventsMap.get(evType);
    if (!newEv) {
      breaking.push(`Removed event type "${evType}"`);
      continue;
    }
    if (oldEv.payload || newEv.payload) {
      diffSchemasRecursive(oldEv.payload, newEv.payload, {
        direction: 'output',
        path: `events[${evType}].payload`,
        oldModels,
        newModels,
        visitedPairs: new Set<string>(),
        depth: 0,
        breaking,
        minor,
      });
    }
  }
  for (const evType of newEventsMap.keys()) {
    if (!oldEventsMap.has(evType)) minor.push(`Added event type "${evType}"`);
  }

  if (oldC.summary !== newC.summary || JSON.stringify(oldC.aiHints || {}) !== JSON.stringify(newC.aiHints || {})) {
    patch.push('Updated summary or aiHints metadata');
  }

  const requiredBump: 'major' | 'minor' | 'patch' | 'none' =
    breaking.length > 0 ? 'major' : minor.length > 0 ? 'minor' : patch.length > 0 ? 'patch' : 'none';

  const oldV = parseSemver(oldC.version);
  const newV = parseSemver(newC.version);
  let versionCompliant = true;
  let versionReason = 'OK';
  let breakingEpochAdvanced = false;
  if (oldV && newV) {
    const isPreOne = oldV.major === 0;
    breakingEpochAdvanced = isPreOne
      ? newV.major >= 1 || (newV.major === 0 && newV.minor > oldV.minor)
      : newV.major > oldV.major;
    if (requiredBump === 'major' && !breakingEpochAdvanced) {
      versionCompliant = false;
      versionReason = isPreOne
        ? `Breaking changes on 0.x require bumping to @0.${oldV.minor + 1} (0.${oldV.minor + 1}.0) or @1 (1.0.0)`
        : `Breaking changes require bumping major version beyond ${oldC.version} (and @${oldV.major + 1} contract id)`;
    } else if (requiredBump === 'minor') {
      if (isPreOne) {
        if (compareSemver(newV, oldV) <= 0) {
          versionCompliant = false;
          versionReason = `Additive changes on 0.${oldV.minor}.x require advancing version beyond ${oldC.version}`;
        }
      } else if (newV.major !== oldV.major || newV.minor <= oldV.minor) {
        versionCompliant = false;
        versionReason = `Additive changes require bumping minor version (got ${newC.version}, prev ${oldC.version})`;
      }
    } else if (requiredBump === 'patch' && compareSemver(newV, oldV) <= 0) {
      versionCompliant = false;
      versionReason = `Patch changes require advancing version beyond ${oldC.version}`;
    }
  }

  return {
    ok: versionCompliant && (breaking.length === 0 || breakingEpochAdvanced),
    oldId: oldC.id,
    newId: newC.id,
    oldVersion: oldC.version,
    newVersion: newC.version,
    requiredBump,
    versionCompliant,
    versionReason,
    breaking,
    minor,
    patch,
  };
}

function resolveRegistryBase(registryUrl: string | null | undefined, env: NodeJS.ProcessEnv): string {
  const raw = registryUrl || env.HARNESS_SPI_REGISTRY_URL || env.HARNESS_SPI_CATALOG_URL || DEFAULT_CATALOG_URL;
  const u = new URL(raw);
  return `${u.protocol}//${u.host}`;
}

interface RegistryJsonResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly registry: string;
  readonly data: Record<string, unknown>;
}

async function registryJsonRequest({
  method,
  apiPath,
  body,
  registryUrl = null,
  token = null,
  tokenEnv = 'HARNESS_SPI_TOKEN',
  env = process.env,
  includeStoredAuth = true,
  timeoutMs = 10_000,
}: {
  readonly method: 'GET' | 'POST' | 'DELETE';
  readonly apiPath: string;
  readonly body?: unknown;
  readonly registryUrl?: string | null;
  readonly token?: string | null;
  readonly tokenEnv?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly includeStoredAuth?: boolean;
  readonly timeoutMs?: number;
}): Promise<RegistryJsonResponse> {
  const base = resolveRegistryBase(registryUrl, env);
  const resolved = includeStoredAuth
    ? resolveRegistryBearerToken({ registryOrigin: base, token, tokenEnv, env })
    : {
        token:
          (typeof token === 'string' && token.trim() ? token.trim() : null) ??
          (tokenEnv && env[tokenEnv] ? String(env[tokenEnv]).trim() || null : null),
      };
  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  if (resolved.token) {
    headers.authorization = `Bearer ${resolved.token}`;
  }
  const resp = await fetch(`${base}${apiPath}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = (await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }))) as Record<string, unknown>;
  return {
    ok: resp.ok && data.ok !== false,
    status: resp.status,
    registry: base,
    data,
  };
}

export async function publishContract({
  dir,
  registryUrl = null,
  token = null,
  tokenEnv = 'HARNESS_SPI_TOKEN',
  env = process.env,
}: {
  readonly dir: string;
  readonly registryUrl?: string | null;
  readonly token?: string | null;
  readonly tokenEnv?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<PublishContractResult> {
  const loaded = loadContractDir(dir);
  const lint = lintContract(loaded);
  if (!lint.ok || !loaded.contract) {
    return { ...lint, ok: false, stage: 'lint' };
  }
  const ns = classifyContractNamespace(loaded.contract.id);
  if (ns.tier === 'local') {
    return {
      ok: false,
      stage: 'namespace',
      error:
        'Contracts under local/* are private drafts and cannot be published to a public registry. Rename to @<org>/<name>@1 or <domain>/<name>@1.',
    };
  }

  const res = await registryJsonRequest({
    method: 'POST',
    apiPath: '/api/v0.1/publish',
    body: { contract: loaded.contract, tck: loaded.tck },
    registryUrl,
    token,
    tokenEnv,
    env,
  });
  return { ...res.data, ok: res.ok, status: res.status, registry: res.registry };
}

export async function registerFederatedDomain({
  wellKnownUrl,
  registryUrl = null,
  token = null,
  tokenEnv = 'HARNESS_SPI_TOKEN',
  env = process.env,
}: {
  readonly wellKnownUrl: string;
  readonly registryUrl?: string | null;
  readonly token?: string | null;
  readonly tokenEnv?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<FederateRegisterResult> {
  if (!wellKnownUrl) throw new Error('wellKnownUrl is required (e.g. https://acme.com/.well-known/harness-spi.json)');
  const res = await registryJsonRequest({
    method: 'POST',
    apiPath: '/api/v0.1/federate',
    body: { wellKnownUrl },
    registryUrl,
    token,
    tokenEnv,
    env,
  });
  return { ...res.data, status: res.status, registry: res.registry };
}

export async function deprecateContract(opts: DeprecateContractOptions): Promise<ContractDeprecationResult> {
  const slug = contractSlug(opts.contractId);
  const res = await registryJsonRequest({
    method: 'POST',
    apiPath: `/api/v0.1/contracts/${slug}/deprecate`,
    body: {
      reason: opts.reason ?? 'Deprecated',
      ...(opts.replacementId !== undefined ? { replacementId: opts.replacementId } : {}),
    },
    registryUrl: opts.registryUrl,
    token: opts.token,
    tokenEnv: opts.tokenEnv,
    env: opts.env,
  });
  return {
    ok: res.ok,
    status: res.status,
    registry: res.registry,
    contractId: typeof res.data.contractId === 'string' ? res.data.contractId : opts.contractId,
    reason: typeof res.data.reason === 'string' ? res.data.reason : opts.reason,
    replacementId:
      typeof res.data.replacementId === 'string' || res.data.replacementId === null
        ? res.data.replacementId
        : (opts.replacementId ?? null),
    deprecatedAt: typeof res.data.deprecatedAt === 'string' ? res.data.deprecatedAt : undefined,
    error: typeof res.data.error === 'string' ? res.data.error : undefined,
  };
}

export async function yankContractVersion(opts: YankContractVersionOptions): Promise<YankContractVersionResult> {
  const slug = contractSlug(opts.contractId);
  if (!parseSemver(opts.version)) {
    throw new Error(`Invalid SemVer version "${opts.version}"`);
  }
  const res = await registryJsonRequest({
    method: 'POST',
    apiPath: `/api/v0.1/contracts/${slug}/${opts.version}/yank`,
    body: { reason: opts.reason ?? 'Yanked' },
    registryUrl: opts.registryUrl,
    token: opts.token,
    tokenEnv: opts.tokenEnv,
    env: opts.env,
  });
  return {
    ok: res.ok,
    status: res.status,
    registry: res.registry,
    contractId: typeof res.data.contractId === 'string' ? res.data.contractId : opts.contractId,
    version: typeof res.data.version === 'string' ? res.data.version : opts.version,
    latest:
      typeof res.data.latest === 'string' || res.data.latest === null ? res.data.latest : undefined,
    reason: typeof res.data.reason === 'string' ? res.data.reason : opts.reason,
    yankedAt: typeof res.data.yankedAt === 'string' ? res.data.yankedAt : undefined,
    error: typeof res.data.error === 'string' ? res.data.error : undefined,
  };
}

export async function deleteContract(opts: DeleteContractOptions): Promise<DeleteContractResult> {
  const slug = contractSlug(opts.contractId);
  const res = await registryJsonRequest({
    method: 'DELETE',
    apiPath: `/api/v0.1/contracts/${slug}`,
    registryUrl: opts.registryUrl,
    token: opts.token,
    tokenEnv: opts.tokenEnv,
    env: opts.env,
  });
  return {
    ok: res.ok,
    status: res.status,
    registry: res.registry,
    contractId: typeof res.data.contractId === 'string' ? res.data.contractId : opts.contractId,
    deleted: typeof res.data.deleted === 'boolean' ? res.data.deleted : res.ok,
    error: typeof res.data.error === 'string' ? res.data.error : undefined,
  };
}

export async function unregisterFederatedDomain(opts: FederateDomainActionOptions): Promise<FederateUnregisterResult> {
  const domain = String(opts.domain || '').trim().toLowerCase();
  if (!domain) throw new Error('domain is required');
  const res = await registryJsonRequest({
    method: 'DELETE',
    apiPath: `/api/v0.1/federate/${encodeURIComponent(domain)}`,
    registryUrl: opts.registryUrl,
    token: opts.token,
    tokenEnv: opts.tokenEnv,
    env: opts.env,
  });
  return {
    ok: res.ok,
    status: res.status,
    registry: res.registry,
    domain: typeof res.data.domain === 'string' ? res.data.domain : domain,
    deleted: typeof res.data.deleted === 'boolean' ? res.data.deleted : res.ok,
    error: typeof res.data.error === 'string' ? res.data.error : undefined,
  };
}

export async function syncFederatedDomain(opts: FederateDomainActionOptions): Promise<FederateSyncResult> {
  const domain = String(opts.domain || '').trim().toLowerCase();
  if (!domain) throw new Error('domain is required');
  const res = await registryJsonRequest({
    method: 'POST',
    apiPath: `/api/v0.1/federate/${encodeURIComponent(domain)}/sync`,
    body: {},
    registryUrl: opts.registryUrl,
    token: opts.token,
    tokenEnv: opts.tokenEnv,
    env: opts.env,
  });
  return {
    ok: res.ok,
    status: res.status,
    registry: res.registry,
    domain: typeof res.data.domain === 'string' ? res.data.domain : domain,
    synced: typeof res.data.synced === 'number' ? res.data.synced : undefined,
    contracts: typeof res.data.contracts === 'number' ? res.data.contracts : undefined,
    error: typeof res.data.error === 'string' ? res.data.error : undefined,
  };
}

export async function registerPublisher(opts: RegisterPublisherOptions): Promise<RegisterPublisherResult> {
  const handle = String(opts.handle || '').trim();
  if (!handle) throw new Error('handle is required');
  const env = opts.env ?? process.env;
  const res = await registryJsonRequest({
    method: 'POST',
    apiPath: '/api/v0.1/auth/register',
    body: {
      handle,
      ...(opts.githubToken ? { githubToken: opts.githubToken } : {}),
      ...(opts.oidcJwt ? { oidcJwt: opts.oidcJwt } : {}),
      ...(opts.label ? { label: opts.label } : {}),
    },
    registryUrl: opts.registryUrl,
    token: opts.token,
    tokenEnv: opts.tokenEnv,
    env,
    includeStoredAuth: false,
  });

  const issuedToken = typeof res.data.token === 'string' && res.data.token.trim() ? res.data.token.trim() : undefined;
  const resolvedHandle = typeof res.data.handle === 'string' ? res.data.handle : handle;
  const trust = typeof res.data.trust === 'string' ? res.data.trust : undefined;
  const scopes = Array.isArray(res.data.scopes) ? res.data.scopes.map(String) : undefined;
  const tokenId = typeof res.data.tokenId === 'string' ? res.data.tokenId : undefined;
  const expiresAt =
    typeof res.data.expiresAt === 'string' || res.data.expiresAt === null ? res.data.expiresAt : undefined;

  let savedTo: string | null = null;
  if (res.ok && issuedToken && !opts.noSave) {
    savedTo = saveRegistryCredential(
      res.registry,
      {
        token: issuedToken,
        handle: resolvedHandle,
        ...(trust ? { trust } : {}),
        ...(scopes ? { scopes } : {}),
        ...(tokenId ? { tokenId } : {}),
        ...(opts.label ? { label: opts.label } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      },
      env,
    );
  }

  return {
    ok: res.ok,
    status: res.status,
    registry: res.registry,
    handle: resolvedHandle,
    publisherId: typeof res.data.publisherId === 'string' ? res.data.publisherId : undefined,
    trust,
    scopes,
    token: issuedToken,
    tokenId,
    expiresAt,
    savedTo,
    error: typeof res.data.error === 'string' ? res.data.error : undefined,
  };
}

export async function requestDomainChallenge(opts: RequestDomainChallengeOptions): Promise<DomainChallengeResult> {
  const domain = String(opts.domain || '').trim().toLowerCase();
  if (!domain) throw new Error('domain is required');
  const challengeType: DomainChallengeType = opts.challengeType ?? 'well-known';
  const res = await registryJsonRequest({
    method: 'POST',
    apiPath: '/api/v0.1/auth/domain/challenge',
    body: { domain, challengeType },
    registryUrl: opts.registryUrl,
    token: opts.token,
    tokenEnv: opts.tokenEnv,
    env: opts.env,
  });
  return {
    ok: res.ok,
    status: res.status,
    registry: res.registry,
    challengeId: typeof res.data.challengeId === 'string' ? res.data.challengeId : undefined,
    domain: typeof res.data.domain === 'string' ? res.data.domain : domain,
    challengeType: typeof res.data.challengeType === 'string' ? res.data.challengeType : challengeType,
    challengeToken: typeof res.data.challengeToken === 'string' ? res.data.challengeToken : undefined,
    verifyPath: typeof res.data.verifyPath === 'string' ? res.data.verifyPath : undefined,
    dnsRecord: typeof res.data.dnsRecord === 'string' ? res.data.dnsRecord : undefined,
    expiresAt: typeof res.data.expiresAt === 'string' ? res.data.expiresAt : undefined,
    error: typeof res.data.error === 'string' ? res.data.error : undefined,
  };
}

export async function verifyDomainChallenge(opts: VerifyDomainChallengeOptions): Promise<DomainVerifyResult> {
  const domain = String(opts.domain || '').trim().toLowerCase();
  if (!domain) throw new Error('domain is required');
  const res = await registryJsonRequest({
    method: 'POST',
    apiPath: '/api/v0.1/auth/domain/verify',
    body: {
      domain,
      ...(opts.challengeId ? { challengeId: opts.challengeId } : {}),
      ...(opts.challengeType ? { challengeType: opts.challengeType } : {}),
    },
    registryUrl: opts.registryUrl,
    token: opts.token,
    tokenEnv: opts.tokenEnv,
    env: opts.env,
  });
  return {
    ok: res.ok,
    status: res.status,
    registry: res.registry,
    verified: typeof res.data.verified === 'boolean' ? res.data.verified : res.ok,
    domain: typeof res.data.domain === 'string' ? res.data.domain : domain,
    trust: typeof res.data.trust === 'string' ? res.data.trust : undefined,
    scopes: Array.isArray(res.data.scopes) ? res.data.scopes.map(String) : undefined,
    error: typeof res.data.error === 'string' ? res.data.error : undefined,
  };
}

export async function createPublisherToken(opts: CreatePublisherTokenOptions = {}): Promise<CreatePublisherTokenResult> {
  const res = await registryJsonRequest({
    method: 'POST',
    apiPath: '/api/v0.1/auth/tokens',
    body: {
      ...(opts.label ? { label: opts.label } : {}),
      ...(opts.scopes ? { scopes: opts.scopes } : {}),
      ...(opts.expiresInDays !== undefined ? { expiresInDays: opts.expiresInDays } : {}),
      ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
    },
    registryUrl: opts.registryUrl,
    token: opts.token,
    tokenEnv: opts.tokenEnv,
    env: opts.env,
  });
  return {
    ok: res.ok,
    status: res.status,
    registry: res.registry,
    id: typeof res.data.id === 'string' ? res.data.id : undefined,
    token: typeof res.data.token === 'string' ? res.data.token : undefined,
    label: typeof res.data.label === 'string' || res.data.label === null ? res.data.label : undefined,
    scopes: Array.isArray(res.data.scopes) ? res.data.scopes.map(String) : undefined,
    expiresAt: typeof res.data.expiresAt === 'string' || res.data.expiresAt === null ? res.data.expiresAt : undefined,
    error: typeof res.data.error === 'string' ? res.data.error : undefined,
  };
}

export async function listPublisherTokens(opts: RegistryAuthActionOptions = {}): Promise<ListPublisherTokensResult> {
  const res = await registryJsonRequest({
    method: 'GET',
    apiPath: '/api/v0.1/auth/tokens',
    registryUrl: opts.registryUrl,
    token: opts.token,
    tokenEnv: opts.tokenEnv,
    env: opts.env,
  });
  const rawTokens = Array.isArray(res.data.tokens) ? res.data.tokens : [];
  const tokens: PublisherTokenSummary[] = rawTokens
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      id: String(item.id ?? ''),
      label: typeof item.label === 'string' || item.label === null ? item.label : undefined,
      scopes: Array.isArray(item.scopes) ? item.scopes.map(String) : undefined,
      expiresAt: typeof item.expiresAt === 'string' || item.expiresAt === null ? item.expiresAt : undefined,
      revokedAt: typeof item.revokedAt === 'string' || item.revokedAt === null ? item.revokedAt : undefined,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : undefined,
    }));
  return {
    ok: res.ok,
    status: res.status,
    registry: res.registry,
    tokens,
    error: typeof res.data.error === 'string' ? res.data.error : undefined,
  };
}

export async function revokePublisherToken(opts: RevokePublisherTokenOptions): Promise<RevokePublisherTokenResult> {
  const tokenId = String(opts.tokenId || '').trim();
  if (!tokenId) throw new Error('tokenId is required');
  const res = await registryJsonRequest({
    method: 'DELETE',
    apiPath: `/api/v0.1/auth/tokens?id=${encodeURIComponent(tokenId)}`,
    body: { id: tokenId, tokenId },
    registryUrl: opts.registryUrl,
    token: opts.token,
    tokenEnv: opts.tokenEnv,
    env: opts.env,
  });
  return {
    ok: res.ok,
    status: res.status,
    registry: res.registry,
    tokenId,
    revoked: typeof res.data.revoked === 'boolean' ? res.data.revoked : res.ok,
    error: typeof res.data.error === 'string' ? res.data.error : undefined,
  };
}

export async function publishProviderAttestation(
  opts: PublishProviderAttestationOptions,
): Promise<PublishProviderAttestationResult> {
  const { attestation } = opts;
  assertValidProviderId(attestation.providerId);
  assertValidContractId(attestation.contractId);
  if (!parseSemver(attestation.contractVersion)) {
    throw new Error(`Invalid SemVer contractVersion "${attestation.contractVersion}"`);
  }
  const res = await registryJsonRequest({
    method: 'POST',
    apiPath: '/api/v0.1/providers',
    body: attestation,
    registryUrl: opts.registryUrl,
    token: opts.token,
    tokenEnv: opts.tokenEnv,
    env: opts.env,
  });
  return {
    ok: res.ok,
    status: res.status,
    registry: res.registry,
    id: typeof res.data.id === 'string' ? res.data.id : undefined,
    providerId: typeof res.data.providerId === 'string' ? res.data.providerId : attestation.providerId,
    contractId: typeof res.data.contractId === 'string' ? res.data.contractId : attestation.contractId,
    contractVersion: typeof res.data.contractVersion === 'string' ? res.data.contractVersion : attestation.contractVersion,
    trust: typeof res.data.trust === 'string' ? res.data.trust : undefined,
    error: typeof res.data.error === 'string' ? res.data.error : undefined,
  };
}

function parseProviderAttestationItem(raw: Record<string, unknown>): RegistryProviderAttestationItem {
  return {
    id: typeof raw.id === 'string' ? raw.id : undefined,
    providerId: String(raw.providerId ?? raw.provider_id ?? raw.id ?? ''),
    contractId: String(raw.contractId ?? raw.contract_id ?? raw.contract ?? ''),
    contractVersion: String(raw.contractVersion ?? raw.contract_version ?? ''),
    pluginName: typeof raw.pluginName === 'string' ? raw.pluginName : typeof raw.plugin_name === 'string' ? raw.plugin_name : undefined,
    pluginVersion:
      typeof raw.pluginVersion === 'string' ? raw.pluginVersion : typeof raw.plugin_version === 'string' ? raw.plugin_version : undefined,
    repositoryUrl:
      typeof raw.repositoryUrl === 'string' || raw.repositoryUrl === null
        ? raw.repositoryUrl
        : typeof raw.repository_url === 'string'
          ? raw.repository_url
          : undefined,
    marketplace: typeof raw.marketplace === 'string' || raw.marketplace === null ? raw.marketplace : undefined,
    tckPassed: Boolean(raw.tckPassed ?? raw.tck_passed ?? false),
    tckChecksPassed:
      typeof raw.tckChecksPassed === 'number'
        ? raw.tckChecksPassed
        : typeof raw.tck_checks_passed === 'number'
          ? raw.tck_checks_passed
          : undefined,
    tckChecksTotal:
      typeof raw.tckChecksTotal === 'number'
        ? raw.tckChecksTotal
        : typeof raw.tck_checks_total === 'number'
          ? raw.tck_checks_total
          : undefined,
    tckSha256:
      typeof raw.tckSha256 === 'string' || raw.tckSha256 === null
        ? raw.tckSha256
        : typeof raw.tck_sha256 === 'string'
          ? raw.tck_sha256
          : undefined,
    publisherHandle:
      typeof raw.publisherHandle === 'string'
        ? raw.publisherHandle
        : typeof raw.publisher_handle === 'string'
          ? raw.publisher_handle
          : undefined,
    trust: typeof raw.trust === 'string' ? raw.trust : undefined,
    summary: typeof raw.summary === 'string' ? raw.summary : undefined,
    updatedAt:
      typeof raw.updatedAt === 'string' ? raw.updatedAt : typeof raw.updated_at === 'string' ? raw.updated_at : undefined,
  };
}

export async function fetchRegistryProviders(
  opts: FetchRegistryProvidersOptions = {},
): Promise<FetchRegistryProvidersResult> {
  const env = opts.env ?? process.env;
  const params = new URLSearchParams();
  if (opts.contract) params.set('contract', opts.contract);
  if (opts.trust) params.set('trust', opts.trust);
  if (opts.providerId) params.set('providerId', opts.providerId);
  if (opts.tckPassed !== undefined && opts.tckPassed !== null) params.set('tckPassed', String(opts.tckPassed));

  const hasFilters = Array.from(params.keys()).length > 0;
  const primaryPath = hasFilters ? `/api/v0.1/providers?${params.toString()}` : '/v0.1/providers/index.json';
  let res = await registryJsonRequest({
    method: 'GET',
    apiPath: primaryPath,
    registryUrl: opts.registryUrl,
    env,
    includeStoredAuth: false,
  });

  if (res.status === 404) {
    const fallbackPath = hasFilters ? '/v0.1/providers/index.json' : '/api/v0.1/providers';
    res = await registryJsonRequest({
      method: 'GET',
      apiPath: fallbackPath,
      registryUrl: opts.registryUrl,
      env,
      includeStoredAuth: false,
    });
  }

  const rawList = Array.isArray(res.data.items)
    ? res.data.items
    : Array.isArray(res.data.providers)
      ? res.data.providers
      : [];

  let items = rawList
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
    .map(parseProviderAttestationItem);

  if (hasFilters) {
    items = items.filter((item) => {
      if (opts.contract && item.contractId !== opts.contract) return false;
      if (opts.trust && item.trust !== opts.trust) return false;
      if (opts.providerId && item.providerId !== opts.providerId) return false;
      if (opts.tckPassed !== undefined && opts.tckPassed !== null && item.tckPassed !== opts.tckPassed) return false;
      return true;
    });
  }

  return {
    ok: res.ok,
    status: res.status,
    registry: res.registry,
    count: items.length,
    items,
    error: typeof res.data.error === 'string' ? res.data.error : undefined,
  };
}

export async function fetchRegistryFeed({
  registryUrl = null,
  env = process.env,
}: { readonly registryUrl?: string | null; readonly env?: NodeJS.ProcessEnv } = {}): Promise<RegistryFeedResult> {
  if (registryUrl || env.HARNESS_SPI_REGISTRY_URL || env.HARNESS_SPI_CATALOG_URL) {
    const base = resolveRegistryBase(registryUrl, env);
    try {
      const resp = await fetch(`${base}/v0.1/feed.json`, { signal: AbortSignal.timeout(5000) });
      if (resp.ok) {
        const body = (await resp.json()) as Record<string, unknown>;
        return { ...body, source: 'http', registry: base };
      }
    } catch {
      // fall through to client discovery
    }
  }
  const client = createCatalogClient({ env });
  const disc = await client.discoverCatalogs();
  return {
    ok: disc.ok,
    source: 'catalog-fallback',
    items: (disc.contracts || []).map((c) => ({
      contract: c.id,
      version: (c.version as string) || '1.0.0',
      trust: 'official',
      summary: c.summary,
    })),
  };
}
