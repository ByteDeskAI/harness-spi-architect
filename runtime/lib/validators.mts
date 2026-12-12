// Comprehensive Pluggable Contract & Framework Validation Engine for Harness SPI.
// Validates contracts (+ companion TCK), provider descriptors, plugin capabilities.json,
// wire/event envelopes, user/workspace bindings, and whole plugin repositories —
// always resolving referenced contracts directly from their authoritative local or remote Contract URI.
import fs from 'node:fs';
import { containsBinding } from './invocation-policy.mts';
import path from 'node:path';
import { checkDescriptorHealth, listProviders } from './container.mts';
import { lintContract } from './contracts-lifecycle.mts';
import {
  SUPPORTED_SPI_VERSIONS,
  checkDescriptorPermissions,
  isValidContractId,
  isValidProviderId,
  readJsonSafe,
  spiBindingsPath,
} from './paths.mts';
import {
  channelToDefaultVersion,
  contractVersionMatchesChannel,
  isValidSemver,
  isValidSemverRange,
} from './semver.mts';
import { SpiTckRunner, validateOutputSchema, type TckVerificationResult } from './tck.mts';
import type {
  CapabilitiesManifest,
  ContractJsonSchema,
  ContractModelDef,
  ContractSpecification,
  HealthCheckResult,
  PermissionCheckResult,
  ProviderDescriptor,
  TckSuite,
} from './types.mts';
import { ContractUriResolver } from './uri-resolver.mts';

const VALID_TRANSPORTS: readonly string[] = ['static', 'state', 'exec', 'ipc', 'hybrid'];
const VALID_IPC_PROTOCOLS: readonly string[] = ['unix', 'pipe', 'http', 'https', 'mcp-bridge'];
const VALID_CARDINALITIES: readonly string[] = ['singleton', 'collection', 'pipeline'];
const VALID_FAIL_MODES: readonly string[] = ['fail-open', 'fail-closed'];
const VALID_ERROR_CODES: readonly string[] = [
  'INVALID_REQUEST',
  'INVALID_PARAMS',
  'UNSUPPORTED_OP',
  'TIMEOUT',
  'SESSION_MISMATCH',
  'UNAVAILABLE',
  'PERMISSION_DENIED',
  'SCHEMA_MISMATCH',
  'INTERNAL',
];
const VALID_JSON_TYPES: readonly string[] = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];

export interface ValidationRuleResult {
  readonly errors?: readonly string[];
  readonly warnings?: readonly string[];
}

/**
 * Pluggable Validation Rule Base Class!
 * Subclass this and add to `SpiValidator` via `.addContractRule()`, `.addDescriptorRule()`,
 * or `.addCapabilitiesRule()` to enforce enterprise/org governance policies!
 */
export abstract class SpiValidationRule<TSubject> {
  abstract readonly id: string;
  abstract readonly description: string;

  abstract validate(subject: TSubject): Promise<ValidationRuleResult> | ValidationRuleResult;
}

export interface ContractValidationSubject {
  readonly contract: ContractSpecification;
  readonly tck: TckSuite | null;
  readonly resolvedUri: string;
}

export interface DescriptorValidationSubject {
  readonly descriptor: ProviderDescriptor;
  readonly file: string | null;
  readonly resolvedContractUri: string | null;
}

export interface CapabilitiesValidationSubject {
  readonly manifest: CapabilitiesManifest;
  readonly file: string;
}

export interface ValidationCheckItem {
  readonly id: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface ContractValidationResult {
  readonly ok: boolean;
  readonly target?: string;
  readonly contractId?: string | null;
  readonly version?: string | null;
  readonly resolvedUri?: string | null;
  readonly tckResolvedUri?: string | null;
  readonly locationKind?: string | null;
  readonly sha256?: string | null;
  readonly checks: ValidationCheckItem[];
  readonly errors: string[];
  readonly warnings: string[];
}

export interface DescriptorValidationResult {
  readonly ok: boolean;
  readonly file: string | null;
  readonly id?: string | null;
  readonly contract?: string | null;
  readonly contractVersion?: string | null;
  readonly resolvedContractUri?: string | null;
  readonly permissions?: PermissionCheckResult | null;
  readonly health?: HealthCheckResult;
  readonly errors: string[];
  readonly warnings: string[];
}

export interface ResolvedCapabilityContractRef {
  readonly ref: string;
  readonly contract: string;
  readonly version: string;
  readonly resolvedUri?: string;
  readonly locationKind?: string;
}

export interface CapabilitiesValidationResult {
  readonly ok: boolean;
  readonly file: string;
  readonly plugin: string | null;
  readonly version: string | null;
  readonly resolvedContracts: ResolvedCapabilityContractRef[];
  readonly errors: string[];
  readonly warnings: string[];
}

export interface EnvelopeValidateOptions {
  readonly kind?: 'auto' | 'request' | 'response' | 'event' | string;
  readonly contract?: string | null;
  readonly op?: string | null;
  readonly contractSpec?: ContractSpecification | null;
  readonly resolvedContractUri?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

export interface EnvelopeValidationResult {
  readonly ok: boolean;
  readonly file: string | null;
  readonly kind?: string;
  readonly resolvedContractUri?: string | null;
  readonly errors: string[];
  readonly warnings: string[];
}

export interface BindingsValidationResult {
  readonly ok: boolean;
  readonly scope: 'auto' | 'user' | 'workspace';
  readonly file: string;
  readonly errors: string[];
  readonly warnings: string[];
}

export interface PluginValidationResult {
  readonly ok: boolean;
  readonly pluginDir: string;
  readonly plugin: string | null;
  readonly version: string | null;
  readonly capabilities: CapabilitiesValidationResult;
  readonly workspaceBindings: BindingsValidationResult | null;
  readonly descriptorChecks: DescriptorValidationResult[];
  readonly tckResults: TckVerificationResult[];
  readonly errors: string[];
  readonly warnings: string[];
}

function validateMiniSchemaObject(schema: unknown, label: string, errors: string[]): void {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    errors.push(`${label} must be a JSON Schema object.`);
    return;
  }
  const s = schema as Record<string, unknown>;
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    for (const t of types) {
      if (!VALID_JSON_TYPES.includes(String(t))) errors.push(`${label} has invalid JSON Schema type "${String(t)}".`);
    }
  }
  if (s.required !== undefined && !Array.isArray(s.required)) {
    errors.push(`${label}.required must be an array of property names.`);
  }
  if (s.properties !== undefined && (typeof s.properties !== 'object' || Array.isArray(s.properties))) {
    errors.push(`${label}.properties must be an object.`);
  }
}

