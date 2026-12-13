// Cross-platform XDG paths, strict ID validation, atomic 0700/0600 I/O, permission guards, and injectable SpiPathResolver.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseContractEpoch } from './semver.mts';
import type { ContractNamespaceInfo, PermissionCheckResult, ProviderDescriptor, SpiVersion } from './types.mts';

export const SPI_VERSION: SpiVersion = '0.2';
export const SUPPORTED_SPI_VERSIONS: readonly SpiVersion[] = ['0.1', '0.2'];
export const DEFAULT_CATALOG_URL = 'https://harness-spi.helms.ai/.well-known/harness-spi.json';

function loadPackageVersion(): string {
  try {
    const pkgPath = path.resolve(fileURLToPath(new URL('../package.json', import.meta.url)));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { readonly version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.13.0';
  } catch {
    return '0.13.0';
  }
}

export const PACKAGE_VERSION: string = loadPackageVersion();

// Option C compatibility-epoch channels:
// - Core standard:    harness-discovery@1
// - Domain-scoped:    acme.com/ticket-context@1, acme.com/memory@0.2
// - Org-scoped:       @acme/ticket-context@1, @acme/draft@0.1
// - Private/local:    local/my-draft@1, local/proto@0.1
export const CONTRACT_ID_RE =
  /^(?:(?:@[a-z0-9][a-z0-9-]{0,38}|local|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)\/)?[a-z][a-z0-9-]{1,62}@(?:[1-9][0-9]*|0\.(?:0|[1-9][0-9]*))$/;
export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isValidContractId(id: unknown): id is string {
  return typeof id === 'string' && CONTRACT_ID_RE.test(id);
}

export function isValidProviderId(id: unknown): id is string {
  return typeof id === 'string' && PROVIDER_ID_RE.test(id) && !id.includes('..');
}

export function assertValidContractId(id: unknown): string {
  if (!isValidContractId(id)) {
    throw new Error(`Invalid Harness SPI contract ID: "${String(id)}"`);
  }
  return id;
}

export function assertValidProviderId(id: unknown): string {
  if (!isValidProviderId(id)) {
    throw new Error(`Invalid Harness SPI provider/subscriber ID: "${String(id)}"`);
  }
  return id;
}

export function classifyContractNamespace(contractId: string): ContractNamespaceInfo {
  assertValidContractId(contractId);
  const atIdx = contractId.lastIndexOf('@');
  const ep = parseContractEpoch(contractId);
  if (!ep) throw new Error(`Invalid Harness SPI contract epoch: "${contractId}"`);
  const stem = contractId.slice(0, atIdx);
  const slashIdx = stem.indexOf('/');
  const base = {
    id: contractId,
    epoch: ep.epoch,
    major: ep.major,
    minor: ep.minor,
    preReleaseChannel: ep.preReleaseChannel,
  };
  if (slashIdx === -1) {
    return { ...base, tier: 'core', owner: null, name: stem };
  }
  const prefix = stem.slice(0, slashIdx);
  const name = stem.slice(slashIdx + 1);
  if (prefix === 'local') return { ...base, tier: 'local', owner: 'local', name };
  if (prefix.startsWith('@')) return { ...base, tier: 'org', owner: prefix, name };
  return { ...base, tier: 'domain', owner: prefix, name };
}

export function contractSlug(contractId: string): string {
  assertValidContractId(contractId);
  return contractId.replace(/\//g, '__');
}

export function contractToEnvVar(contractId: string): string {
  assertValidContractId(contractId);
  const atIdx = contractId.lastIndexOf('@');
  const base = contractId.slice(0, atIdx);
  const epoch = contractId.slice(atIdx + 1).replace(/\./g, '_');
  const norm = base.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').toUpperCase();
  return `HARNESS_SPI_BIND_${norm}_V${epoch}`;
}

export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.HOME || env.USERPROFILE || os.homedir());
}

export function resolveSpiHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HARNESS_SPI_HOME && String(env.HARNESS_SPI_HOME).trim()) {
    return path.resolve(String(env.HARNESS_SPI_HOME).trim());
  }
  if (env.XDG_CONFIG_HOME && String(env.XDG_CONFIG_HOME).trim()) {
    return path.resolve(String(env.XDG_CONFIG_HOME).trim(), 'harness-spi');
  }
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    return path.resolve(env.LOCALAPPDATA, 'harness-spi');
  }
  return path.join(resolveHomeDir(env), '.config', 'harness-spi');
}

export function spiConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveSpiHome(env), 'config.json');
}

export function spiBindingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveSpiHome(env), 'bindings.json');
}

export function spiCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveSpiHome(env), 'cache');
}

export function spiRunDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveSpiHome(env), 'run');
}

export function spiLogsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveSpiHome(env), 'logs');
}

