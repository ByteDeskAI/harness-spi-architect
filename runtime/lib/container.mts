// Generic Extensible Level 0-4 Harness SPI IoC / DI Container (`SpiContainer<TRegistry>` + `SpiContainerBuilder`).
// Supports pluggable SpiTransport subclasses, SpiPipelineStrategy subclasses, SpiInvocationMiddleware,
// 6-tier DI precedence, Option C SemVer contractRange filtering, and full explain() traces.
import crypto from 'node:crypto';
import { containsBinding, isMessagingWrite, mentionFeatureError, requiresBoundSocket, requiresMentions } from './invocation-policy.mts';
import fs from 'node:fs';
import path from 'node:path';
import {
  PACKAGE_VERSION,
  SPI_VERSION,
  assertValidContractId,
  assertValidProviderId,
  checkDescriptorPermissions,
  contractProvidersDir,
  contractToEnvVar,
  expandTilde,
  hashFileSha256,
  readJsonSafe,
  resolveProviderEntrypointFile,
  resolveSpiHome,
  spiBindingsPath,
  spiConfigPath,
  writeJsonAtomic,
} from './paths.mts';
import {
  channelToDefaultVersion,
  compareSemver,
  contractVersionMatchesChannel,
  isValidSemver,
  isValidSemverRange,
  satisfiesSemver,
} from './semver.mts';
import {
  CircuitBreakerMiddleware,
  PipelineStrategyRegistry,
  type InvocationMiddlewareContext,
  type SpiInvocationMiddleware,
  type SpiPipelineStrategy,
} from './strategies.mts';
import { TransportRegistry, type SpiTransport } from './transports.mts';
import type {
  AnyInjectedProviderEntry,
  AnyInjectedProviderValue,
  Cardinality,
  CollectionInvocationItem,
  CollectionInvocationResult,
  ContractRegistryMap,
  DynamicInjectedProvider,
  DynamicInjectedProviderEntry,
  ExplainReport,
  FailMode,
  HealthCheckResult,
  InjectedProviderEntry,
  InjectedProvidersMap,
  LockfileEnforcementMode,
  LockfileViolation,
  PermissionCheckResult,
  PipelineInvocationResult,
  PipelinePolicy,
  ProviderDescriptor,
  ProviderEntry,
  ProviderInvokeOutcome,
  RegistryLockfile,
  ResolutionCandidateTrace,
  ResolutionTier,
  SingletonInvocationResult,
  SpiConfig,
  SpiContractDef,
  SpiContractRegistry,
  SpiError,
  TransportInvokeResult,
  UserBindingsFile,
  UserContractBinding,
  WireRequestContext,
  WorkspaceBindingsFile,
  WorkspaceContractBinding,
} from './types.mts';

export interface WriteUserBindingsResult {
  readonly ok: true;
  readonly file: string;
  readonly bindings: UserBindingsFile;
}

export interface WorkspaceBindingsRecord {
  readonly file: string;
  readonly bindings: Record<string, WorkspaceContractBinding>;
  readonly recommendedProviders: NonNullable<WorkspaceBindingsFile['recommendedProviders']>;
}

export interface BindContractResult {
  readonly ok: true;
  readonly scope: 'user' | 'workspace';
  readonly file: string;
  readonly contract: string;
  readonly binding: UserContractBinding | WorkspaceContractBinding;
}

export interface RegisterProviderResult {
  readonly ok: true;
  readonly file: string;
  readonly descriptor: ProviderDescriptor;
}

export interface UnregisterProviderSuccess {
  readonly ok: true;
  readonly contract: string;
  readonly id: string;
  readonly removed: string;
}

export interface UnregisterProviderFailure {
  readonly ok: false;
  readonly error: string;
}

export type UnregisterProviderResult = UnregisterProviderSuccess | UnregisterProviderFailure;

function normalizeInjectedEntry<TContract extends SpiContractDef>(
  entry: InjectedProviderEntry<TContract> | DynamicInjectedProviderEntry | AnyInjectedProviderEntry,
): readonly DynamicInjectedProvider[] {
  const rawList: readonly unknown[] = Array.isArray(entry) ? entry : [entry];
  return rawList.map((raw) => {
    const item = raw as AnyInjectedProviderValue;
    // Preserve handler identity for bound calls, including replacements on
    // an injected instance. Dispatch the exact method selected at resolution.
    let handler = item.invoke;
    let invoke = handler.bind(item);
    return {
      id: item.id,
      contractVersion: item.contractVersion,
      features: item.features,
      priority: item.priority,
      stage: item.stage,
      get invoke(): DynamicInjectedProvider['invoke'] {
        const current = item.invoke;
        if (current !== handler) {
          handler = current;
          invoke = current.bind(item);
        }
        return invoke;
      },
    };
  });
}

export function readSpiConfig({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}): SpiConfig {
  const data = readJsonSafe<Partial<SpiConfig> | null>(spiConfigPath(env), null);
  return {
    spiVersion: SPI_VERSION,
    catalogMode: data?.catalogMode || 'http-with-cache',
    catalogs: Array.isArray(data?.catalogs) ? data.catalogs : [],
    timeouts: {
      stateMs: Number(data?.timeouts?.stateMs) || 200,
      ipcMs: Number(data?.timeouts?.ipcMs) || 1500,
      execMs: Number(data?.timeouts?.execMs) || 3000,
    },
    ...(data && typeof data === 'object' ? data : {}),
  } as SpiConfig;
}

// --- Stat-Invalidated In-Memory Caches for Descriptors, Directories & Bindings ---

interface StatSignature {
  readonly ino: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
  readonly mode: number;
  readonly uid: number;
  readonly isSymlink: boolean;
}

interface DirListingCacheEntry {
  readonly ino: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly entries: readonly string[];
}

interface DescriptorFileCacheEntry {
  readonly stat: StatSignature;
  readonly descriptor: ProviderDescriptor | null;
  readonly permissions: PermissionCheckResult;
}

interface UserBindingsCacheEntry {
  readonly stat: StatSignature;
  readonly bindings: UserBindingsFile;
}

interface WorkspaceBindingsCacheEntry {
  readonly stat: StatSignature;
  readonly record: WorkspaceBindingsRecord | null;
}

interface WorkspaceLockfileCacheEntry {
  readonly stat: StatSignature;
  readonly lockfile: RegistryLockfile | null;
}

const DEFAULT_TRANSPORT_REGISTRY = TransportRegistry.createDefault();
const contractsDirCache = new Map<string, DirListingCacheEntry>();
const providersDirFilesCache = new Map<string, DirListingCacheEntry>();
const descriptorFileCache = new Map<string, DescriptorFileCacheEntry>();
const userBindingsCache = new Map<string, UserBindingsCacheEntry>();
const workspaceBindingsCache = new Map<string, WorkspaceBindingsCacheEntry>();
const workspaceLockfileCache = new Map<string, WorkspaceLockfileCacheEntry>();

function readLstatSignature(filePath: string): StatSignature | null {
  try {
    const st = fs.lstatSync(filePath);
    return {
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      mode: st.mode,
      uid: st.uid,
      isSymlink: st.isSymbolicLink(),
    };
  } catch {
    return null;
  }
}

function readDirStat(dirPath: string): fs.Stats | null {
  try {
    const st = fs.statSync(dirPath);
    return st.isDirectory() ? st : null;
  } catch {
    return null;
  }
}

function sameStatSignature(a: StatSignature, b: StatSignature): boolean {
  return (
    a.ino === b.ino &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.isSymlink === b.isSymlink
  );
}

function cloneUserContracts(contracts: Record<string, UserContractBinding>): Record<string, UserContractBinding> {
  const out: Record<string, UserContractBinding> = {};
  for (const [key, val] of Object.entries(contracts)) {
    out[key] = {
      ...val,
      ...(Array.isArray(val.order) ? { order: [...val.order] } : {}),
      ...(Array.isArray(val.disabled) ? { disabled: [...val.disabled] } : {}),
    };
  }
  return out;
}

function cloneWorkspaceBindings(
  bindings: Record<string, WorkspaceContractBinding>,
): Record<string, WorkspaceContractBinding> {
  const out: Record<string, WorkspaceContractBinding> = {};
  for (const [key, val] of Object.entries(bindings)) {
    out[key] = {
      ...val,
      ...(Array.isArray(val.preferred) ? { preferred: [...val.preferred] } : {}),
      ...(Array.isArray(val.order) ? { order: [...val.order] } : {}),
      ...(Array.isArray(val.disabled) ? { disabled: [...val.disabled] } : {}),
      ...(Array.isArray(val.require) ? { require: [...val.require] } : {}),
    };
  }
  return out;
}

