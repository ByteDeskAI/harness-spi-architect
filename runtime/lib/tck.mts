// Generic Data-Driven Technology Compatibility Kit (TCK) Execution Engine.
// Executes ANY contract's HTTP/cached .tck.json suite against static, state, exec, ipc, or hybrid providers!
import path from 'node:path';
import { SpiCatalogClient } from './catalog-client.mts';
import { SpiContainer, checkDescriptorHealth, listProviders, type SpiContractInvoker } from './container.mts';
import { checkDescriptorPermissions, readJsonSafe } from './paths.mts';
import {
  channelToDefaultVersion,
  contractVersionMatchesChannel,
  isValidSemver,
  parseContractRef,
} from './semver.mts';
import type {
  ContractJsonSchema,
  ContractModelDef,
  ContractSpecification,
  ProviderDescriptor,
  ProviderEntry,
  TckAssertion,
  TransportInvokeResult,
} from './types.mts';
import { ContractUriResolver } from './uri-resolver.mts';

export interface SchemaValidationOptions {
  readonly models?: Record<string, ContractModelDef>;
  readonly path?: string;
}

export function resolveSchemaRef(
  ref: string,
  models: Record<string, ContractModelDef>,
): ContractJsonSchema | null {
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

function matchesSchemaPrimitiveType(value: unknown, expected: string): boolean {
  if (expected === 'null') return value === null;
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === expected;
}

function isOpenEnumSchema(schema: ContractJsonSchema): boolean {
  const model = schema as ContractModelDef;
  return (
    model.kind === 'open-enum' ||
    model.enumKind === 'open' ||
    schema['x-enumKind'] === 'open' ||
    schema['x-enum-kind'] === 'open' ||
    schema['x-open-enum'] === true
  );
}

function validateSchemaRecursive(
  value: unknown,
  schema: ContractJsonSchema,
  models: Record<string, ContractModelDef>,
  curPath: string,
  visitedRefs: Set<string>,
): string[] {
  const mergedModels: Record<string, ContractModelDef> = schema.$defs
    ? { ...models, ...schema.$defs }
    : models;

  if (typeof schema.$ref === 'string') {
    if (visitedRefs.has(schema.$ref)) {
      return [];
    }
    const target = resolveSchemaRef(schema.$ref, mergedModels);
    if (!target) {
      return [`${curPath}: unresolved schema $ref "${schema.$ref}"`];
    }
    const nextVisited = new Set(visitedRefs);
    nextVisited.add(schema.$ref);
    return validateSchemaRecursive(value, target, mergedModels, curPath, nextVisited);
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const branchErrors: string[][] = [];
    for (const branch of schema.oneOf) {
      const errs = validateSchemaRecursive(value, branch, mergedModels, curPath, visitedRefs);
      if (errs.length === 0) return [];
      branchErrors.push(errs);
    }
    return [`${curPath}: value did not match any oneOf branch (${branchErrors.map((e) => e[0]).join(' | ')})`];
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const branchErrors: string[][] = [];
    for (const branch of schema.anyOf) {
      const errs = validateSchemaRecursive(value, branch, mergedModels, curPath, visitedRefs);
      if (errs.length === 0) return [];
      branchErrors.push(errs);
    }
    return [`${curPath}: value did not match any anyOf branch (${branchErrors.map((e) => e[0]).join(' | ')})`];
  }

  if (schema.const !== undefined && value !== schema.const) {
    return [`${curPath}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`];
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const typeMatched = allowed.some((t) => matchesSchemaPrimitiveType(value, String(t)));
    if (!typeMatched) {
      return [
        `${curPath}: expected type ${JSON.stringify(schema.type)}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`,
      ];
    }
    if (value === null && allowed.includes('null')) {
      return [];
    }
  }

  if (Array.isArray(schema.enum)) {
    if (isOpenEnumSchema(schema)) {
      if (typeof value !== 'string') {
        return [`${curPath}: open-enum value must be a string (got ${typeof value})`];
      }
    } else if (!schema.enum.includes(value as string | number | boolean | null)) {
      return [`${curPath}: expected one of [${schema.enum.join(', ')}], got ${JSON.stringify(value)}`];
    }
  }

  const failures: string[] = [];

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      failures.push(`${curPath}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      failures.push(`${curPath}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (typeof schema.pattern === 'string') {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        failures.push(`${curPath}: string "${value}" does not match pattern /${schema.pattern}/`);
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      failures.push(`${curPath}: number ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      failures.push(`${curPath}: number ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value) && typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
    failures.push(`${curPath}: array length ${value.length} > maxItems ${schema.maxItems}`);
    return failures;
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      failures.push(...validateSchemaRecursive(value[i], schema.items, mergedModels, `${curPath}[${i}]`, visitedRefs));
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    for (const reqKey of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(rec, reqKey) || rec[reqKey] === undefined) {
        failures.push(`${curPath}: missing required property "${reqKey}"`);
      }
    }
    const props = schema.properties || {};
    for (const [propKey, propSchema] of Object.entries(props)) {
      if (!Object.prototype.hasOwnProperty.call(rec, propKey) || rec[propKey] === undefined) continue;
      failures.push(
        ...validateSchemaRecursive(rec[propKey], propSchema, mergedModels, `${curPath}.${propKey}`, visitedRefs),
      );
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(rec)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          failures.push(`${curPath}: unexpected additional property "${key}"`);
        }
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const [key, val] of Object.entries(rec)) {
        if (Object.prototype.hasOwnProperty.call(props, key)) continue;
        failures.push(
          ...validateSchemaRecursive(
            val,
            schema.additionalProperties,
            mergedModels,
            `${curPath}.${key}`,
            visitedRefs,
          ),
        );
      }
    }
  }

  return failures;
}

