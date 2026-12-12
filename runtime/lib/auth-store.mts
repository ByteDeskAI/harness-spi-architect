// Secure XDG-compliant registry credential store (0700 dir / 0600 atomic JSON) & bearer token precedence resolver.
import path from 'node:path';
import { ensurePrivateDir, readJsonSafe, resolveSpiHome, writeJsonAtomic } from './paths.mts';

export interface StoredRegistryCredential {
  readonly token: string;
  readonly handle?: string;
  readonly trust?: string;
  readonly scopes?: readonly string[];
  readonly tokenId?: string;
  readonly label?: string;
  readonly expiresAt?: string | null;
  readonly updatedAt?: string;
}

export interface CredentialsFile {
  readonly version: 1;
  readonly registries: Record<string, StoredRegistryCredential>;
  readonly updatedAt?: string;
}

export type TokenSource = 'explicit' | 'env' | 'credentials-store' | 'none';

export interface ResolveRegistryTokenOptions {
  readonly registryOrigin: string;
  readonly token?: string | null;
  readonly tokenEnv?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ResolvedTokenResult {
  readonly token: string | null;
  readonly source: TokenSource;
  readonly registryOrigin: string;
  readonly envVar?: string;
  readonly handle?: string;
}

export function normalizeRegistryOrigin(registryOrigin: string): string {
  const trimmed = String(registryOrigin || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

export function credentialsFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveSpiHome(env), 'credentials.json');
}

function readCredentialsFile(filePath: string): CredentialsFile {
  const raw = readJsonSafe<Partial<CredentialsFile> | null>(filePath, null);
  const registries: Record<string, StoredRegistryCredential> = {};
  if (raw && typeof raw === 'object' && raw.registries && typeof raw.registries === 'object') {
    for (const [origin, entry] of Object.entries(raw.registries)) {
      if (entry && typeof entry === 'object' && typeof entry.token === 'string' && entry.token.trim()) {
        registries[origin] = entry;
      }
    }
  }
  return {
    version: 1,
    registries,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : undefined,
  };
}

export function saveRegistryCredential(
  registryOrigin: string,
  cred: StoredRegistryCredential,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const origin = normalizeRegistryOrigin(registryOrigin);
  if (!origin) {
    throw new Error('registryOrigin must be a non-empty URL or origin');
  }
  if (!cred || typeof cred.token !== 'string' || !cred.token.trim()) {
    throw new Error('Credential token must be a non-empty string');
  }

  const spiHome = ensurePrivateDir(resolveSpiHome(env));
  const filePath = path.join(spiHome, 'credentials.json');
  const existing = readCredentialsFile(filePath);
  const now = new Date().toISOString();
  const nextEntry: StoredRegistryCredential = {
    ...cred,
    token: cred.token.trim(),
    updatedAt: cred.updatedAt ?? now,
  };
  const nextFile: CredentialsFile = {
    version: 1,
    registries: {
      ...existing.registries,
      [origin]: nextEntry,
    },
    updatedAt: now,
  };
  return writeJsonAtomic(filePath, nextFile);
}

export function getRegistryCredential(
  registryOrigin: string,
  env: NodeJS.ProcessEnv = process.env,
): StoredRegistryCredential | null {
  const origin = normalizeRegistryOrigin(registryOrigin);
  if (!origin) return null;
  const filePath = credentialsFilePath(env);
  const file = readCredentialsFile(filePath);
  const entry = file.registries[origin];
  if (!entry || typeof entry.token !== 'string' || !entry.token.trim()) {
    return null;
  }
  return entry;
}

export function deleteRegistryCredential(
  registryOrigin: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const origin = normalizeRegistryOrigin(registryOrigin);
  if (!origin) return false;
  const filePath = credentialsFilePath(env);
  const existing = readCredentialsFile(filePath);
  if (!Object.prototype.hasOwnProperty.call(existing.registries, origin)) {
    return false;
  }
  const nextRegistries: Record<string, StoredRegistryCredential> = {};
  for (const [key, value] of Object.entries(existing.registries)) {
    if (key !== origin) {
      nextRegistries[key] = value;
    }
  }
  ensurePrivateDir(path.dirname(filePath));
  writeJsonAtomic(filePath, {
    version: 1,
    registries: nextRegistries,
    updatedAt: new Date().toISOString(),
  } satisfies CredentialsFile);
  return true;
}

export function resolveRegistryBearerToken(opts: ResolveRegistryTokenOptions): ResolvedTokenResult {
  const env = opts.env ?? process.env;
  const origin = normalizeRegistryOrigin(opts.registryOrigin);

  if (typeof opts.token === 'string' && opts.token.trim()) {
    return {
      token: opts.token.trim(),
      source: 'explicit',
      registryOrigin: origin,
    };
  }

  const envVar = opts.tokenEnv === undefined ? 'HARNESS_SPI_TOKEN' : opts.tokenEnv;
  if (envVar) {
    const rawEnvVal = env[envVar];
    if (typeof rawEnvVal === 'string' && rawEnvVal.trim()) {
      return {
        token: rawEnvVal.trim(),
        source: 'env',
        registryOrigin: origin,
        envVar,
      };
    }
  }

  if (origin) {
    const stored = getRegistryCredential(origin, env);
    if (stored && stored.token.trim()) {
      return {
        token: stored.token.trim(),
        source: 'credentials-store',
        registryOrigin: origin,
        ...(stored.handle ? { handle: stored.handle } : {}),
      };
    }
  }

  return {
    token: null,
    source: 'none',
    registryOrigin: origin,
  };
}