export function clearContainerCache(): void {
  contractsDirCache.clear();
  providersDirFilesCache.clear();
  descriptorFileCache.clear();
  userBindingsCache.clear();
  workspaceBindingsCache.clear();
  workspaceLockfileCache.clear();
}

function normalizeLockfileMode(
  explicit: LockfileEnforcementMode | string | null | undefined,
  env: NodeJS.ProcessEnv,
): LockfileEnforcementMode {
  const raw = (explicit ?? env.HARNESS_SPI_LOCKFILE_MODE ?? 'off').trim().toLowerCase();
  if (raw === 'strict' || raw === 'warn' || raw === 'off') return raw;
  return 'off';
}

interface LoadedWorkspaceLockfile {
  readonly status: 'ok' | 'missing' | 'invalid';
  readonly path: string;
  readonly lockfile: RegistryLockfile | null;
}

function readWorkspaceLockfile(lockfilePath: string): LoadedWorkspaceLockfile {
  const abs = path.resolve(lockfilePath);
  const sig = readLstatSignature(abs);
  if (!sig) {
    workspaceLockfileCache.delete(abs);
    return { status: 'missing', path: abs, lockfile: null };
  }
  const cached = workspaceLockfileCache.get(abs);
  if (cached && sameStatSignature(cached.stat, sig)) {
    return cached.lockfile
      ? { status: 'ok', path: abs, lockfile: cached.lockfile }
      : { status: 'invalid', path: abs, lockfile: null };
  }
  const data = readJsonSafe<Partial<RegistryLockfile> | null>(abs, null);
  const valid = Boolean(data && data.contracts && typeof data.contracts === 'object' && !Array.isArray(data.contracts));
  const lockfile = valid ? (data as RegistryLockfile) : null;
  workspaceLockfileCache.set(abs, { stat: sig, lockfile });
  return lockfile
    ? { status: 'ok', path: abs, lockfile }
    : { status: 'invalid', path: abs, lockfile: null };
}

export function readUserBindings({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}): UserBindingsFile {
  const file = path.resolve(spiBindingsPath(env));
  const sig = readLstatSignature(file);
  if (!sig) {
    userBindingsCache.delete(file);
    return { spiVersion: SPI_VERSION, contracts: {} };
  }
  const cached = userBindingsCache.get(file);
  if (cached && sameStatSignature(cached.stat, sig)) {
    return {
      spiVersion: cached.bindings.spiVersion,
      contracts: cloneUserContracts(cached.bindings.contracts),
      ...(cached.bindings.updatedAt ? { updatedAt: cached.bindings.updatedAt } : {}),
    };
  }
  const data = readJsonSafe<Partial<UserBindingsFile> | null>(file, null);
  const contracts = data?.contracts && typeof data.contracts === 'object' ? data.contracts : {};
  const normalized: UserBindingsFile = {
    spiVersion: SPI_VERSION,
    contracts: cloneUserContracts(contracts),
    ...(typeof data?.updatedAt === 'string' ? { updatedAt: data.updatedAt } : {}),
  };
  userBindingsCache.set(file, { stat: sig, bindings: normalized });
  return {
    spiVersion: normalized.spiVersion,
    contracts: cloneUserContracts(normalized.contracts),
    ...(normalized.updatedAt ? { updatedAt: normalized.updatedAt } : {}),
  };
}

export function writeUserBindings(
  bindings: Partial<UserBindingsFile>,
  { env = process.env }: { readonly env?: NodeJS.ProcessEnv } = {},
): WriteUserBindingsResult {
  const file = path.resolve(spiBindingsPath(env));
  const payload: UserBindingsFile = {
    spiVersion: SPI_VERSION,
    contracts: bindings?.contracts && typeof bindings.contracts === 'object' ? bindings.contracts : {},
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(file, payload);
  userBindingsCache.delete(file);
  return { ok: true, file: spiBindingsPath(env), bindings: payload };
}

export function readWorkspaceBindings(
  workspaceRoot: string | null | undefined,
): WorkspaceBindingsRecord | null {
  if (!workspaceRoot) return null;
  const file = path.join(path.resolve(workspaceRoot), '.harness-spi.json');
  const sig = readLstatSignature(file);
  if (!sig) {
    workspaceBindingsCache.delete(file);
    return null;
  }
  const cached = workspaceBindingsCache.get(file);
  if (cached && sameStatSignature(cached.stat, sig)) {
    if (!cached.record) return null;
    return {
      file: cached.record.file,
      bindings: cloneWorkspaceBindings(cached.record.bindings),
      recommendedProviders: cached.record.recommendedProviders.map((item) => ({ ...item })),
    };
  }
  const data = readJsonSafe<Partial<WorkspaceBindingsFile> | null>(file, null);
  if (!data || typeof data !== 'object') {
    workspaceBindingsCache.set(file, { stat: sig, record: null });
    return null;
  }
  const record: WorkspaceBindingsRecord = {
    file,
    bindings: cloneWorkspaceBindings(data.bindings || {}),
    recommendedProviders: (data.recommendedProviders || []).map((item) => ({ ...item })),
  };
  workspaceBindingsCache.set(file, { stat: sig, record });
  return {
    file: record.file,
    bindings: cloneWorkspaceBindings(record.bindings),
    recommendedProviders: record.recommendedProviders.map((item) => ({ ...item })),
  };
}

export interface BindContractOptions {
  provider?: string | null;
  contractRange?: string | null;
  order?: readonly string[] | null;
  disabled?: readonly string[] | null;
  mode?: Cardinality | null;
  failMode?: FailMode | null;
  scope?: 'user' | 'workspace';
  workspaceRoot?: string | null;
  env?: NodeJS.ProcessEnv;
}

export function bindContract(
  contractId: string,
  {
    provider = null,
    contractRange = null,
    order = null,
    disabled = null,
    mode = null,
    failMode = null,
    scope = 'user',
    workspaceRoot = null,
    env = process.env,
  }: BindContractOptions = {},
): BindContractResult {
  assertValidContractId(contractId);
  if (provider !== null && provider !== 'builtin' && provider !== 'disabled' && provider !== 'auto') {
    assertValidProviderId(provider);
  }
  if (contractRange !== null && contractRange !== '' && contractRange !== 'auto' && !isValidSemverRange(contractRange)) {
    throw new Error(`Invalid SemVer contractRange "${contractRange}"`);
  }

  if (scope === 'workspace') {
    if (!workspaceRoot) throw new Error('workspaceRoot is required when scope is "workspace"');
    const file = path.join(path.resolve(workspaceRoot), '.harness-spi.json');
    const current = readJsonSafe<WorkspaceBindingsFile>(file, { spiVersion: SPI_VERSION, bindings: {} });
    current.bindings = current.bindings || {};
    const next: WorkspaceContractBinding = { ...(current.bindings[contractId] || {}) };
    if (provider === 'auto') {
      delete next.preferred;
      delete next.provider;
    } else if (provider !== null) {
      next.preferred = [provider];
    }
    if (contractRange === '' || contractRange === 'auto') delete next.contractRange;
    else if (contractRange !== null) next.contractRange = contractRange;
    if (Array.isArray(order)) next.order = order.map((id) => assertValidProviderId(id));
    if (Array.isArray(disabled)) next.disabled = disabled.map((id) => assertValidProviderId(id));
    current.bindings[contractId] = next;
    fs.writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
    workspaceBindingsCache.delete(file);
    return { ok: true, scope: 'workspace', file, contract: contractId, binding: next };
  }

  const current = readUserBindings({ env });
  const next: UserContractBinding = { ...(current.contracts[contractId] || {}) };
  if (mode) next.mode = mode;
  if (provider === 'auto') {
    delete next.provider;
  } else if (provider !== null) {
    next.provider = provider;
  }
  if (contractRange === '' || contractRange === 'auto') delete next.contractRange;
  else if (contractRange !== null) next.contractRange = contractRange;
  if (Array.isArray(order)) next.order = order.map((id) => assertValidProviderId(id));
  if (Array.isArray(disabled)) next.disabled = disabled.map((id) => assertValidProviderId(id));
  if (failMode) next.failMode = failMode;
  current.contracts[contractId] = next;
  const saved = writeUserBindings(current, { env });
  userBindingsCache.delete(path.resolve(saved.file));
  return { ok: true, scope: 'user', file: saved.file, contract: contractId, binding: next };
}

export function listRegisteredContracts({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}): string[] {
  const dir = path.resolve(resolveSpiHome(env), 'contracts');
  const dirStat = readDirStat(dir);
  if (!dirStat) {
    contractsDirCache.delete(dir);
    return [];
  }
  const cached = contractsDirCache.get(dir);
  if (cached && cached.ino === dirStat.ino && cached.mtimeMs === dirStat.mtimeMs && cached.ctimeMs === dirStat.ctimeMs) {
    return [...cached.entries];
  }
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory()) continue;
    out.push(ent.name.replace(/__/g, '/'));
  }
  contractsDirCache.set(dir, {
    ino: dirStat.ino,
    mtimeMs: dirStat.mtimeMs,
    ctimeMs: dirStat.ctimeMs,
    entries: out,
  });
  return [...out];
}