export function validateOutputSchema(
  value: unknown,
  schema: ContractJsonSchema | undefined,
  options: SchemaValidationOptions = {},
): string[] {
  if (!schema || typeof schema !== 'object') return [];
  const models = options.models ?? {};
  const rootPath = options.path ?? '$';
  return validateSchemaRecursive(value, schema, models, rootPath, new Set<string>());
}

export interface TckCheckOutcome {
  readonly id: string;
  readonly title: string;
  readonly op?: string;
  readonly transport?: string;
  readonly durationMs?: number;
  readonly passed: boolean;
  readonly skipped: boolean;
  readonly detail: string;
}

export interface TckVerificationResult {
  readonly ok: boolean;
  readonly contract: string;
  readonly contractVersion?: string;
  readonly tckVersion?: string;
  readonly tckUrl?: string | null;
  readonly tckResolvedUri?: string | null;
  readonly provider?: string;
  readonly transport?: string;
  readonly tckSource?: string;
  readonly error?: string;
  readonly summary?: {
    readonly total: number;
    readonly executed: number;
    readonly passed: number;
    readonly skipped: number;
    readonly failed: number;
  };
  readonly checks?: readonly TckCheckOutcome[];
}

export interface RunTckOptions {
  readonly contractId: string;
  readonly contractVersion?: string | null;
  readonly providerId?: string | null;
  readonly descriptorPath?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly workspaceRoot?: string;
}

function getPathValue(obj: unknown, dotPath: string): unknown {
  const parts = String(dotPath || '').split('.').filter(Boolean);
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

function evaluateAssertions(result: unknown, assertions: readonly TckAssertion[] = []): string[] {
  const failures: string[] = [];
  for (const a of assertions) {
    const val = getPathValue(result, a.path);
    if (a.exists && val === undefined) {
      failures.push(`Expected "${a.path}" to exist`);
      continue;
    }
    if (a.type === 'array' && !Array.isArray(val)) {
      failures.push(`Expected "${a.path}" to be an array (got ${typeof val})`);
    } else if (a.type === 'object' && (!val || typeof val !== 'object' || Array.isArray(val))) {
      failures.push(`Expected "${a.path}" to be an object (got ${Array.isArray(val) ? 'array' : typeof val})`);
    } else if (a.type === 'boolean' && typeof val !== 'boolean') {
      failures.push(`Expected "${a.path}" to be a boolean (got ${typeof val})`);
    } else if (a.type === 'string' && typeof val !== 'string') {
      failures.push(`Expected "${a.path}" to be a string (got ${typeof val})`);
    } else if (a.type === 'number' && typeof val !== 'number') {
      failures.push(`Expected "${a.path}" to be a number (got ${typeof val})`);
    } else if (a.type === 'integer' && (typeof val !== 'number' || !Number.isInteger(val))) {
      failures.push(`Expected "${a.path}" to be an integer (got ${JSON.stringify(val)})`);
    }
    if (Array.isArray(a.enum) && !a.enum.includes(val)) {
      failures.push(`Expected "${a.path}" to be one of [${a.enum.join(', ')}] (got ${JSON.stringify(val)})`);
    }
  }
  return failures;
}

export interface SpiTckRunnerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly workspaceRoot?: string;
  readonly catalogClient?: SpiCatalogClient;
  readonly container?: SpiContractInvoker;
  readonly uriResolver?: ContractUriResolver;
}

/**
 * Extensible Technology Compatibility Kit (TCK) verification runner.
 * Injectable with custom `SpiContractInvoker` (`SpiContainer`), `ContractUriResolver`, or `SpiCatalogClient`.
 */
export class SpiTckRunner {
  private readonly env: NodeJS.ProcessEnv;
  private readonly defaultWorkspaceRoot: string;
  private readonly catalogClient?: SpiCatalogClient;
  private readonly container?: SpiContractInvoker;
  private readonly uriResolver?: ContractUriResolver;