function validatePayloadAgainstSchema(
  payload: unknown,
  schema: unknown,
  label: string,
  errors: string[],
  models: Record<string, ContractModelDef> = {},
): void {
  if (!schema || typeof schema !== 'object') return;
  const errs = validateOutputSchema(payload, schema as ContractJsonSchema, { models, path: label });
  errors.push(...errs);
}

/**
 * Pluggable Framework Validator class backing all 6 validation domains
 * (contracts, descriptors, capabilities, envelopes, bindings, full plugins).
 */
export class SpiValidator {
  private readonly env: NodeJS.ProcessEnv;
  private readonly defaultCwd: string;
  private readonly uriResolver: ContractUriResolver;
  private readonly tckRunner: SpiTckRunner;
  private readonly contractRules: SpiValidationRule<ContractValidationSubject>[] = [];
  private readonly descriptorRules: SpiValidationRule<DescriptorValidationSubject>[] = [];
  private readonly capabilitiesRules: SpiValidationRule<CapabilitiesValidationSubject>[] = [];

  constructor({
    env = process.env,
    cwd = process.cwd(),
    uriResolver,
    tckRunner,
  }: {
    readonly env?: NodeJS.ProcessEnv;
    readonly cwd?: string;
    readonly uriResolver?: ContractUriResolver;
    readonly tckRunner?: SpiTckRunner;
  } = {}) {
    this.env = env;
    this.defaultCwd = cwd;
    this.uriResolver = uriResolver ?? new ContractUriResolver({ env, cwd });
    this.tckRunner = tckRunner ?? new SpiTckRunner({ env, workspaceRoot: cwd, uriResolver: this.uriResolver });
  }

  addContractRule(rule: SpiValidationRule<ContractValidationSubject>): this {
    this.contractRules.push(rule);
    return this;
  }

  addDescriptorRule(rule: SpiValidationRule<DescriptorValidationSubject>): this {
    this.descriptorRules.push(rule);
    return this;
  }

  addCapabilitiesRule(rule: SpiValidationRule<CapabilitiesValidationSubject>): this {
    this.capabilitiesRules.push(rule);
    return this;
  }