export function checkDescriptorHealth(
  descriptor: ProviderDescriptor,
  env: NodeJS.ProcessEnv = process.env,
  transports: TransportRegistry = DEFAULT_TRANSPORT_REGISTRY,
): HealthCheckResult {
  const socket = descriptor.transport === 'ipc' ? descriptor.ipc : descriptor.transports?.ipc;
  const unbound = socket && requiresBoundSocket(descriptor.contract, socket) && socket.sessionBound !== true;
  if (unbound && descriptor.transport === 'ipc') {
    return { ok: false, status: 'invalid', reason: 'session binding required' };
  }
  // Let the IPC driver check the derived session path. A missing daemon must
  // not disqualify the exec route of a hybrid descriptor.
  const driverChecksSocket = descriptor.health?.mode === 'socket-exists'
    && (socket?.sessionBound || unbound) && socket.socketPath === descriptor.health.path;
  if (!driverChecksSocket &&
    (descriptor.health?.mode === 'file-exists' || descriptor.health?.mode === 'socket-exists') &&
    descriptor.health.path
  ) {
    const p = expandTilde(descriptor.health.path, env);
    if (!fs.existsSync(p)) {
      const label = descriptor.health.mode === 'socket-exists' ? 'missing socket' : 'missing file';
      return { ok: false, status: 'stale', reason: `${label}: ${p}` };
    }
  }

  if (descriptor.transport === 'hybrid') {
    const kindsToCheck = Object.keys(descriptor.transports || {});
    let foundAnyConfig = false;
    let checkedDrivers = 0;
    const healthyKinds: string[] = [];
    const unhealthyKinds: string[] = [];
    const reasons: string[] = [];

    for (const kind of kindsToCheck) {
      const driver = transports.get(kind);
      const cfg = driver ? driver.extractConfig(descriptor) : descriptor.transports?.[kind];
      if (cfg === null || cfg === undefined) continue;
      foundAnyConfig = true;
      if (driver) {
        checkedDrivers += 1;
        const res: HealthCheckResult = kind === 'ipc' && unbound
          ? { ok: false, status: 'invalid', reason: 'session binding required' }
          : driver.checkHealth(cfg, env);
        if (res.ok) {
          healthyKinds.push(kind);
        } else {
          unhealthyKinds.push(kind);
          reasons.push(res.reason ? `${kind}: ${res.reason}` : `${kind}: ${res.status}`);
        }
      }
    }

    if (!foundAnyConfig) {
      return { ok: false, status: 'invalid', reason: 'no transport configuration present' };
    }
    if (healthyKinds.length > 0) {
      return unhealthyKinds.length > 0
        ? { ok: true, status: 'healthy', degradedTransports: unhealthyKinds }
        : { ok: true, status: 'healthy' };
    }
    if (checkedDrivers > 0) {
      return {
        ok: false,
        status: 'stale',
        reason: reasons.join('; '),
        degradedTransports: unhealthyKinds,
      };
    }
    return { ok: true, status: 'healthy' };
  }

  const kind = descriptor.transport;
  const driver = transports.get(kind);
  const cfg = driver
    ? driver.extractConfig(descriptor)
    : (descriptor as unknown as Record<string, unknown>)[kind] ?? descriptor.transports?.[kind];
  if (cfg === null || cfg === undefined) {
    return { ok: false, status: 'invalid', reason: 'no transport configuration present' };
  }
  if (driver) {
    const res = driver.checkHealth(cfg, env);
    if (!res.ok) return res;
  }
  return { ok: true, status: 'healthy' };
}

function listProviderFilesCached(dir: string): readonly string[] {
  const dirStat = readDirStat(dir);
  if (!dirStat) {
    providersDirFilesCache.delete(dir);
    return [];
  }
  const cached = providersDirFilesCache.get(dir);
  if (cached && cached.ino === dirStat.ino && cached.mtimeMs === dirStat.mtimeMs && cached.ctimeMs === dirStat.ctimeMs) {
    return cached.entries;
  }
  const files: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    files.push(ent.name);
  }
  providersDirFilesCache.set(dir, {
    ino: dirStat.ino,
    mtimeMs: dirStat.mtimeMs,
    ctimeMs: dirStat.ctimeMs,
    entries: files,
  });
  return files;
}

export function listProviders(
  contractId: string | null = null,
  { env = process.env, transports }: { env?: NodeJS.ProcessEnv; transports?: TransportRegistry } = {},
): ProviderEntry[] {
  const contracts = contractId ? [assertValidContractId(contractId)] : listRegisteredContracts({ env });
  const results: ProviderEntry[] = [];
  const tReg = transports ?? DEFAULT_TRANSPORT_REGISTRY;
  for (const cid of contracts) {
    const dir = path.resolve(contractProvidersDir(cid, env));
    const fileNames = listProviderFilesCached(dir);
    for (const fileName of fileNames) {
      const file = path.join(dir, fileName);
      const sig = readLstatSignature(file);
      if (!sig) {
        descriptorFileCache.delete(file);
        providersDirFilesCache.delete(dir);
        continue;
      }
      let cachedEntry = descriptorFileCache.get(file);
      if (!cachedEntry || !sameStatSignature(cachedEntry.stat, sig)) {
        const parsed = readJsonSafe<ProviderDescriptor | null>(file, null);
        const permissions = checkDescriptorPermissions(file);
        cachedEntry = { stat: sig, descriptor: parsed, permissions };
        descriptorFileCache.set(file, cachedEntry);
      }
      const { descriptor, permissions } = cachedEntry;
      if (!descriptor || typeof descriptor !== 'object' || !descriptor.id || descriptor.contract !== cid) continue;
      const health = checkDescriptorHealth(descriptor, env, tReg);
      results.push({ contract: cid, id: descriptor.id, file, descriptor, permissions, health });
    }
  }
  return results;
}