export function spiLocalContractsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveSpiHome(env), 'local-contracts');
}

export function contractDir(contractId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveSpiHome(env), 'contracts', contractSlug(contractId));
}

export function contractProvidersDir(contractId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(contractDir(contractId, env), 'providers');
}

export function contractSubscriptionsDir(contractId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(contractDir(contractId, env), 'subscriptions');
}

export function contractSuppressionsDir(contractId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(contractDir(contractId, env), 'suppressions');
}

export function workspaceHash(repoRoot: string): string {
  return crypto.createHash('sha256').update(path.resolve(repoRoot), 'utf8').digest('hex').slice(0, 12);
}

export function expandTilde(value: string, env: NodeJS.ProcessEnv = process.env): string {
  if (value === '~') return resolveHomeDir(env);
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(resolveHomeDir(env), value.slice(2));
  }
  return value;
}

export function deepExpandTilde<T>(obj: T, env: NodeJS.ProcessEnv = process.env): T {
  if (typeof obj === 'string') return expandTilde(obj, env) as T;
  if (Array.isArray(obj)) return obj.map((item) => deepExpandTilde(item, env)) as T;
  if (obj && typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = deepExpandTilde(v, env);
    }
    return out as T;
  }
  return obj;
}

export function ensurePrivateDir(dirPath: string): string {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // ignore chmod failures on restricted filesystems
    }
  }
  return dirPath;
}

export function writeJsonAtomic(filePath: string, data: unknown): string {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // ignore
    }
  }
  return filePath;
}

export function readJsonSafe<T = unknown>(filePath: string | null | undefined, fallback: T): T {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export function sha256Hex(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function checkDescriptorPermissions(filePath: string | null | undefined): PermissionCheckResult {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, reason: 'descriptor-missing' };
  }
  if (process.platform === 'win32') {
    return { ok: true };
  }
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      return { ok: false, reason: 'invalid-permissions: symlink descriptor rejected' };
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      return { ok: false, reason: `invalid-permissions: uid mismatch (${st.uid} !== ${process.getuid()})` };
    }
    if ((st.mode & 0o022) !== 0) {
      return {
        ok: false,
        reason: `invalid-permissions: group/world writable mode 0${(st.mode & 0o777).toString(8)}`,
      };
    }
    return { ok: true, mode: st.mode & 0o777 };
  } catch (err) {
    return { ok: false, reason: `invalid-permissions: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function resolveProviderEntrypointFile(
  descriptor: ProviderDescriptor,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const execCfg = descriptor.exec ?? descriptor.transports?.exec;
  const metaEntry =
    descriptor.metadata && typeof descriptor.metadata.entrypoint === 'string'
      ? descriptor.metadata.entrypoint.trim()
      : '';
  const candidates: string[] = [];
  if (metaEntry) candidates.push(metaEntry);
  if (execCfg) {
    if (Array.isArray(execCfg.args)) {
      for (const arg of execCfg.args) {
        if (typeof arg === 'string' && arg && !arg.startsWith('-')) {
          candidates.push(arg);
          break;
        }
      }
    }
    if (typeof execCfg.command === 'string' && execCfg.command) {
      candidates.push(execCfg.command);
    }
  }
  for (const raw of candidates) {
    const expanded = expandTilde(raw, env);
    if (!path.isAbsolute(expanded)) continue;
    try {
      const stat = fs.statSync(expanded);
      if (stat.isFile()) return expanded;
    } catch {
      // Skip non-file or missing candidates.
    }
  }
  return null;
}

export function hashFileSha256(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

// Injectable OOP Path Resolver for clean DI in SpiContainer, ContractUriResolver & tests.
export class SpiPathResolver {
  readonly env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
  }

  get homeDir(): string {
    return resolveHomeDir(this.env);
  }

  get spiHome(): string {
    return resolveSpiHome(this.env);
  }

  get configPath(): string {
    return spiConfigPath(this.env);
  }

  get bindingsPath(): string {
    return spiBindingsPath(this.env);
  }

  get cacheDir(): string {
    return spiCacheDir(this.env);
  }

  get runDir(): string {
    return spiRunDir(this.env);
  }

  get logsDir(): string {
    return spiLogsDir(this.env);
  }

  get localContractsDir(): string {
    return spiLocalContractsDir(this.env);
  }

  contractDir(contractId: string): string {
    return contractDir(contractId, this.env);
  }

  providersDir(contractId: string): string {
    return contractProvidersDir(contractId, this.env);
  }

  subscriptionsDir(contractId: string): string {
    return contractSubscriptionsDir(contractId, this.env);
  }

  suppressionsDir(contractId: string): string {
    return contractSuppressionsDir(contractId, this.env);
  }

  expandTilde(value: string): string {
    return expandTilde(value, this.env);
  }
}