  async contract(
    target: string,
    { version = null, env = this.env, cwd = this.defaultCwd }: { readonly version?: string | null; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
  ): Promise<ContractValidationResult> {
    const resolution = this.uriResolver.resolve(target, { version, env, cwd });
    if (!resolution.ok) {
      return { ok: false, target, errors: [resolution.error], warnings: [], checks: [] };
    }

    const fetched = await this.uriResolver.fetchContract(target, { version, env, cwd });
    if (!fetched.ok || !fetched.contract) {
      return {
        ok: false,
        target,
        resolvedUri: fetched.resolvedUri || resolution.resolvedContractUri,
        locationKind: resolution.locationKind,
        errors: [fetched.error || 'Failed to fetch contract'],
        warnings: [],
        checks: [],
      };
    }

    const contract = fetched.contract;
    const tckRes = await this.uriResolver.fetchTck(target, { version: version || contract?.version || null, env, cwd });
    const tck = tckRes.ok && tckRes.suite ? tckRes.suite : null;

    const baseLint = lintContract({ contract, tck });
    const errors = [...baseLint.errors];
    const warnings = [...baseLint.warnings];
    const checks: ValidationCheckItem[] = [];

    if (contract.uri !== undefined) {
      const uStr = String(contract.uri);
      const validScheme =
        uStr.startsWith('https://') ||
        uStr.startsWith('file://') ||
        uStr.startsWith('spi://') ||
        /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//.test(uStr);
      if (!validScheme) errors.push(`Contract "uri" must use https://, file://, spi://, or loopback http:// (got "${uStr}").`);
    }

    if (contract.spiVersion && !SUPPORTED_SPI_VERSIONS.includes(String(contract.spiVersion) as (typeof SUPPORTED_SPI_VERSIONS)[number])) {
      errors.push(`Unsupported spiVersion "${contract.spiVersion}" (supported: ${SUPPORTED_SPI_VERSIONS.join(', ')}).`);
    }

    const reqFeatures = new Set(Array.isArray(contract.features?.required) ? contract.features.required : []);
    const optFeatures = new Set(Array.isArray(contract.features?.optional) ? contract.features.optional : []);
    const allFeatures = new Set([...reqFeatures, ...optFeatures]);

    for (const [opName, opDef] of Object.entries(contract.operations || {})) {
      if (!opDef || typeof opDef !== 'object') {
        errors.push(`Operation "${opName}" definition must be an object.`);
        continue;
      }
      if (opDef.inputSchema) validateMiniSchemaObject(opDef.inputSchema, `operations.${opName}.inputSchema`, errors);
      if (opDef.outputSchema) validateMiniSchemaObject(opDef.outputSchema, `operations.${opName}.outputSchema`, errors);
      if (opDef.feature && !allFeatures.has(opDef.feature)) {
        errors.push(`Operation "${opName}" references undeclared feature "${opDef.feature}" (add to features.required or features.optional).`);
      }
    }

    for (const [idx, ev] of (Array.isArray(contract.events) ? contract.events : []).entries()) {
      if (!ev || typeof ev.type !== 'string' || !/^[a-z][a-z0-9._-]+$/.test(ev.type)) {
        errors.push(`events[${idx}].type "${ev?.type}" must be a lowercase dotted identifier (e.g. "instruction.changed").`);
      }
      if (!ev?.summary) warnings.push(`events[${idx}] ("${ev?.type}") should include a descriptive summary.`);
    }

    if (tck) {
      for (const [idx, chk] of (Array.isArray(tck.checks) ? tck.checks : []).entries()) {
        if (!chk.id || !chk.op) errors.push(`tck.checks[${idx}] must declare both "id" and "op".`);
        if (chk.whenFeature && !allFeatures.has(chk.whenFeature)) {
          warnings.push(`tck.checks[${idx}] ("${chk.id}") references feature "${chk.whenFeature}" not listed in contract.features.`);
        }
        if (chk.expectOk && chk.op && !contract.operations?.[chk.op]) {
          errors.push(`tck.checks[${idx}] ("${chk.id}") targets operation "${chk.op}" not defined in contract.operations.`);
        }
        for (const a of chk.assertions || []) {
          if (!a.path) errors.push(`tck.checks[${idx}] ("${chk.id}") assertion missing "path".`);
          if (a.type && !VALID_JSON_TYPES.includes(a.type)) {
            errors.push(`tck.checks[${idx}] ("${chk.id}") assertion has invalid type "${a.type}".`);
          }
        }
      }
    }

    for (const rule of this.contractRules) {
      const out = await rule.validate({ contract, tck, resolvedUri: fetched.meta?.resolvedUri || resolution.resolvedContractUri });
      if (out.errors) errors.push(...out.errors.map((e) => `[${rule.id}] ${e}`));
      if (out.warnings) warnings.push(...out.warnings.map((w) => `[${rule.id}] ${w}`));
    }

    checks.push(
      { id: 'uri-resolved', passed: true, detail: `${fetched.meta?.resolvedUri} (${fetched.meta?.locationKind})` },
      {
        id: 'channel-and-semver',
        passed: !errors.some((e) => e.includes('SemVer') || e.includes('contract id') || e.includes('epoch')),
        detail: `${contract.id} v${contract.version}`,
      },
      {
        id: 'operations-schemas',
        passed: !errors.some((e) => e.startsWith('operations.')),
        detail: `${Object.keys(contract.operations || {}).length} operation(s)`,
      },
      {
        id: 'tck-companion',
        passed: Boolean(tck) && !errors.some((e) => e.startsWith('TCK') || e.startsWith('tck.')),
        detail: tck ? `${(tck.checks || []).length} check(s) (${tckRes.meta?.resolvedUri})` : 'missing companion tck.json',
      },
    );

    return {
      ok: errors.length === 0,
      contractId: contract.id || null,
      version: contract.version || null,
      resolvedUri: fetched.meta?.resolvedUri || null,
      tckResolvedUri: tckRes.ok ? tckRes.meta?.resolvedUri || null : null,
      locationKind: fetched.meta?.locationKind || null,
      sha256: fetched.meta?.sha256 || null,
      checks,
      errors,
      warnings,
    };
  }

  async descriptor(
    targetOrObj: string | ProviderDescriptor,
    {
      checkContract = true,
      env = this.env,
      cwd = this.defaultCwd,
    }: { readonly checkContract?: boolean; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
  ): Promise<DescriptorValidationResult> {
    let file: string | null = null;
    let desc: ProviderDescriptor | null = null;
    if (typeof targetOrObj === 'string') {
      file = path.resolve(cwd, targetOrObj);
      desc = readJsonSafe<ProviderDescriptor | null>(file, null);
      if (!desc) {
        return { ok: false, file, errors: [`Unreadable provider descriptor JSON: ${file}`], warnings: [] as string[] };
      }
    } else {
      desc = targetOrObj;
    }
    if (!desc || typeof desc !== 'object' || Array.isArray(desc)) {
      return { ok: false, file, errors: ['Provider descriptor must be a JSON object.'], warnings: [] as string[] };
    }

    const errors: string[] = [];
    const warnings: string[] = [];

    if (containsBinding(desc, env)) errors.push('Session bindings cannot be saved in provider descriptors.');
    if (!SUPPORTED_SPI_VERSIONS.includes(String(desc.spiVersion || '') as (typeof SUPPORTED_SPI_VERSIONS)[number])) {
      errors.push(`Invalid or missing spiVersion "${desc.spiVersion}" (expected one of: ${SUPPORTED_SPI_VERSIONS.join(', ')}).`);
    }
    if (!isValidContractId(desc.contract)) {
      errors.push(`Invalid contract channel ID "${desc.contract}".`);
    }
    if (!isValidProviderId(desc.id)) {
      errors.push(`Invalid provider id "${desc.id}".`);
    }
    const effectiveVersion = desc.contractVersion ? String(desc.contractVersion).trim() : channelToDefaultVersion(desc.contract);
    if (desc.contractVersion !== undefined) {
      if (!isValidSemver(desc.contractVersion)) {
        errors.push(`Invalid SemVer contractVersion "${desc.contractVersion}".`);
      } else if (isValidContractId(desc.contract) && !contractVersionMatchesChannel(desc.contract, desc.contractVersion)) {
        errors.push(`contractVersion "${desc.contractVersion}" does not match compatibility-epoch channel "${desc.contract}".`);
      }
    } else {
      warnings.push(`Descriptor omits "contractVersion"; legacy v0.1 default "${effectiveVersion}" assumed. Add "contractVersion" for v0.2+.`);
    }

    if (!VALID_TRANSPORTS.includes(desc.transport)) {
      errors.push(`Invalid transport "${desc.transport}" (valid: ${VALID_TRANSPORTS.join(', ')}).`);
    }
    if (desc.transport === 'exec' && !desc.exec?.command) errors.push('transport="exec" requires exec.command.');
    if (desc.transport === 'state' && !desc.state) errors.push('transport="state" requires state configuration object.');
    if (desc.transport === 'static' && !desc.static) errors.push('transport="static" requires static configuration object.');
    if (desc.transport === 'hybrid' && (!desc.transports || Object.keys(desc.transports).length === 0)) {
      errors.push('transport="hybrid" requires transports{} with at least one transport.');
    }

    const ipcCfg = desc.transport === 'ipc' ? desc.ipc : desc.transports?.ipc;
    if (ipcCfg) {
      if (!VALID_IPC_PROTOCOLS.includes(ipcCfg.protocol)) {
        errors.push(`Invalid ipc.protocol "${ipcCfg.protocol}" (valid: ${VALID_IPC_PROTOCOLS.join(', ')}).`);
      }
      if (ipcCfg.sessionBound !== undefined && typeof ipcCfg.sessionBound !== 'boolean') {
        errors.push('ipc.sessionBound must be a boolean.');
      }
      if (ipcCfg.sessionBound && (ipcCfg.protocol !== 'unix' || !ipcCfg.socketPath)) {
        errors.push('ipc.sessionBound requires a Unix socketPath.');
      }
      if (ipcCfg.protocol === 'http' && ipcCfg.endpoint) {
        try {
          const u = new URL(ipcCfg.endpoint);
          if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)) {
            errors.push(`Plaintext HTTP IPC endpoint must be loopback-only (got "${u.hostname}").`);
          }
        } catch {
          errors.push(`Invalid IPC endpoint URL "${ipcCfg.endpoint}".`);
        }
      }
    }

    let permissions: PermissionCheckResult | null = null;
    if (file) {
      permissions = checkDescriptorPermissions(file);
      if (!permissions.ok && ['exec', 'ipc', 'hybrid'].includes(desc.transport)) {
        errors.push(permissions.reason || 'Descriptor permissions check failed');
      }
    }
    const health: HealthCheckResult = checkDescriptorHealth(desc, env);
    if (!health.ok) warnings.push(`Health check warning (${health.status}): ${health.reason}`);

    let resolvedContractUri: string | null = null;
    if (checkContract && isValidContractId(desc.contract)) {
      const targetRef = desc.contractUri || desc.contract;
      const cRes = await this.uriResolver.fetchContract(targetRef, {
        version: desc.contractVersion || null,
        env,
        cwd,
      });
      if (!cRes.ok || !cRes.contract) {
        errors.push(`Failed to resolve contract "${targetRef}" from its URI: ${cRes.error}`);
      } else {
        resolvedContractUri = cRes.meta?.resolvedUri || null;
        const c = cRes.contract;
        const advertised = new Set(Array.isArray(desc.features) ? desc.features : []);
        for (const req of c.features?.required || []) {
          if (!advertised.has(req)) {
            errors.push(`Missing required feature "${req}" defined by ${c.id} (${resolvedContractUri}).`);
          }
        }
        if (Array.isArray(c.supportedTransports) && !c.supportedTransports.includes(desc.transport)) {
          errors.push(`Transport "${desc.transport}" is not allowed by ${c.id} (allowed: ${c.supportedTransports.join(', ')}).`);
        }
        if (desc.transport === 'hybrid' && desc.transports) {
          for (const subT of Object.keys(desc.transports)) {
            if (Array.isArray(c.supportedTransports) && !c.supportedTransports.includes(subT)) {
              errors.push(`Hybrid sub-transport "${subT}" is not allowed by ${c.id}.`);
            }
          }
        }
        if (desc.opRouting && typeof desc.opRouting === 'object') {
          for (const opName of Object.keys(desc.opRouting)) {
            if (c.operations && !c.operations[opName]) {
              warnings.push(`opRouting declares "${opName}" which is not in ${c.id} operations (custom extension op?).`);
            }
          }
        }
      }
    }

    for (const rule of this.descriptorRules) {
      const out = await rule.validate({ descriptor: desc, file, resolvedContractUri });
      if (out.errors) errors.push(...out.errors.map((e) => `[${rule.id}] ${e}`));
      if (out.warnings) warnings.push(...out.warnings.map((w) => `[${rule.id}] ${w}`));
    }

    return {
      ok: errors.length === 0,
      file,
      id: desc.id || null,
      contract: desc.contract || null,
      contractVersion: effectiveVersion,
      resolvedContractUri,
      permissions,
      health,
      errors,
      warnings,
    };
  }