export function registerProvider(
  descriptor: ProviderDescriptor,
  { env = process.env, allowedTransports }: { readonly env?: NodeJS.ProcessEnv; readonly allowedTransports?: readonly string[] } = {},
): RegisterProviderResult {
  if (!descriptor || typeof descriptor !== 'object') {
    throw new Error('Provider descriptor must be an object');
  }
  assertValidContractId(descriptor.contract);
  assertValidProviderId(descriptor.id);
  if (containsBinding(descriptor, env)) throw new Error('Session bindings cannot be saved in provider descriptors');
  const validTransports = allowedTransports ?? ['static', 'state', 'exec', 'ipc', 'hybrid'];
  if (!validTransports.includes(descriptor.transport) && !descriptor.transports?.[descriptor.transport] && !(descriptor as unknown as Record<string, unknown>)[descriptor.transport]) {
    throw new Error(`Invalid provider transport "${descriptor.transport}" (valid: ${validTransports.join(', ')})`);
  }
  const contractVersion = descriptor.contractVersion
    ? String(descriptor.contractVersion).trim()
    : channelToDefaultVersion(descriptor.contract);
  if (!contractVersion || !isValidSemver(contractVersion)) {
    throw new Error(`Invalid SemVer contractVersion "${String(descriptor.contractVersion)}"`);
  }
  if (!contractVersionMatchesChannel(descriptor.contract, contractVersion)) {
    throw new Error(
      `Provider contractVersion "${contractVersion}" does not match compatibility-epoch channel "${descriptor.contract}"`,
    );
  }
  const customTransportKey =
    !['static', 'state', 'exec', 'ipc', 'hybrid'].includes(descriptor.transport) &&
    (descriptor as unknown as Record<string, unknown>)[descriptor.transport] !== undefined
      ? descriptor.transport
      : null;

  const normalized: ProviderDescriptor = {
    spiVersion: SPI_VERSION,
    contract: descriptor.contract,
    contractVersion,
    ...(descriptor.contractUri ? { contractUri: descriptor.contractUri } : {}),
    id: descriptor.id,
    name: descriptor.name || descriptor.id,
    version: descriptor.version || '0.1.0',
    enabled: descriptor.enabled !== false,
    priority: Number.isFinite(Number(descriptor.priority)) ? Number(descriptor.priority) : 100,
    stage: descriptor.stage || 'default',
    features: Array.isArray(descriptor.features) ? [...new Set(descriptor.features.map(String))] : [],
    transport: descriptor.transport,
    ...(descriptor.static ? { static: descriptor.static } : {}),
    ...(descriptor.state ? { state: descriptor.state } : {}),
    ...(descriptor.exec ? { exec: descriptor.exec } : {}),
    ...(descriptor.ipc ? { ipc: descriptor.ipc } : {}),
    ...(customTransportKey
      ? { [customTransportKey]: (descriptor as unknown as Record<string, unknown>)[customTransportKey] }
      : {}),
    ...(descriptor.transports ? { transports: descriptor.transports } : {}),
    ...(descriptor.opRouting ? { opRouting: descriptor.opRouting } : {}),
    ...(descriptor.health ? { health: descriptor.health } : {}),
    metadata: {
      ...(descriptor.metadata && typeof descriptor.metadata === 'object' ? descriptor.metadata : {}),
      registeredAt: new Date().toISOString(),
    },
  };
  const providersDir = path.resolve(contractProvidersDir(normalized.contract, env));
  const file = path.join(providersDir, `${normalized.id}.json`);
  writeJsonAtomic(file, normalized);
  contractsDirCache.delete(path.resolve(resolveSpiHome(env), 'contracts'));
  providersDirFilesCache.delete(providersDir);
  descriptorFileCache.delete(file);
  return { ok: true, file, descriptor: normalized };
}

export function unregisterProvider(
  contractId: string,
  providerId: string,
  { env = process.env }: { readonly env?: NodeJS.ProcessEnv } = {},
): UnregisterProviderResult {
  assertValidContractId(contractId);
  assertValidProviderId(providerId);
  const providersDir = path.resolve(contractProvidersDir(contractId, env));
  const file = path.join(providersDir, `${providerId}.json`);
  if (!fs.existsSync(file)) return { ok: false, error: `Provider "${providerId}" not found for ${contractId}` };
  fs.unlinkSync(file);
  contractsDirCache.delete(path.resolve(resolveSpiHome(env), 'contracts'));
  providersDirFilesCache.delete(providersDir);
  descriptorFileCache.delete(file);
  return { ok: true, contract: contractId, id: providerId, removed: file };
}

// --- Selected Candidate Union ---

export interface SelectedInjectedCandidate {
  readonly kind: 'injected';
  readonly id: string;
  readonly contractVersion: string | null;
  readonly features: readonly string[];
  readonly priority: number;
  readonly stage: string;
  readonly invoke: DynamicInjectedProvider['invoke'];
}

export interface SelectedRegistryCandidate extends ProviderEntry {
  readonly kind: 'registry';
  readonly contractVersion: string;
}

export type SelectedCandidate = SelectedInjectedCandidate | SelectedRegistryCandidate;

export interface ResolutionPlan {
  readonly contract: string;
  readonly contractRange: string | null;
  readonly cardinality: Cardinality;
  readonly tier: ResolutionTier;
  readonly directive: string;
  readonly selected: SelectedCandidate[];
  readonly candidates: ResolutionCandidateTrace[];
  readonly lockfileMode?: LockfileEnforcementMode;
  readonly lockfileWarnings?: readonly LockfileViolation[];
}

export interface ResolveOptions {
  requiredFeatures?: readonly string[];
  contractRange?: string | null;
  includePrerelease?: boolean;
  cardinality?: Cardinality;
}

const acceptsBinding = Symbol('acceptsBinding');

/** Local provider continuity check. Keep credentials and routing details off the wire. */
export class SingletonBinding {
  #scope?: symbol;
  #fingerprint?: string;
  #invoke?: SelectedInjectedCandidate['invoke'];

  [acceptsBinding](scope: symbol, contract: string, candidate: SelectedCandidate, env: NodeJS.ProcessEnv): boolean {
    if (this.#scope && this.#scope !== scope) return false;
    // Re-registration refreshes the timestamp even with identical routing.
    const target = candidate.kind === 'registry'
      ? [candidate.file, {
          ...candidate.descriptor,
          metadata: { ...candidate.descriptor.metadata, registeredAt: undefined },
        }]
      : [candidate.features];
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([
      contract, candidate.kind, candidate.id, candidate.contractVersion, target, env.HARNESS_SPI_SESSION_BINDING,
    ])).digest('hex');
    const invoke = candidate.kind === 'injected' ? candidate.invoke : undefined;
    if (this.#fingerprint === undefined) {
      this.#scope = scope;
      this.#fingerprint = fingerprint;
      this.#invoke = invoke;
    }
    return this.#fingerprint === fingerprint && this.#invoke === invoke;
  }
}

export interface SingletonCallOptions {
  readonly binding?: SingletonBinding;
}

export interface SingletonInvokeOptions<TResult = unknown> extends SingletonCallOptions {
  requiredFeatures?: readonly string[];
  contractRange?: string | null;
  includePrerelease?: boolean;
  failMode?: FailMode;
  fallback?: (
    op: string,
    params: Record<string, unknown>,
    info: { reason: string; error?: SpiError; failedProvider?: string },
  ) => Promise<TResult> | TResult;
}

export interface CollectionInvokeOptions {
  requiredFeatures?: readonly string[];
  contractRange?: string | null;
  includePrerelease?: boolean;
}

export interface PipelineInvokeOptions<TResult = unknown> {
  policy?: PipelinePolicy;
  failMode?: FailMode;
  requiredFeatures?: readonly string[];
  contractRange?: string | null;
  includePrerelease?: boolean;
  fallback?: (op: string, params: Record<string, unknown>, info: { reason: string }) => Promise<TResult> | TResult;
}

export interface SpiContractInvoker {
  explain(contractId: string, opts?: ResolveOptions): ExplainReport;
  invokeDescriptor<TResult = unknown>(
    entry: ProviderEntry,
    op: string,
    params: Record<string, unknown>,
  ): Promise<TransportInvokeResult<TResult>>;
  invokeSingleton<TResult = unknown>(
    contractId: string,
    op: string,
    params?: Record<string, unknown>,
    opts?: SingletonInvokeOptions<TResult>,
  ): Promise<SingletonInvocationResult<TResult>>;
  invokeCollection<TResult = unknown>(
    contractId: string,
    op: string,
    params?: Record<string, unknown>,
    opts?: CollectionInvokeOptions,
  ): Promise<CollectionInvocationResult<TResult>>;
  invokePipeline<TResult = unknown>(
    contractId: string,
    op: string,
    params?: Record<string, unknown>,
    opts?: PipelineInvokeOptions<TResult>,
  ): Promise<PipelineInvocationResult<TResult>>;
}

export interface SpiContainerOptions<TRegistry extends ContractRegistryMap<TRegistry> = SpiContractRegistry> {
  env?: NodeJS.ProcessEnv;
  workspaceRoot?: string | null;
  caller?: string;
  injected?: InjectedProvidersMap<NoInfer<TRegistry>>;
  transports?: TransportRegistry;
  strategies?: PipelineStrategyRegistry;
  middlewares?: readonly SpiInvocationMiddleware[];
  lockfileMode?: LockfileEnforcementMode;
  lockfilePath?: string | null;
}