  constructor({
    env = process.env,
    workspaceRoot = process.cwd(),
    catalogClient,
    container,
    uriResolver,
  }: SpiTckRunnerOptions = {}) {
    this.env = env;
    this.defaultWorkspaceRoot = workspaceRoot;
    this.catalogClient = catalogClient;
    this.container = container;
    this.uriResolver = uriResolver;
  }

  async verify({
    contractId,
    contractVersion = null,
    providerId = null,
    descriptorPath = null,
    env = this.env,
    workspaceRoot = this.defaultWorkspaceRoot,
  }: RunTckOptions): Promise<TckVerificationResult> {
    const ref = parseContractRef(contractId);
    const channel = ref ? ref.contract : contractId;
    const requestedVersion = contractVersion || ref?.contractVersion || null;

    let entry: ProviderEntry | undefined;
    if (descriptorPath) {
      const abs = path.resolve(descriptorPath);
      const descriptor = readJsonSafe<ProviderDescriptor | null>(abs, null);
      if (!descriptor) {
        return { ok: false, contract: channel, error: `Unreadable descriptor file: ${abs}` };
      }
      entry = {
        contract: descriptor.contract || channel,
        id: descriptor.id,
        file: abs,
        descriptor,
        permissions: checkDescriptorPermissions(abs),
        health: checkDescriptorHealth(descriptor, env),
      };
    } else {
      const all = listProviders(channel, { env });
      entry = providerId ? all.find((p) => p.id === providerId) : all[0];
      if (!entry) {
        return {
          ok: false,
          contract: channel,
          error: providerId
            ? `Provider "${providerId}" is not registered for ${channel}`
            : `No provider registered for ${channel}`,
        };
      }
    }

    const explicitDescVersion = entry.descriptor.contractVersion ? String(entry.descriptor.contractVersion).trim() : null;
    const targetVersion: string = requestedVersion || explicitDescVersion || channelToDefaultVersion(channel) || '1.0.0';
    const tckLookupRef =
      contractId.startsWith('http://') || contractId.startsWith('https://') || contractId.startsWith('file://')
        ? contractId
        : entry.descriptor.contractUri || channel;

    const client = this.catalogClient ?? new SpiCatalogClient({ env, uriResolver: this.uriResolver });
    const suiteRes = await client.getTckSuite(tckLookupRef, { version: targetVersion, cwd: workspaceRoot });
    if (!suiteRes.ok || !suiteRes.suite) {
      return {
        ok: false,
        contract: channel,
        contractVersion: targetVersion,
        error: `Failed to load TCK suite for ${tckLookupRef} (${targetVersion}): ${suiteRes.error}`,
      };
    }
    const suite = suiteRes.suite;

    let contractSpec: ContractSpecification | null = null;
    try {
      const contractRes = await client.getContract(tckLookupRef, { version: targetVersion, cwd: workspaceRoot });
      if (contractRes.ok && contractRes.contract) {
        contractSpec = contractRes.contract;
      }
    } catch {
      contractSpec = null;
    }
    const contractModels: Record<string, ContractModelDef> = {
      ...(contractSpec?.$defs ?? {}),
      ...(contractSpec?.models ?? {}),
    };

    const container =
      this.container ?? new SpiContainer({ env, workspaceRoot, caller: 'harness-spi-tck@0.4.0' });
    const results: TckCheckOutcome[] = [];

    const needsStrictPerms = ['exec', 'ipc', 'hybrid'].includes(entry.descriptor.transport);
    results.push({
      id: 'descriptor-permissions',
      title: 'Descriptor permissions & ownership (0600, non-symlink, same UID)',
      passed: needsStrictPerms ? entry.permissions.ok : true,
      skipped: false,
      detail: entry.permissions.ok ? 'OK' : entry.permissions.reason || 'Permission check failed',
    });

    const versionValid = explicitDescVersion
      ? isValidSemver(explicitDescVersion) && contractVersionMatchesChannel(channel, explicitDescVersion)
      : true;
    results.push({
      id: 'contract-version-valid',
      title: `Declared contractVersion is valid SemVer matching epoch channel ${channel}`,
      passed: versionValid,
      skipped: false,
      detail: explicitDescVersion
        ? versionValid
          ? `OK (${explicitDescVersion})`
          : `Invalid or mismatched contractVersion "${explicitDescVersion}" for channel "${channel}"`
        : `Legacy v0.1 descriptor omits contractVersion; defaulted to ${targetVersion} (add contractVersion for v0.2)`,
    });

    const advertised = new Set(Array.isArray(entry.descriptor.features) ? entry.descriptor.features : []);
    const missingReq = (suite.requiredFeatures || []).filter((f) => !advertised.has(f));
    results.push({
      id: 'required-features',
      title: `Advertises required contract features (${(suite.requiredFeatures || []).join(', ') || 'none'})`,
      passed: missingReq.length === 0,
      skipped: false,
      detail: missingReq.length === 0 ? 'All required features present' : `Missing: ${missingReq.join(', ')}`,
    });

    results.push({
      id: 'descriptor-health',
      title: 'Provider health precheck passes',
      passed: entry.health.ok,
      skipped: false,
      detail: entry.health.ok ? entry.health.status : `${entry.health.status}: ${entry.health.reason}`,
    });

    for (const check of suite.checks || []) {
      if (check.whenFeature && !advertised.has(check.whenFeature)) {
        results.push({
          id: check.id,
          title: check.title,
          passed: true,
          skipped: true,
          detail: `Skipped (optional feature "${check.whenFeature}" not advertised)`,
        });
        continue;
      }

      const repeats = Math.max(1, Number(check.repeat) || 1);
      const params: Record<string, unknown> = { ...(check.params || {}) };
      if (params.repoRoot === '.') params.repoRoot = workspaceRoot;
      if (params.cwd === '.') params.cwd = workspaceRoot;

      const started = Date.now();
      let lastOut: TransportInvokeResult | null = null;
      let passed = true;
      let skipped = false;
      let skipReason = '';
      const issues: string[] = [];

      for (let i = 0; i < repeats; i += 1) {
        lastOut = await container.invokeDescriptor(entry, check.op, params);
        if (check.expectOk) {
          if (!lastOut.ok) {
            if (check.optional && !check.whenFeature && lastOut.error?.code === 'UNSUPPORTED_OP') {
              skipped = true;
              skipReason = `Skipped (optional operation "${check.op}" returned UNSUPPORTED_OP)`;
              break;
            }
            passed = false;
            issues.push(`Expected ok:true, got error ${lastOut.error?.code}: ${lastOut.error?.message}`);
            break;
          }
          const assertErrs = evaluateAssertions(lastOut.result, check.assertions || []);
          if (assertErrs.length > 0) {
            passed = false;
            issues.push(...assertErrs);
            break;
          }
          if (check.validateOutputSchema !== false && suite.validateOutputSchema !== false) {
            const opSchema = contractSpec?.operations?.[check.op]?.outputSchema;
            if (opSchema) {
              const schemaErrs = validateOutputSchema(lastOut.result, opSchema, {
                models: contractModels,
                path: check.op,
              });
              if (schemaErrs.length > 0) {
                passed = false;
                issues.push(...schemaErrs);
                break;
              }
            }
          }
        } else {
          if (lastOut.ok) {
            passed = false;
            issues.push('Expected structured error response (ok:false), got ok:true');
            break;
          }
          if (check.expectErrorCode && lastOut.error?.code !== check.expectErrorCode) {
            passed = false;
            issues.push(`Expected error.code "${check.expectErrorCode}", got "${lastOut.error?.code}"`);
            break;
          }
        }
      }
      const durationMs = Date.now() - started;
      if (!skipped && check.maxDurationMs && durationMs > check.maxDurationMs) {
        passed = false;
        issues.push(`Exceeded SLA (${durationMs}ms > ${check.maxDurationMs}ms)`);
      }

      results.push({
        id: check.id,
        title: check.title,
        op: check.op,
        transport: lastOut?.transport || entry.descriptor.transport,
        durationMs,
        passed,
        skipped,
        detail: skipped ? skipReason : passed ? 'OK' : issues.join('; '),
      });
    }

    const failed = results.filter((r) => !r.passed);
    const executed = results.filter((r) => !r.skipped);

    return {
      ok: failed.length === 0,
      contract: channel,
      contractVersion: targetVersion,
      tckVersion: suite.version || targetVersion,
      tckUrl: suiteRes.meta?.url || null,
      tckResolvedUri: suiteRes.meta?.resolvedUri || null,
      provider: entry.id,
      transport: entry.descriptor.transport,
      tckSource: suiteRes.meta?.source || 'catalog',
      summary: {
        total: results.length,
        executed: executed.length,
        passed: results.filter((r) => r.passed && !r.skipped).length,
        skipped: results.filter((r) => r.skipped).length,
        failed: failed.length,
      },
      checks: results,
    };
  }
}

export async function runTckVerification(opts: RunTckOptions): Promise<TckVerificationResult> {
  return new SpiTckRunner({ env: opts.env ?? process.env, workspaceRoot: opts.workspaceRoot ?? process.cwd() }).verify(opts);
}

export {
  verifyMessagingExchange, verifyMessagingMentions,
  type MessagingExchangeOptions, type MessagingExchangeResult, type MessagingMentionsOptions,
} from './messaging-tck.mts';