  async capabilities(
    targetOrDir: string,
    {
      checkContracts = true,
      env = this.env,
      cwd = this.defaultCwd,
    }: { readonly checkContracts?: boolean; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
  ): Promise<CapabilitiesValidationResult> {
    const abs = path.resolve(cwd, targetOrDir);
    const file = fs.existsSync(abs) && fs.statSync(abs).isDirectory() ? path.join(abs, 'capabilities.json') : abs;
    const manifest = readJsonSafe<CapabilitiesManifest | null>(file, null);
    if (!manifest || typeof manifest !== 'object') {
      return {
        ok: false,
        file,
        plugin: null,
        version: null,
        errors: [`Unreadable capabilities manifest: ${file}`],
        warnings: [],
        resolvedContracts: [],
      };
    }

    const errors: string[] = [];
    const warnings: string[] = [];
    const resolvedContracts: ResolvedCapabilityContractRef[] = [];

    if (!SUPPORTED_SPI_VERSIONS.includes(String(manifest.spiVersion || '') as (typeof SUPPORTED_SPI_VERSIONS)[number])) {
      errors.push(`Invalid or missing spiVersion "${manifest.spiVersion}".`);
    }
    if (typeof manifest.plugin !== 'string' || !manifest.plugin.trim()) errors.push('Missing non-empty "plugin" name.');
    if (!isValidSemver(manifest.version)) errors.push(`Invalid plugin SemVer "version": "${manifest.version}".`);

    const contractCache = new Map<string, Awaited<ReturnType<ContractUriResolver['fetchContract']>>>();
    const resolveAndCache = async (ref: string, ver: string | null = null, range: string | null = null) => {
      const key = `${ref}|${ver || ''}|${range || ''}`;
      if (contractCache.has(key)) return contractCache.get(key)!;
      const res = await this.uriResolver.fetchContract(ref, { version: ver, range, env, cwd });
      contractCache.set(key, res);
      if (res.ok && res.contract) {
        resolvedContracts.push({
          ref,
          contract: res.contract.id,
          version: res.contract.version,
          resolvedUri: res.meta?.resolvedUri,
          locationKind: res.meta?.locationKind,
        });
      }
      return res;
    };

    for (const [idx, p] of (Array.isArray(manifest.provides) ? manifest.provides : []).entries()) {
      if (!isValidContractId(p?.contract)) {
        errors.push(`provides[${idx}].contract "${p?.contract}" is invalid.`);
        continue;
      }
      if (!isValidProviderId(p?.id)) errors.push(`provides[${idx}].id "${p?.id}" is invalid.`);
      if (p.contractVersion !== undefined) {
        if (!isValidSemver(p.contractVersion) || !contractVersionMatchesChannel(p.contract, p.contractVersion)) {
          errors.push(`provides[${idx}].contractVersion "${p.contractVersion}" does not match channel "${p.contract}".`);
        }
      } else {
        warnings.push(`provides[${idx}] (${p.contract}) omits "contractVersion"; add it for Harness SPI v0.2+.`);
      }
      if (checkContracts) {
        const cRes = await resolveAndCache(p.contractUri || p.contract, p.contractVersion || null, null);
        if (!cRes.ok || !cRes.contract) {
          errors.push(`provides[${idx}] contract "${p.contractUri || p.contract}" failed URI resolution: ${cRes.error}`);
        } else {
          const feats = new Set(Array.isArray(p.features) ? p.features : []);
          for (const req of cRes.contract.features?.required || []) {
            if (!feats.has(req)) errors.push(`provides[${idx}] ("${p.id}") missing required feature "${req}" of ${p.contract}.`);
          }
          const declaredTransports = [
            ...(Array.isArray(p.transports) ? p.transports : []),
            ...(typeof p.transport === 'string' ? [p.transport] : []),
          ];
          for (const t of declaredTransports) {
            if (Array.isArray(cRes.contract.supportedTransports) && !cRes.contract.supportedTransports.includes(t)) {
              errors.push(`provides[${idx}] transport "${t}" not supported by ${p.contract}.`);
            }
          }
        }
      }
    }

    for (const [idx, c] of (Array.isArray(manifest.consumes) ? manifest.consumes : []).entries()) {
      if (!isValidContractId(c?.contract)) {
        errors.push(`consumes[${idx}].contract "${c?.contract}" is invalid.`);
        continue;
      }
      if (c.contractRange !== undefined && !isValidSemverRange(c.contractRange)) {
        errors.push(`consumes[${idx}].contractRange "${c.contractRange}" is not a valid SemVer range.`);
      }
      if (c.cardinality && !VALID_CARDINALITIES.includes(c.cardinality)) {
        errors.push(`consumes[${idx}].cardinality "${c.cardinality}" is invalid.`);
      }
      if (checkContracts) {
        const cRes = await resolveAndCache(c.contractUri || c.contract, null, c.contractRange || null);
        if (!cRes.ok || !cRes.contract) {
          errors.push(`consumes[${idx}] contract "${c.contractUri || c.contract}" failed URI resolution: ${cRes.error}`);
        } else {
          const known = new Set([
            ...(cRes.contract.features?.required || []),
            ...(cRes.contract.features?.optional || []),
          ]);
          for (const rf of c.requiredFeatures || []) {
            if (known.size > 0 && !known.has(rf)) {
              errors.push(`consumes[${idx}] requires unknown feature "${rf}" on ${c.contract}.`);
            }
          }
        }
      }
    }

    for (const [idx, s] of (Array.isArray(manifest.subscribes) ? manifest.subscribes : []).entries()) {
      if (!isValidContractId(s?.contract)) {
        errors.push(`subscribes[${idx}].contract "${s?.contract}" is invalid.`);
        continue;
      }
      if (checkContracts) {
        const cRes = await resolveAndCache(s.contractUri || s.contract);
        if (!cRes.ok || !cRes.contract) {
          errors.push(`subscribes[${idx}] contract "${s.contractUri || s.contract}" failed URI resolution: ${cRes.error}`);
        } else {
          const knownEvents = new Set((cRes.contract.events || []).map((e) => e.type));
          for (const ev of s.events || []) {
            if (ev !== '*' && knownEvents.size > 0 && !knownEvents.has(ev)) {
              errors.push(`subscribes[${idx}] subscribes to unknown event "${ev}" on ${s.contract}.`);
            }
          }
        }
      }
    }

    for (const rule of this.capabilitiesRules) {
      const out = await rule.validate({ manifest, file });
      if (out.errors) errors.push(...out.errors.map((e) => `[${rule.id}] ${e}`));
      if (out.warnings) warnings.push(...out.warnings.map((w) => `[${rule.id}] ${w}`));
    }

    return {
      ok: errors.length === 0,
      file,
      plugin: manifest.plugin || null,
      version: manifest.version || null,
      resolvedContracts,
      errors,
      warnings,
    };
  }

  async envelope(
    targetOrObj: string | Record<string, unknown>,
    {
      kind = 'auto',
      contract = null,
      op = null,
      contractSpec = null,
      resolvedContractUri: prefetchedContractUri = null,
      env = this.env,
      cwd = this.defaultCwd,
    }: EnvelopeValidateOptions = {},
  ): Promise<EnvelopeValidationResult> {
    let obj: Record<string, unknown> | null = null;
    let file: string | null = null;
    if (typeof targetOrObj === 'string') {
      file = path.resolve(cwd, targetOrObj);
      obj = readJsonSafe<Record<string, unknown> | null>(file, null);
      if (!obj) return { ok: false, file, errors: [`Unreadable envelope JSON: ${file}`], warnings: [] as string[] };
    } else {
      obj = targetOrObj;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return { ok: false, file, errors: ['Envelope must be a JSON object.'], warnings: [] as string[] };
    }

    const detectedKind =
      kind !== 'auto'
        ? kind
        : typeof obj.ok === 'boolean'
          ? 'response'
          : typeof obj.type === 'string' && typeof obj.source === 'string'
            ? 'event'
            : 'request';

    const errors: string[] = [];
    const warnings: string[] = [];

    if (!SUPPORTED_SPI_VERSIONS.includes(String(obj.spi || '') as (typeof SUPPORTED_SPI_VERSIONS)[number])) {
      errors.push(`Envelope missing valid "spi" version (expected ${SUPPORTED_SPI_VERSIONS.join(' or ')}).`);
    }
    if (typeof obj.id !== 'string' || !obj.id.trim()) errors.push('Envelope missing non-empty string "id".');

    const contractRef = contract || contractSpec?.id || (typeof obj.contract === 'string' ? obj.contract : null);
    let resolvedContractUri: string | null = prefetchedContractUri ?? null;

    const resolveEnvelopeContract = async (
      ref: string,
      version: string | null,
    ): Promise<{ readonly contract: ContractSpecification | null; readonly resolvedUri: string | null; readonly error?: string }> => {
      if (contractSpec) {
        return { contract: contractSpec, resolvedUri: prefetchedContractUri ?? contractSpec.uri ?? null };
      }
      const cRes = await this.uriResolver.fetchContract(ref, { version, env, cwd });
      if (!cRes.ok || !cRes.contract) {
        return { contract: null, resolvedUri: null, error: cRes.error };
      }
      return { contract: cRes.contract, resolvedUri: cRes.meta?.resolvedUri || null };
    };

    if (detectedKind === 'request') {
      if (!isValidContractId(obj.contract)) errors.push(`Request envelope invalid "contract": "${String(obj.contract)}".`);
      if (obj.contractVersion !== undefined) {
        if (
          !isValidSemver(obj.contractVersion) ||
          (isValidContractId(obj.contract) && !contractVersionMatchesChannel(String(obj.contract), String(obj.contractVersion)))
        ) {
          errors.push(`Request envelope contractVersion "${String(obj.contractVersion)}" does not match "${String(obj.contract)}".`);
        }
      }
      if (typeof obj.op !== 'string' || !obj.op.trim()) errors.push('Request envelope missing non-empty string "op".');
      const context = obj.context;
      if (context && typeof context === 'object' && 'sessionBinding' in context) {
        if (typeof context.sessionBinding !== 'string' || !/^[0-9a-f]{64}$/.test(context.sessionBinding)
          || !('traceId' in context) || typeof context.traceId !== 'string' || !/^\d{13}_[0-9a-f]{32}$/.test(context.traceId)) {
          errors.push('Malformed session proof or nonce.');
        }
      }
      if (contractRef) {
        const resolved = await resolveEnvelopeContract(
          contractRef,
          typeof obj.contractVersion === 'string' ? obj.contractVersion : null,
        );
        if (!resolved.contract) {
          errors.push(`Could not resolve contract "${contractRef}": ${resolved.error}`);
        } else {
          resolvedContractUri = resolved.resolvedUri;
          const opDef = resolved.contract.operations?.[String(obj.op)];
          const models: Record<string, ContractModelDef> = {
            ...(resolved.contract.$defs ?? {}),
            ...(resolved.contract.models ?? {}),
          };
          if (!opDef) {
            errors.push(`Operation "${String(obj.op)}" is not defined in ${resolved.contract.id}.`);
          } else if (opDef.inputSchema) {
            validatePayloadAgainstSchema(obj.params || {}, opDef.inputSchema, `params(${String(obj.op)})`, errors, models);
          }
        }
      }
    } else if (detectedKind === 'response') {
      if (typeof obj.ok !== 'boolean') errors.push('Response envelope missing boolean "ok".');
      if (typeof obj.provider !== 'string' || !obj.provider.trim()) errors.push('Response envelope missing string "provider".');
      if (obj.ok === false) {
        const errObj = obj.error as { code?: string; message?: string } | undefined;
        if (!errObj || typeof errObj !== 'object') errors.push('Error response missing "error" object.');
        else {
          if (!VALID_ERROR_CODES.includes(String(errObj.code))) {
            errors.push(`Invalid response error.code "${String(errObj.code)}" (valid: ${VALID_ERROR_CODES.join(', ')}).`);
          }
          if (typeof errObj.message !== 'string') errors.push('Error response missing string error.message.');
        }
      } else if (contractRef && op) {
        const resolved = await resolveEnvelopeContract(contractRef, null);
        if (!resolved.contract) errors.push(`Could not resolve contract "${contractRef}": ${resolved.error}`);
        else {
          resolvedContractUri = resolved.resolvedUri;
          const opDef = resolved.contract.operations?.[op];
          const models: Record<string, ContractModelDef> = {
            ...(resolved.contract.$defs ?? {}),
            ...(resolved.contract.models ?? {}),
          };
          if (!opDef) errors.push(`Operation "${op}" is not defined in ${resolved.contract.id}.`);
          else if (opDef.outputSchema) validatePayloadAgainstSchema(obj.result, opDef.outputSchema, `result(${op})`, errors, models);
        }
      }
    } else if (detectedKind === 'event') {
      if (!isValidContractId(obj.contract)) errors.push(`Event envelope invalid "contract": "${String(obj.contract)}".`);
      if (typeof obj.type !== 'string' || !obj.type.trim()) errors.push('Event envelope missing "type".');
      if (typeof obj.source !== 'string' || !obj.source.trim()) errors.push('Event envelope missing "source".');
      if (typeof obj.time !== 'string' || Number.isNaN(Date.parse(obj.time))) errors.push('Event envelope missing valid ISO-8601 "time".');
      if (contractRef) {
        const resolved = await resolveEnvelopeContract(
          contractRef,
          typeof obj.contractVersion === 'string' ? obj.contractVersion : null,
        );
        if (!resolved.contract) errors.push(`Could not resolve contract "${contractRef}": ${resolved.error}`);
        else {
          resolvedContractUri = resolved.resolvedUri;
          const evList = resolved.contract.events || [];
          const known = new Set(evList.map((e) => e.type));
          if (known.size > 0 && !known.has(String(obj.type))) {
            errors.push(`Event type "${String(obj.type)}" is not declared by ${resolved.contract.id} (declared: ${[...known].join(', ')}).`);
          } else {
            const evSpec = evList.find((e) => e.type === String(obj.type));
            if (evSpec?.payload && obj.data !== undefined) {
              const models: Record<string, ContractModelDef> = {
                ...(resolved.contract.$defs ?? {}),
                ...(resolved.contract.models ?? {}),
              };
              validatePayloadAgainstSchema(obj.data, evSpec.payload, `event(${evSpec.type}).data`, errors, models);
            }
          }
        }
      }
    } else {
      errors.push(`Unknown envelope kind "${detectedKind}" (valid: request, response, event).`);
    }

    return {
      ok: errors.length === 0,
      file,
      kind: detectedKind,
      resolvedContractUri,
      errors,
      warnings,
    };
  }

  bindings(
    targetFile: string | null = null,
    {
      scope = 'auto',
      workspaceRoot = this.defaultCwd,
      env = this.env,
    }: { readonly scope?: 'auto' | 'user' | 'workspace'; readonly workspaceRoot?: string; readonly env?: NodeJS.ProcessEnv } = {},
  ): BindingsValidationResult {
    let file: string;
    let detectedScope: 'auto' | 'user' | 'workspace' = scope;
    if (targetFile) {
      file = path.resolve(workspaceRoot, targetFile);
      if (detectedScope === 'auto') {
        detectedScope = path.basename(file) === '.harness-spi.json' ? 'workspace' : 'user';
      }
    } else if (scope === 'workspace') {
      file = path.join(path.resolve(workspaceRoot), '.harness-spi.json');
    } else {
      file = spiBindingsPath(env);
      detectedScope = 'user';
    }

    const data = readJsonSafe<Record<string, unknown> | null>(file, null);
    if (!data || typeof data !== 'object') {
      return { ok: false, scope: detectedScope, file, errors: [`Bindings file missing or unreadable: ${file}`], warnings: [] as string[] };
    }

    const errors: string[] = [];
    const warnings: string[] = [];
    if (!SUPPORTED_SPI_VERSIONS.includes(String(data.spiVersion || '') as (typeof SUPPORTED_SPI_VERSIONS)[number])) {
      errors.push(`Invalid or missing spiVersion "${String(data.spiVersion)}".`);
    }

    const checkProviderRef = (val: string, label: string) => {
      if (val === 'builtin' || val === 'disabled' || val === 'auto') return;
      if (!isValidProviderId(val)) errors.push(`${label} has invalid provider ID "${val}".`);
    };

    if (detectedScope === 'workspace') {
      const allowedTop = new Set(['spiVersion', 'bindings', 'recommendedProviders']);
      for (const k of Object.keys(data)) {
        if (!allowedTop.has(k)) {
          errors.push(`Workspace .harness-spi.json rejects unknown top-level key "${k}" (untrusted-repo ID-only security rule).`);
        }
      }
      const allowedBindingKeys = new Set(['preferred', 'provider', 'contractRange', 'order', 'disabled', 'require', 'allowFallback']);
      const bindingsMap = (data.bindings || {}) as Record<string, Record<string, unknown>>;
      for (const [cid, b] of Object.entries(bindingsMap)) {
        if (!isValidContractId(cid)) errors.push(`Invalid contract channel ID "${cid}" in bindings.`);
        if (!b || typeof b !== 'object' || Array.isArray(b)) {
          errors.push(`bindings["${cid}"] must be an object.`);
          continue;
        }
        for (const k of Object.keys(b)) {
          if (!allowedBindingKeys.has(k)) {
            errors.push(`bindings["${cid}"] rejects disallowed key "${k}" (no executable commands/paths allowed in workspace bindings).`);
          }
        }
        if (typeof b.provider === 'string') checkProviderRef(b.provider, `bindings["${cid}"].provider`);
        for (const id of (Array.isArray(b.preferred) ? b.preferred : []) as string[]) checkProviderRef(id, `bindings["${cid}"].preferred`);
        for (const id of (Array.isArray(b.order) ? b.order : []) as string[]) checkProviderRef(id, `bindings["${cid}"].order`);
        for (const id of (Array.isArray(b.disabled) ? b.disabled : []) as string[]) checkProviderRef(id, `bindings["${cid}"].disabled`);
        if (b.contractRange !== undefined && !isValidSemverRange(b.contractRange)) {
          errors.push(`bindings["${cid}"].contractRange "${String(b.contractRange)}" is not a valid SemVer range.`);
        }
      }
    } else {
      if (!data.contracts || typeof data.contracts !== 'object') {
        errors.push('User bindings.json missing "contracts" object.');
      }
      const contractsMap = (data.contracts || {}) as Record<string, Record<string, unknown>>;
      for (const [cid, b] of Object.entries(contractsMap)) {
        if (!isValidContractId(cid)) errors.push(`Invalid contract channel ID "${cid}" in user bindings.`);
        if (!b || typeof b !== 'object') continue;
        if (typeof b.mode === 'string' && !VALID_CARDINALITIES.includes(b.mode)) errors.push(`contracts["${cid}"].mode "${b.mode}" is invalid.`);
        if (typeof b.failMode === 'string' && !VALID_FAIL_MODES.includes(b.failMode)) errors.push(`contracts["${cid}"].failMode "${b.failMode}" is invalid.`);
        if (typeof b.provider === 'string') checkProviderRef(b.provider, `contracts["${cid}"].provider`);
        for (const id of (Array.isArray(b.order) ? b.order : []) as string[]) checkProviderRef(id, `contracts["${cid}"].order`);
        for (const id of (Array.isArray(b.disabled) ? b.disabled : []) as string[]) checkProviderRef(id, `contracts["${cid}"].disabled`);
        if (b.contractRange !== undefined && !isValidSemverRange(b.contractRange)) {
          errors.push(`contracts["${cid}"].contractRange "${String(b.contractRange)}" is not a valid SemVer range.`);
        }
      }
    }

    return { ok: errors.length === 0, scope: detectedScope, file, errors, warnings };
  }

  async plugin(
    pluginDir: string,
    {
      runTck = false,
      env = this.env,
      cwd = this.defaultCwd,
    }: { readonly runTck?: boolean; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
  ): Promise<PluginValidationResult> {
    const absDir = path.resolve(cwd, pluginDir);
    const errors: string[] = [];
    const warnings: string[] = [];

    const capRes = await this.capabilities(absDir, { checkContracts: true, env, cwd: absDir });
    errors.push(...capRes.errors.map((e) => `[capabilities] ${e}`));
    warnings.push(...capRes.warnings.map((w) => `[capabilities] ${w}`));

    let workspaceBindings: BindingsValidationResult | null = null;
    const wsFile = path.join(absDir, '.harness-spi.json');
    if (fs.existsSync(wsFile)) {
      workspaceBindings = this.bindings(wsFile, { scope: 'workspace', workspaceRoot: absDir, env });
      errors.push(...workspaceBindings.errors.map((e) => `[.harness-spi.json] ${e}`));
      warnings.push(...workspaceBindings.warnings.map((w) => `[.harness-spi.json] ${w}`));
    }

    const descriptorChecks: DescriptorValidationResult[] = [];
    const tckResults: TckVerificationResult[] = [];
    const capJson = readJsonSafe<CapabilitiesManifest | null>(path.join(absDir, 'capabilities.json'), null);
    for (const p of capJson?.provides || []) {
      if (!isValidContractId(p?.contract) || !isValidProviderId(p?.id)) continue;
      const registered = listProviders(p.contract, { env }).find((entry) => entry.id === p.id);
      if (!registered) {
        warnings.push(`Provided "${p.contract}" provider "${p.id}" is not currently registered in ~/.config/harness-spi/.`);
        continue;
      }
      const dRes = await this.descriptor(registered.file, { checkContract: true, env, cwd: absDir });
      descriptorChecks.push(dRes);
      errors.push(...dRes.errors.map((e) => `[descriptor:${p.id}] ${e}`));
      warnings.push(...dRes.warnings.map((w) => `[descriptor:${p.id}] ${w}`));

      if (runTck) {
        const tRes = await this.tckRunner.verify({
          contractId: p.contractUri || p.contract,
          contractVersion: p.contractVersion || null,
          providerId: p.id,
          env,
          workspaceRoot: absDir,
        });
        tckResults.push(tRes);
        if (!tRes.ok) {
          errors.push(`[tck:${p.contract}/${p.id}] TCK failed (${tRes.error || `${tRes.summary?.failed} failed check(s)`}).`);
        }
      }
    }

    return {
      ok: errors.length === 0,
      pluginDir: absDir,
      plugin: capRes.plugin,
      version: capRes.version,
      capabilities: capRes,
      workspaceBindings,
      descriptorChecks,
      tckResults,
      errors,
      warnings,
    };
  }
}

export async function validateContractArtifact(
  target: string,
  opts: { readonly version?: string | null; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
): Promise<ContractValidationResult> {
  return new SpiValidator({ env: opts.env ?? process.env, cwd: opts.cwd ?? process.cwd() }).contract(target, opts);
}

export async function validateProviderDescriptor(
  targetOrObj: string | ProviderDescriptor,
  opts: { readonly checkContract?: boolean; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
): Promise<DescriptorValidationResult> {
  return new SpiValidator({ env: opts.env ?? process.env, cwd: opts.cwd ?? process.cwd() }).descriptor(targetOrObj, opts);
}

export async function validateCapabilitiesManifest(
  targetOrDir: string,
  opts: { readonly checkContracts?: boolean; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
): Promise<CapabilitiesValidationResult> {
  return new SpiValidator({ env: opts.env ?? process.env, cwd: opts.cwd ?? process.cwd() }).capabilities(targetOrDir, opts);
}

export async function validateWireOrEventEnvelope(
  targetOrObj: string | Record<string, unknown>,
  opts: EnvelopeValidateOptions = {},
): Promise<EnvelopeValidationResult> {
  return new SpiValidator({ env: opts.env ?? process.env, cwd: opts.cwd ?? process.cwd() }).envelope(targetOrObj, opts);
}

export function validateBindingsFile(
  targetFile: string | null = null,
  opts: { readonly scope?: 'auto' | 'user' | 'workspace'; readonly workspaceRoot?: string; readonly env?: NodeJS.ProcessEnv } = {},
): BindingsValidationResult {
  return new SpiValidator({ env: opts.env ?? process.env, cwd: opts.workspaceRoot ?? process.cwd() }).bindings(targetFile, opts);
}

export async function validatePluginRepo(
  pluginDir: string,
  opts: { readonly runTck?: boolean; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
): Promise<PluginValidationResult> {
  return new SpiValidator({ env: opts.env ?? process.env, cwd: opts.cwd ?? process.cwd() }).plugin(pluginDir, opts);
}