export class SpiContainer<TRegistry extends ContractRegistryMap<TRegistry> = SpiContractRegistry>
  implements SpiContractInvoker
{
  readonly env: NodeJS.ProcessEnv;
  readonly workspaceRoot: string | null;
  readonly caller: string;
  readonly config: SpiConfig;
  readonly transports: TransportRegistry;
  readonly strategies: PipelineStrategyRegistry;
  readonly lockfileMode: LockfileEnforcementMode;
  readonly lockfilePath: string | null;
  readonly #bindingScope = Symbol('container');
  private readonly circuitBreaker: CircuitBreakerMiddleware;
  private readonly middlewares: SpiInvocationMiddleware[];
  private readonly injected = new Map<string, readonly DynamicInjectedProvider[]>();

  constructor(options: SpiContainerOptions<TRegistry> = {}) {
    this.env = options.env ?? process.env;
    this.workspaceRoot = options.workspaceRoot ?? null;
    this.caller = options.caller ?? `harness-spi@${PACKAGE_VERSION}`;
    this.config = readSpiConfig({ env: this.env });
    this.transports = options.transports ? options.transports.clone() : TransportRegistry.createDefault();
    this.strategies = options.strategies ? options.strategies.clone() : PipelineStrategyRegistry.createDefault();
    this.lockfileMode = normalizeLockfileMode(options.lockfileMode, this.env);
    this.lockfilePath = options.lockfilePath ?? null;
    this.circuitBreaker = new CircuitBreakerMiddleware();
    this.middlewares = [...(options.middlewares ?? [])];
    if (options.injected) {
      for (const [contractId, entry] of Object.entries(options.injected)) {
        if (entry !== undefined) {
          this.injected.set(contractId, normalizeInjectedEntry(entry as AnyInjectedProviderEntry));
        }
      }
    }
  }

  static builder<TReg extends ContractRegistryMap<TReg> = SpiContractRegistry>(): SpiContainerBuilder<TReg> {
    return new SpiContainerBuilder<TReg>();
  }

  useTransport<TConfig>(transport: SpiTransport<TConfig>): this {
    this.transports.register(transport);
    return this;
  }

  usePipelineStrategy<TResult>(strategy: SpiPipelineStrategy<TResult>): this {
    this.strategies.register(strategy);
    return this;
  }

  useMiddleware(middleware: SpiInvocationMiddleware): this {
    this.middlewares.push(middleware);
    return this;
  }

  inject<K extends keyof TRegistry & string>(
    contractId: K,
    provider: InjectedProviderEntry<TRegistry[K]>,
  ): this;
  inject<TContract extends SpiContractDef = SpiContractDef>(
    contractId: string,
    provider: InjectedProviderEntry<TContract> | DynamicInjectedProviderEntry,
  ): this;
  inject(contractId: string, provider: DynamicInjectedProviderEntry | AnyInjectedProviderEntry): this {
    this.injected.set(contractId, normalizeInjectedEntry(provider));
    return this;
  }

  resetCircuits(): void {
    this.circuitBreaker.reset();
  }

  async invokeDescriptor<TResult = unknown>(
    entry: ProviderEntry,
    op: string,
    params: Record<string, unknown>,
  ): Promise<TransportInvokeResult<TResult>> {
    const { descriptor, file, permissions } = entry;
    const error = mentionFeatureError(descriptor.contract, params, descriptor);
    if (error) return { ok: false, notDispatched: true, error };
    const context: WireRequestContext = {
      caller: this.caller,
      workspace: this.workspaceRoot ? path.resolve(this.workspaceRoot) : null,
      traceId: `tr_${crypto.randomBytes(4).toString('hex')}`,
    };

    const route =
      descriptor.transport === 'hybrid'
        ? [...(descriptor.opRouting?.[op] || Object.keys(descriptor.transports || {}))]
        : [descriptor.transport];

    let lastErr: SpiError = { code: 'UNAVAILABLE', message: `No usable transport for op "${op}"` };
    for (const kind of route) {
      const driver = this.transports.get(kind);
      if (!driver) {
        lastErr = { code: 'UNAVAILABLE', message: `No transport driver registered for "${kind}"` };
        continue;
      }
      if (driver.requiresStrictPermissions && file && permissions && !permissions.ok) {
        lastErr = { code: 'PERMISSION_DENIED', message: permissions.reason || 'invalid descriptor permissions' };
        continue;
      }
      const cfg = driver.extractConfig(descriptor);
      if (cfg === null || cfg === undefined) {
        lastErr = { code: 'UNAVAILABLE', message: `${kind} transport not configured` };
        continue;
      }
      const defaultTimeoutMs =
        kind === 'ipc' ? this.config.timeouts.ipcMs : kind === 'state' ? this.config.timeouts.stateMs : this.config.timeouts.execMs;

      const out = await driver.invoke<TResult>({
        descriptor,
        config: cfg,
        op,
        params,
        context,
        env: this.env,
        defaultTimeoutMs,
      });

      if (out.ok) {
        if (kind === 'state' && out.meta?.stale && route.length > 1) {
          const fresherIdx = route.indexOf(kind) + 1;
          if (fresherIdx < route.length) continue;
        }
        return out;
      }
      lastErr = out.error || lastErr;
      // Once a write has been handed to a transport, a lost response must not
      // turn into a second submission through another path or local fallback.
      if (isMessagingWrite(descriptor.contract, op) && !out.notDispatched) {
        return { ...out, error: { ...lastErr, retryable: false } };
      }
      if (lastErr.code === 'INVALID_PARAMS' || lastErr.code === 'PERMISSION_DENIED') break;
    }
    return { ok: false, error: lastErr };
  }

  resolveCandidates(
    contractId: string,
    { requiredFeatures = [], contractRange = null, includePrerelease = false, cardinality = 'singleton' }: ResolveOptions = {},
  ): ResolutionPlan {
    assertValidContractId(contractId);
    if (contractRange && !isValidSemverRange(contractRange)) {
      throw new Error(`Invalid SemVer contractRange "${contractRange}"`);
    }
    const trace: ResolutionCandidateTrace[] = [];
    const envVar = contractToEnvVar(contractId);
    const envRaw = this.env[envVar] ? String(this.env[envVar]).trim() : null;
    const wsData = readWorkspaceBindings(this.workspaceRoot);
    const wsBind = wsData?.bindings?.[contractId] || null;
    const userBindings = readUserBindings({ env: this.env });
    const userBind = userBindings.contracts?.[contractId] || null;

    const activeRanges: Array<{ source: string; range: string }> = [];
    if (contractRange) activeRanges.push({ source: 'consumer', range: contractRange });
    if (wsBind?.contractRange && isValidSemverRange(wsBind.contractRange)) {
      activeRanges.push({ source: 'workspace-binding', range: wsBind.contractRange });
    }
    if (userBind?.contractRange && isValidSemverRange(userBind.contractRange)) {
      activeRanges.push({ source: 'user-binding', range: userBind.contractRange });
    }

    const checkRanges = (ver: string): { ok: true } | { ok: false; failedRange: string; source: string } => {
      for (const r of activeRanges) {
        if (!satisfiesSemver(ver, r.range, { includePrerelease })) {
          return { ok: false, failedRange: r.range, source: r.source };
        }
      }
      return { ok: true };
    };

    // Tier 1: Programmatic injected DI
    const inj = this.injected.get(contractId);
    if (inj) {
      const list = inj;
      const normalized: SelectedInjectedCandidate[] = [];
      for (let idx = 0; idx < list.length; idx += 1) {
        const p = list[idx];
        if (!p) continue;
        const ver = p.contractVersion || channelToDefaultVersion(contractId) || '1.0.0';
        const id = p.id || `injected-${idx}`;
        const rangeRes = checkRanges(ver);
        if (!rangeRes.ok) {
          trace.push({
            id,
            status: 'skipped',
            tier: 'injected',
            reason: 'version-mismatch',
            detail: `provider ${ver} does not satisfy ${rangeRes.failedRange} (${rangeRes.source})`,
            contractVersion: ver,
            transport: 'injected',
          });
          continue;
        }
        const missing = requiredFeatures.filter(feature => !p.features?.includes(feature));
        if (contractId === 'agent-messaging@1' && missing.length > 0) {
          trace.push({
            id, status: 'skipped', tier: 'injected', reason: 'missing-feature',
            detail: missing.join(', '), contractVersion: ver, transport: 'injected',
          });
          continue;
        }
        const item: SelectedInjectedCandidate = {
          kind: 'injected',
          id,
          contractVersion: ver,
          features: Array.isArray(p.features) ? p.features : [],
          priority: Number(p.priority ?? 1000),
          stage: p.stage || 'default',
          invoke: p.invoke,
        };
        normalized.push(item);
        trace.push({
          id: item.id,
          status: 'selected',
          tier: 'injected',
          transport: 'injected',
          contractVersion: ver,
          features: item.features,
        });
      }
      return {
        contract: contractId,
        contractRange: contractRange || null,
        cardinality,
        tier: 'injected',
        directive: normalized.map((x) => x.id).join(',') || 'none',
        selected: cardinality === 'singleton' ? normalized.slice(0, 1) : normalized,
        candidates: trace,
      };
    }

    if (envRaw === 'builtin' || envRaw === 'disabled') {
      return {
        contract: contractId,
        contractRange: contractRange || null,
        cardinality,
        tier: 'env',
        directive: envRaw,
        selected: [],
        candidates: [{ id: envRaw, status: 'directive', tier: 'env', reason: `${envVar}=${envRaw}` }],
      };
    }

    const disabledSet = new Set<string>([...(userBind?.disabled || []), ...(wsBind?.disabled || [])]);
    const discovered = listProviders(contractId, { env: this.env, transports: this.transports });
    const eligible: SelectedRegistryCandidate[] = [];

    const lockfileWarnings: LockfileViolation[] = [];
    let lockfileLoaded: LoadedWorkspaceLockfile | null = null;
    if (this.lockfileMode !== 'off') {
      const targetLockPath = this.lockfilePath
        ? path.resolve(this.workspaceRoot ?? process.cwd(), this.lockfilePath)
        : this.workspaceRoot
          ? path.join(path.resolve(this.workspaceRoot), 'harness-spi.lock.json')
          : null;
      if (targetLockPath) {
        lockfileLoaded = readWorkspaceLockfile(targetLockPath);
        if (lockfileLoaded.status === 'missing') {
          lockfileWarnings.push({
            contract: contractId,
            reason: 'missing-lockfile',
            detail: `Lockfile not found at ${lockfileLoaded.path}`,
          });
        } else if (lockfileLoaded.status === 'invalid') {
          lockfileWarnings.push({
            contract: contractId,
            reason: 'invalid-lockfile',
            detail: `Invalid or unreadable lockfile at ${lockfileLoaded.path}`,
          });
        } else if (!lockfileLoaded.lockfile?.contracts?.[contractId]) {
          lockfileWarnings.push({
            contract: contractId,
            reason: 'unlocked-contract',
            detail: `Contract "${contractId}" is not pinned in ${lockfileLoaded.path}`,
          });
        }
      } else {
        lockfileWarnings.push({
          contract: contractId,
          reason: 'missing-lockfile',
          detail: 'No workspaceRoot or lockfilePath configured for lockfile enforcement',
        });
      }
    }

    const lockedEntry = lockfileLoaded?.status === 'ok' ? lockfileLoaded.lockfile?.contracts?.[contractId] ?? null : null;
    const contractLevelLockViolation = lockfileWarnings[0] ?? null;

    for (const entry of discovered) {
      const { descriptor, permissions, health } = entry;
      const explicitVer = descriptor.contractVersion ? String(descriptor.contractVersion).trim() : null;
      const effectiveVer = explicitVer || channelToDefaultVersion(contractId) || '1.0.0';

      if (explicitVer && (!isValidSemver(explicitVer) || !contractVersionMatchesChannel(contractId, explicitVer))) {
        trace.push({
          id: descriptor.id,
          status: 'skipped',
          reason: 'invalid-contract-version',
          detail: `contractVersion "${explicitVer}" does not match channel "${contractId}"`,
          contractVersion: explicitVer,
          transport: descriptor.transport,
        });
        continue;
      }
      if (descriptor.enabled === false) {
        trace.push({ id: descriptor.id, status: 'skipped', reason: 'disabled-in-descriptor', contractVersion: effectiveVer, transport: descriptor.transport });
        continue;
      }
      if (disabledSet.has(descriptor.id)) {
        trace.push({ id: descriptor.id, status: 'skipped', reason: 'disabled-by-binding', contractVersion: effectiveVer, transport: descriptor.transport });
        continue;
      }
      const driver = this.transports.get(descriptor.transport);
      const needsStrictPerms = descriptor.transport === 'hybrid' || Boolean(driver?.requiresStrictPermissions);
      if (!permissions.ok && needsStrictPerms) {
        trace.push({ id: descriptor.id, status: 'skipped', reason: permissions.reason, contractVersion: effectiveVer, transport: descriptor.transport });
        continue;
      }
      if (!health.ok) {
        trace.push({ id: descriptor.id, status: 'skipped', reason: health.status, detail: health.reason, contractVersion: effectiveVer, transport: descriptor.transport });
        continue;
      }
      if (this.circuitBreaker.isOpen(contractId, descriptor.id)) {
        trace.push({ id: descriptor.id, status: 'skipped', reason: 'circuit-open', contractVersion: effectiveVer, transport: descriptor.transport });
        continue;
      }
      const rangeRes = checkRanges(effectiveVer);
      if (!rangeRes.ok) {
        trace.push({
          id: descriptor.id,
          status: 'skipped',
          reason: 'version-mismatch',
          detail: `provider ${effectiveVer} does not satisfy ${rangeRes.failedRange} (${rangeRes.source})`,
          contractVersion: effectiveVer,
          transport: descriptor.transport,
        });
        continue;
      }
      const missing = requiredFeatures.filter((f) => !(descriptor.features || []).includes(f));
      if (missing.length > 0) {
        trace.push({ id: descriptor.id, status: 'skipped', reason: 'missing-feature', detail: missing.join(', '), contractVersion: effectiveVer, transport: descriptor.transport });
        continue;
      }

      if (this.lockfileMode !== 'off') {
        let providerViolation: LockfileViolation | null = contractLevelLockViolation;
        if (!providerViolation && lockedEntry) {
          if (lockedEntry.resolvedVersion && effectiveVer !== lockedEntry.resolvedVersion) {
            providerViolation = {
              contract: contractId,
              providerId: descriptor.id,
              reason: 'lockfile-version-mismatch',
              detail: `provider contractVersion ${effectiveVer} does not match locked version ${lockedEntry.resolvedVersion}`,
            };
          } else {
            const pinnedProvider = lockedEntry.providers?.[descriptor.id];
            if (pinnedProvider?.contractVersion && effectiveVer !== pinnedProvider.contractVersion) {
              providerViolation = {
                contract: contractId,
                providerId: descriptor.id,
                reason: 'lockfile-provider-version-mismatch',
                detail: `provider "${descriptor.id}" contractVersion ${effectiveVer} does not match pinned ${pinnedProvider.contractVersion}`,
              };
            } else if (pinnedProvider?.entrypointSha256) {
              const entryFile = resolveProviderEntrypointFile(descriptor, this.env);
              const actualSha = entryFile ? hashFileSha256(entryFile) : null;
              if (!actualSha) {
                providerViolation = {
                  contract: contractId,
                  providerId: descriptor.id,
                  reason: 'lockfile-entrypoint-missing',
                  detail: `provider "${descriptor.id}" entrypoint file missing or unreadable`,
                };
              } else if (actualSha !== pinnedProvider.entrypointSha256) {
                providerViolation = {
                  contract: contractId,
                  providerId: descriptor.id,
                  reason: 'lockfile-entrypoint-mismatch',
                  detail: `provider "${descriptor.id}" entrypoint SHA-256 mismatch (expected ${pinnedProvider.entrypointSha256}, got ${actualSha})`,
                };
              }
            }
          }
        }
        if (providerViolation) {
          if (providerViolation !== contractLevelLockViolation) {
            lockfileWarnings.push(providerViolation);
          }
          if (this.lockfileMode === 'strict') {
            trace.push({
              id: descriptor.id,
              status: 'skipped',
              reason: 'lockfile-violation',
              detail: providerViolation.detail,
              contractVersion: effectiveVer,
              transport: descriptor.transport,
            });
            continue;
          }
        }
      }

      eligible.push({ kind: 'registry', contractVersion: effectiveVer, ...entry });
      trace.push({
        id: descriptor.id,
        status: 'eligible',
        contractVersion: effectiveVer,
        priority: descriptor.priority,
        stage: descriptor.stage,
        transport: descriptor.transport,
        features: descriptor.features || [],
      });
    }

    const lockMeta =
      this.lockfileMode !== 'off'
        ? { lockfileMode: this.lockfileMode, ...(lockfileWarnings.length > 0 ? { lockfileWarnings } : {}) }
        : {};

    eligible.sort((a, b) => {
      const p = Number(b.descriptor.priority ?? 0) - Number(a.descriptor.priority ?? 0);
      if (p !== 0) return p;
      const v = compareSemver(b.contractVersion, a.contractVersion);
      if (v !== 0) return v;
      return String(a.id).localeCompare(String(b.id));
    });

    if (cardinality === 'singleton') {
      if (envRaw) {
        const hit = eligible.find((e) => e.id === envRaw);
        if (hit) return { contract: contractId, contractRange: contractRange || null, cardinality, tier: 'env', directive: envRaw, selected: [hit], candidates: trace, ...lockMeta };
      }
      if (wsBind) {
        const pref = Array.isArray(wsBind.preferred) ? wsBind.preferred : wsBind.provider ? [wsBind.provider] : [];
        for (const id of pref) {
          if (id === 'builtin' || id === 'disabled') {
            return { contract: contractId, contractRange: contractRange || null, cardinality, tier: 'workspace', directive: id, selected: [], candidates: trace, ...lockMeta };
          }
          const hit = eligible.find((e) => e.id === id);
          if (hit) return { contract: contractId, contractRange: contractRange || null, cardinality, tier: 'workspace', directive: id, selected: [hit], candidates: trace, ...lockMeta };
        }
      }
      if (userBind?.provider) {
        if (userBind.provider === 'builtin' || userBind.provider === 'disabled') {
          return { contract: contractId, contractRange: contractRange || null, cardinality, tier: 'user-binding', directive: userBind.provider, selected: [], candidates: trace, ...lockMeta };
        }
        const hit = eligible.find((e) => e.id === userBind.provider);
        if (hit) return { contract: contractId, contractRange: contractRange || null, cardinality, tier: 'user-binding', directive: userBind.provider, selected: [hit], candidates: trace, ...lockMeta };
      }
      if (eligible[0]) {
        return { contract: contractId, contractRange: contractRange || null, cardinality, tier: 'auto-priority', directive: eligible[0].id, selected: [eligible[0]], candidates: trace, ...lockMeta };
      }
      return { contract: contractId, contractRange: contractRange || null, cardinality, tier: 'fallback', directive: 'builtin', selected: [], candidates: trace, ...lockMeta };
    }

    const explicitOrder = envRaw
      ? envRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : Array.isArray(wsBind?.order) && wsBind.order.length > 0
        ? wsBind.order
        : Array.isArray(userBind?.order) && userBind.order.length > 0
          ? userBind.order
          : null;

    let ordered: SelectedCandidate[] = [...eligible];
    let tier: ResolutionTier = 'auto-priority';
    if (explicitOrder) {
      tier = envRaw ? 'env' : wsBind?.order?.length ? 'workspace' : 'user-binding';
      const byId = new Map(eligible.map((e) => [e.id, e]));
      const pinned = explicitOrder.map((id) => byId.get(id)).filter((e): e is SelectedRegistryCandidate => Boolean(e));
      const pinnedIds = new Set(pinned.map((e) => e.id));
      const rest = eligible.filter((e) => !pinnedIds.has(e.id));
      ordered = [...pinned, ...rest];
    }

    return {
      contract: contractId,
      contractRange: contractRange || null,
      cardinality,
      tier: ordered.length > 0 ? tier : 'fallback',
      directive: ordered.map((e) => e.id).join(',') || 'none',
      selected: ordered,
      candidates: trace,
      ...lockMeta,
    };
  }

  private async runCandidate<TResult>(
    contractId: string,
    candidate: SelectedCandidate,
    op: string,
    params: Record<string, unknown>,
    binding?: SingletonBinding,
  ): Promise<ProviderInvokeOutcome<TResult>> {
    const mwCtx: InvocationMiddlewareContext = {
      contract: contractId,
      providerId: candidate.id,
      contractVersion: candidate.contractVersion,
      op,
      params,
    };

    const coreExec = async (): Promise<ProviderInvokeOutcome<TResult>> => {
      // Middleware can yield between selection and dispatch.
      if (binding && this.middlewares.length && !binding[acceptsBinding](this.#bindingScope, contractId, candidate, this.env)) {
        return {
          ok: false, provider: candidate.id, notDispatched: true,
          error: { code: 'UNAVAILABLE', message: 'Provider binding changed before dispatch' },
        };
      }
      if (candidate.kind === 'injected') {
        const error = mentionFeatureError(contractId, params, candidate);
        if (error) return { ok: false, provider: candidate.id, notDispatched: true, error };
        const started = Date.now();
        try {
          const result = (await candidate.invoke(op, params)) as TResult;
          return { ok: true, provider: candidate.id, transport: 'injected', result, meta: { durationMs: Date.now() - started } };
        } catch (err) {
          return {
            ok: false,
            provider: candidate.id,
            transport: 'injected',
            error: { code: 'INTERNAL', message: err instanceof Error ? err.message : String(err) },
          };
        }
      }
      const res = await this.invokeDescriptor<TResult>(candidate, op, params);
      return { ...res, provider: candidate.id };
    };

    const chain: SpiInvocationMiddleware[] =
      candidate.kind === 'registry' ? [...this.middlewares, this.circuitBreaker] : [...this.middlewares];

    let dispatch = coreExec;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const mw = chain[i];
      if (!mw) continue;
      const next = dispatch;
      dispatch = () => mw.around<TResult>(mwCtx, next);
    }
    return dispatch();
  }

  async invokeSingleton<
    K extends keyof TRegistry & string,
    TOp extends keyof TRegistry[K]['operations'] & string,
  >(
    contractId: K,
    op: TOp,
    params?: TRegistry[K]['operations'][TOp]['params'],
    opts?: SingletonInvokeOptions<TRegistry[K]['operations'][TOp]['result']>,
  ): Promise<SingletonInvocationResult<TRegistry[K]['operations'][TOp]['result']>>;
  async invokeSingleton<TResult = unknown>(
    contractId: string,
    op: string,
    params?: Record<string, unknown>,
    opts?: SingletonInvokeOptions<TResult>,
  ): Promise<SingletonInvocationResult<TResult>>;
  async invokeSingleton<TResult = unknown>(
    contractId: string,
    op: string,
    params: Record<string, unknown> = {},
    {
      binding,
      requiredFeatures = [],
      contractRange = null,
      includePrerelease = false,
      fallback,
      failMode = 'fail-open',
    }: SingletonInvokeOptions<TResult> = {},
  ): Promise<SingletonInvocationResult<TResult>> {
    const plan = this.resolveCandidates(contractId, { requiredFeatures, contractRange, includePrerelease, cardinality: 'singleton' });
    if (plan.directive === 'disabled') {
      return { ok: false, disabled: true, provider: null, tier: plan.tier, error: { code: 'UNAVAILABLE', message: 'Contract disabled by binding' } };
    }
    const winner = plan.selected[0];
    if (binding && (!winner || !binding[acceptsBinding](this.#bindingScope, contractId, winner, this.env))) {
      const message = winner ? 'Selected provider changed' : 'No provider available for bound invocation';
      return { ok: false, provider: null, tier: plan.tier, error: { code: 'UNAVAILABLE', message } };
    }
    if (winner) {
      const res = await this.runCandidate<TResult>(contractId, winner, op, params, binding);
      if (res.ok) {
        return {
          ok: true,
          provider: winner.id,
          contractVersion: winner.contractVersion || channelToDefaultVersion(contractId),
          tier: plan.tier,
          transport: res.transport,
          features: winner.kind === 'injected' ? winner.features : winner.descriptor.features || [],
          result: res.result,
          meta: res.meta || {},
        };
      }
      if (binding || failMode === 'fail-closed' || !fallback || isMessagingWrite(contractId, op) || requiresMentions(contractId, params)) {
        return { ok: false, provider: winner.id, tier: plan.tier, error: res.error };
      }
      const fb = await fallback(op, params, { reason: 'provider-error', error: res.error, failedProvider: winner.id });
      return {
        ok: true,
        provider: 'builtin-fallback',
        tier: 'fallback',
        transport: 'builtin',
        degradedFrom: winner.id,
        warning: res.error?.message || 'provider failed',
        result: fb,
      };
    }

    if (fallback && !requiresMentions(contractId, params)) {
      const fb = await fallback(op, params, { reason: 'no-provider' });
      return { ok: true, provider: 'builtin-fallback', tier: plan.tier, transport: 'builtin', result: fb };
    }
    return {
      ok: false,
      provider: null,
      tier: plan.tier,
      error: { code: 'UNAVAILABLE', message: `No provider registered for ${contractId}` },
    };
  }

  async invokeCollection<
    K extends keyof TRegistry & string,
    TOp extends keyof TRegistry[K]['operations'] & string,
  >(
    contractId: K,
    op: TOp,
    params?: TRegistry[K]['operations'][TOp]['params'],
    opts?: CollectionInvokeOptions,
  ): Promise<CollectionInvocationResult<TRegistry[K]['operations'][TOp]['result']>>;
  async invokeCollection<TResult = unknown>(
    contractId: string,
    op: string,
    params?: Record<string, unknown>,
    opts?: CollectionInvokeOptions,
  ): Promise<CollectionInvocationResult<TResult>>;
  async invokeCollection<TResult = unknown>(
    contractId: string,
    op: string,
    params: Record<string, unknown> = {},
    { requiredFeatures = [], contractRange = null, includePrerelease = false }: CollectionInvokeOptions = {},
  ): Promise<CollectionInvocationResult<TResult>> {
    const plan = this.resolveCandidates(contractId, { requiredFeatures, contractRange, includePrerelease, cardinality: 'collection' });
    if (plan.directive === 'disabled') {
      return { ok: true, contract: contractId, disabled: true, tier: plan.tier, results: [], errors: [] };
    }
    const settled: CollectionInvocationItem<TResult>[] = await Promise.all(
      plan.selected.map(async (entry) => {
        const res = await this.runCandidate<TResult>(contractId, entry, op, params);
        return {
          provider: entry.id,
          transport: res.transport || (entry.kind === 'registry' ? entry.descriptor.transport : 'injected'),
          ok: res.ok,
          result: res.result,
          error: res.error,
          meta: res.meta,
        };
      }),
    );
    return {
      ok: true,
      contract: contractId,
      tier: plan.tier,
      results: settled.filter((r) => r.ok),
      errors: settled.filter((r) => !r.ok),
    };
  }

  async invokePipeline<
    K extends keyof TRegistry & string,
    TOp extends keyof TRegistry[K]['operations'] & string,
  >(
    contractId: K,
    op: TOp,
    params?: TRegistry[K]['operations'][TOp]['params'],
    opts?: PipelineInvokeOptions<TRegistry[K]['operations'][TOp]['result']>,
  ): Promise<PipelineInvocationResult<TRegistry[K]['operations'][TOp]['result']>>;
  async invokePipeline<TResult = unknown>(
    contractId: string,
    op: string,
    params?: Record<string, unknown>,
    opts?: PipelineInvokeOptions<TResult>,
  ): Promise<PipelineInvocationResult<TResult>>;
  async invokePipeline<TResult = unknown>(
    contractId: string,
    op: string,
    params: Record<string, unknown> = {},
    {
      policy = 'fail-fast-deny',
      failMode = 'fail-closed',
      requiredFeatures = [],
      contractRange = null,
      includePrerelease = false,
      fallback,
    }: PipelineInvokeOptions<TResult> = {},
  ): Promise<PipelineInvocationResult<TResult>> {
    const plan = this.resolveCandidates(contractId, { requiredFeatures, contractRange, includePrerelease, cardinality: 'pipeline' });
    if (plan.directive === 'disabled') {
      return { ok: true, contract: contractId, disabled: true, stages: [], verdict: { decision: 'allow' } };
    }
    if (plan.selected.length === 0 && fallback) {
      const fb = await fallback(op, params, { reason: 'no-provider' });
      return {
        ok: true,
        contract: contractId,
        tier: 'fallback',
        stages: [{ provider: 'builtin-fallback', ok: true, result: fb }],
        verdict: fb,
        payload: (fb as Record<string, unknown> | undefined)?.payload,
      };
    }

    const strategy = this.strategies.get(policy);
    if (!strategy) {
      return {
        ok: false,
        contract: contractId,
        tier: plan.tier,
        stages: [],
        error: { code: 'INVALID_REQUEST', message: `Unknown pipeline policy "${policy}" (registered: ${this.strategies.policies().join(', ')})` },
      };
    }

    const byId = new Map(plan.selected.map((c) => [c.id, c]));
    return strategy.execute<TResult>({
      contract: contractId,
      tier: plan.tier,
      op,
      params,
      failMode,
      candidates: plan.selected,
      runStage: (cand, stageParams) => {
        const entry = byId.get(cand.id)!;
        return this.runCandidate<TResult>(contractId, entry, op, stageParams);
      },
    });
  }

  explain(
    contractId: string,
    { cardinality = 'singleton', requiredFeatures = [], contractRange = null, includePrerelease = false }: ResolveOptions = {},
  ): ExplainReport {
    const plan = this.resolveCandidates(contractId, { cardinality, requiredFeatures, contractRange, includePrerelease });
    return {
      ok: true,
      contract: contractId,
      contractRange: contractRange || null,
      cardinality,
      spiHome: resolveSpiHome(this.env),
      workspaceRoot: this.workspaceRoot ? path.resolve(this.workspaceRoot) : null,
      winningTier: plan.tier,
      directive: plan.directive,
      winners: plan.selected.map((s) => ({
        id: s.id,
        contractVersion: s.contractVersion || channelToDefaultVersion(contractId),
        transport: s.kind === 'injected' ? 'injected' : s.descriptor.transport,
        features: s.kind === 'injected' ? s.features : s.descriptor.features || [],
        priority: s.kind === 'injected' ? s.priority : Number(s.descriptor.priority ?? 100),
        stage: s.kind === 'injected' ? s.stage : s.descriptor.stage || 'default',
      })),
      candidates: plan.candidates,
      ...(plan.lockfileMode ? { lockfileMode: plan.lockfileMode } : {}),
      ...(plan.lockfileWarnings ? { lockfileWarnings: plan.lockfileWarnings } : {}),
    };
  }
}

export class SpiContainerBuilder<TRegistry extends ContractRegistryMap<TRegistry> = SpiContractRegistry> {
  private env: NodeJS.ProcessEnv = process.env;
  private workspaceRoot: string | null = null;
  private caller = `harness-spi@${PACKAGE_VERSION}`;
  private lockfileMode: LockfileEnforcementMode | undefined;
  private lockfilePath: string | null | undefined;
  private readonly transports = TransportRegistry.createDefault();
  private readonly strategies = PipelineStrategyRegistry.createDefault();
  private readonly middlewares: SpiInvocationMiddleware[] = [];
  private readonly injected = new Map<string, readonly DynamicInjectedProvider[]>();

  withEnv(env: NodeJS.ProcessEnv): this {
    this.env = env;
    return this;
  }

  withWorkspace(workspaceRoot: string | null): this {
    this.workspaceRoot = workspaceRoot;
    return this;
  }

  withCaller(caller: string): this {
    this.caller = caller;
    return this;
  }

  withLockfileMode(mode: LockfileEnforcementMode): this {
    this.lockfileMode = mode;
    return this;
  }

  withLockfilePath(filePath: string | null): this {
    this.lockfilePath = filePath;
    return this;
  }

  withTransport<TConfig>(transport: SpiTransport<TConfig>): this {
    this.transports.register(transport);
    return this;
  }

  withPipelineStrategy<TResult>(strategy: SpiPipelineStrategy<TResult>): this {
    this.strategies.register(strategy);
    return this;
  }

  withMiddleware(middleware: SpiInvocationMiddleware): this {
    this.middlewares.push(middleware);
    return this;
  }

  inject<K extends keyof TRegistry & string>(
    contractId: K,
    provider: InjectedProviderEntry<TRegistry[K]>,
  ): this;
  inject<TContract extends SpiContractDef = SpiContractDef>(
    contractId: string,
    provider: InjectedProviderEntry<TContract> | DynamicInjectedProviderEntry,
  ): this;
  inject(contractId: string, provider: DynamicInjectedProviderEntry | AnyInjectedProviderEntry): this {
    this.injected.set(contractId, normalizeInjectedEntry(provider));
    return this;
  }

  build(): SpiContainer<TRegistry> {
    const container = new SpiContainer<TRegistry>({
      env: this.env,
      workspaceRoot: this.workspaceRoot,
      caller: this.caller,
      transports: this.transports,
      strategies: this.strategies,
      middlewares: this.middlewares,
      ...(this.lockfileMode !== undefined ? { lockfileMode: this.lockfileMode } : {}),
      ...(this.lockfilePath !== undefined ? { lockfilePath: this.lockfilePath } : {}),
    });
    for (const [contractId, providers] of this.injected.entries()) {
      container.inject(contractId, providers);
    }
    return container;
  }
}

// Backward-compatible functional factory backed directly by SpiContainer<TRegistry>.
export function createSpiContainer<TRegistry extends ContractRegistryMap<TRegistry> = SpiContractRegistry>(
  options: SpiContainerOptions<TRegistry> = {},
): SpiContainer<TRegistry> {
  return new SpiContainer<TRegistry>(options);
}
