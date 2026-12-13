// Deterministic Workspace Lockfile Generation & SHA-256 Verification for Harness SPI.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listProviders } from './container.mts';
import {
  SPI_VERSION,
  hashFileSha256,
  readJsonSafe,
  resolveProviderEntrypointFile,
  sha256Hex,
  spiConfigPath,
} from './paths.mts';
import type {
  LockVerifyMismatch,
  LockVerifyResult,
  RegistryLockEntry,
  RegistryLockProviderEntry,
  RegistryLockfile,
  SpiConfig,
  WorkspaceBindingsFile,
} from './types.mts';
import { ContractUriResolver, fetchJsonFromResolvedLocation } from './uri-resolver.mts';

export { hashFileSha256, resolveProviderEntrypointFile };

export interface GenerateLockfileOptions {
  readonly workspaceRoot?: string;
  readonly contracts?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly lockfileName?: string;
  readonly includeProviders?: boolean;
}

export interface GenerateLockfileSuccess {
  readonly ok: true;
  readonly lockfilePath: string;
  readonly lockfile: RegistryLockfile;
}

export interface GenerateLockfileFailure {
  readonly ok: false;
  readonly lockfilePath: string;
  readonly error: string;
  readonly code?: string;
}

export type GenerateLockfileResult = GenerateLockfileSuccess | GenerateLockfileFailure;

export interface VerifyLockfileOptions {
  readonly workspaceRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly lockfileName?: string;
}

interface ContractRefSpec {
  readonly ref: string;
  readonly range: string | null;
}

function collectWorkspaceContractSpecs(workspaceRoot: string, contracts?: readonly string[]): ContractRefSpec[] {
  if (Array.isArray(contracts) && contracts.length > 0) {
    const seen = new Set<string>();
    const out: ContractRefSpec[] = [];
    for (const raw of [...contracts].sort((a, b) => a.localeCompare(b))) {
      const trimmed = String(raw || '').trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push({ ref: trimmed, range: null });
    }
    return out;
  }

  const wsFile = path.join(workspaceRoot, '.harness-spi.json');
  const ws = readJsonSafe<Partial<WorkspaceBindingsFile> | null>(wsFile, null);
  const byRef = new Map<string, string | null>();
  if (ws?.bindings && typeof ws.bindings === 'object') {
    for (const [id, binding] of Object.entries(ws.bindings)) {
      byRef.set(id, binding?.contractRange ? String(binding.contractRange) : null);
    }
  }
  if (Array.isArray(ws?.recommendedProviders)) {
    for (const rec of ws.recommendedProviders) {
      if (rec?.contract && !byRef.has(rec.contract)) {
        byRef.set(rec.contract, rec.contractRange ? String(rec.contractRange) : null);
      }
    }
  }
  return [...byRef.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ref, range]) => ({ ref, range }));
}

function writeLockfileAtomic(filePath: string, data: RegistryLockfile): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

type FetchShaResult =
  | { readonly ok: true; readonly sha256: string }
  | { readonly ok: false; readonly missing: boolean; readonly reason: string };

async function fetchLiveArtifactSha256(uri: string, env: NodeJS.ProcessEnv): Promise<FetchShaResult> {
  if (uri.startsWith('file://')) {
    try {
      const abs = fileURLToPath(uri);
      if (!fs.existsSync(abs)) {
        return { ok: false, missing: true, reason: `Missing local file at ${abs}` };
      }
      const raw = fs.readFileSync(abs, 'utf8');
      return { ok: true, sha256: sha256Hex(raw) };
    } catch (err) {
      return { ok: false, missing: true, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return { ok: false, missing: true, reason: `Invalid URI "${uri}"` };
  }
  if (parsed.protocol === 'http:') {
    const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname);
    if (!isLoopback) {
      return { ok: false, missing: false, reason: `Plaintext http:// URI rejected (${parsed.hostname})` };
    }
  } else if (parsed.protocol !== 'https:') {
    return { ok: false, missing: false, reason: `Unsupported URI protocol (${parsed.protocol})` };
  }

  const cfg = readJsonSafe<Partial<SpiConfig> | null>(spiConfigPath(env), null);
  if (cfg?.catalogMode === 'local-only') {
    const cached = await fetchJsonFromResolvedLocation(uri, { verifyIntegrity: false, env });
    if (!cached.ok) return { ok: false, missing: true, reason: cached.error };
    return { ok: true, sha256: cached.meta.sha256 || sha256Hex(JSON.stringify(cached.data)) };
  }

  try {
    const resp = await fetch(uri, {
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(6000),
    });
    if (!resp.ok) {
      return { ok: false, missing: true, reason: `HTTP ${resp.status} fetching ${uri}` };
    }
    const raw = await resp.text();
    return { ok: true, sha256: sha256Hex(raw) };
  } catch (err) {
    return { ok: false, missing: true, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Resolve each requested (or workspace-bound) contract via `ContractUriResolver`
 * and write a deterministic, SHA-256-pinned `harness-spi.lock.json`.
 */
export async function generateLockfile({
  workspaceRoot = process.cwd(),
  contracts,
  env = process.env,
  lockfileName = 'harness-spi.lock.json',
  includeProviders = false,
}: GenerateLockfileOptions = {}): Promise<GenerateLockfileResult> {
  const absRoot = path.resolve(workspaceRoot);
  const lockfilePath = path.join(absRoot, lockfileName);
  const specs = collectWorkspaceContractSpecs(absRoot, contracts);
  const resolver = new ContractUriResolver({ env, cwd: absRoot });

  const entries: Record<string, RegistryLockEntry> = {};
  for (const spec of specs) {
    const cRes = await resolver.fetchContract(spec.ref, { range: spec.range, env, cwd: absRoot });
    if (!cRes.ok || !cRes.contract) {
      return {
        ok: false,
        lockfilePath,
        error: cRes.error || `Failed to resolve contract "${spec.ref}"`,
        code: cRes.code,
      };
    }

    const contractId = cRes.contract.id || spec.ref;
    const resolvedVersion = cRes.meta?.resolvedVersion || cRes.contract.version || null;
    let resolvedUri = cRes.meta?.resolvedUri || '';
    let contractSha256 = cRes.meta?.sha256 || sha256Hex(`${JSON.stringify(cRes.contract, null, 2)}\n`);

    if (resolvedVersion && resolvedUri && !resolvedUri.endsWith(`/${resolvedVersion}/contract.json`)) {
      const immRes = await resolver.fetchContract(contractId, { version: resolvedVersion, env, cwd: absRoot });
      if (immRes.ok && immRes.contract && immRes.meta?.resolvedUri) {
        resolvedUri = immRes.meta.resolvedUri;
        contractSha256 = immRes.meta.sha256 || sha256Hex(`${JSON.stringify(immRes.contract, null, 2)}\n`);
      } else if (!immRes.ok && immRes.code === 'INTEGRITY_MISMATCH') {
        return {
          ok: false,
          lockfilePath,
          error: immRes.error || `Integrity mismatch for ${contractId}@${resolvedVersion}`,
          code: immRes.code,
        };
      }
    }

    const tckRes = await resolver.fetchTck(contractId, { version: resolvedVersion, env, cwd: absRoot });
    if (!tckRes.ok && tckRes.code === 'INTEGRITY_MISMATCH') {
      return {
        ok: false,
        lockfilePath,
        error: tckRes.error || `TCK integrity mismatch for ${contractId}`,
        code: tckRes.code,
      };
    }
    const tckUrl = tckRes.ok && tckRes.suite ? tckRes.meta?.resolvedUri || null : null;
    const tckSha256 =
      tckRes.ok && tckRes.suite
        ? tckRes.meta?.sha256 || sha256Hex(`${JSON.stringify(tckRes.suite, null, 2)}\n`)
        : null;

    let providersPin: Record<string, RegistryLockProviderEntry> | undefined;
    if (includeProviders) {
      const registered = listProviders(contractId, { env }).sort((a, b) => a.id.localeCompare(b.id));
      const pinned: Record<string, RegistryLockProviderEntry> = {};
      for (const item of registered) {
        const entryFile = resolveProviderEntrypointFile(item.descriptor, env);
        const entrySha = entryFile ? hashFileSha256(entryFile) : null;
        pinned[item.id] = {
          ...(item.descriptor.contractVersion ? { contractVersion: item.descriptor.contractVersion } : {}),
          ...(entrySha ? { entrypointSha256: entrySha } : {}),
        };
      }
      if (Object.keys(pinned).length > 0) {
        providersPin = pinned;
      }
    }

    entries[contractId] = {
      contract: contractId,
      resolvedVersion,
      resolvedUri,
      contractSha256,
      tckUrl,
      tckSha256,
      ...(providersPin ? { providers: providersPin } : {}),
    };
  }

  const sortedContracts: Record<string, RegistryLockEntry> = {};
  for (const key of Object.keys(entries).sort((a, b) => a.localeCompare(b))) {
    sortedContracts[key] = entries[key]!;
  }

  const lockfile: RegistryLockfile = {
    spiVersion: SPI_VERSION,
    generatedAt: new Date().toISOString(),
    contracts: sortedContracts,
  };
  writeLockfileAtomic(lockfilePath, lockfile);

  return {
    ok: true,
    lockfilePath,
    lockfile,
  };
}

/**
 * Read `harness-spi.lock.json` and verify SHA-256 digests of every locked contract and TCK artifact.
 */
export async function verifyLockfile({
  workspaceRoot = process.cwd(),
  env = process.env,
  lockfileName = 'harness-spi.lock.json',
}: VerifyLockfileOptions = {}): Promise<LockVerifyResult> {
  const absRoot = path.resolve(workspaceRoot);
  const lockfilePath = path.join(absRoot, lockfileName);

  if (!fs.existsSync(lockfilePath)) {
    return {
      ok: false,
      lockfilePath,
      verified: [],
      mismatches: [],
      missing: [],
      error: `Lockfile not found at ${lockfilePath}`,
    };
  }

  const lock = readJsonSafe<Partial<RegistryLockfile> | null>(lockfilePath, null);
  if (!lock || !lock.contracts || typeof lock.contracts !== 'object' || Array.isArray(lock.contracts)) {
    return {
      ok: false,
      lockfilePath,
      verified: [],
      mismatches: [],
      missing: [],
      error: `Invalid or unreadable lockfile at ${lockfilePath}`,
    };
  }

  const verified: string[] = [];
  const mismatches: LockVerifyMismatch[] = [];
  const missing: string[] = [];

  for (const [key, entry] of Object.entries(lock.contracts).sort(([a], [b]) => a.localeCompare(b))) {
    const contractName = entry?.contract || key;
    if (!entry || !entry.resolvedUri || !entry.contractSha256) {
      missing.push(contractName);
      continue;
    }

    let contractValid = true;
    const cCheck = await fetchLiveArtifactSha256(entry.resolvedUri, env);
    if (!cCheck.ok) {
      if (cCheck.missing) {
        missing.push(contractName);
      } else {
        mismatches.push({
          contract: contractName,
          artifact: 'contract',
          uri: entry.resolvedUri,
          expectedSha256: entry.contractSha256,
          actualSha256: null,
          reason: cCheck.reason,
        });
      }
      contractValid = false;
    } else if (cCheck.sha256 !== entry.contractSha256) {
      mismatches.push({
        contract: contractName,
        artifact: 'contract',
        uri: entry.resolvedUri,
        expectedSha256: entry.contractSha256,
        actualSha256: cCheck.sha256,
        reason: `SHA-256 mismatch for contract "${contractName}" (expected ${entry.contractSha256}, got ${cCheck.sha256})`,
      });
      contractValid = false;
    }

    let tckValid = true;
    if (entry.tckUrl && entry.tckSha256) {
      const tCheck = await fetchLiveArtifactSha256(entry.tckUrl, env);
      if (!tCheck.ok) {
        if (tCheck.missing) {
          missing.push(`${contractName}#tck`);
        } else {
          mismatches.push({
            contract: contractName,
            artifact: 'tck',
            uri: entry.tckUrl,
            expectedSha256: entry.tckSha256,
            actualSha256: null,
            reason: tCheck.reason,
          });
        }
        tckValid = false;
      } else if (tCheck.sha256 !== entry.tckSha256) {
        mismatches.push({
          contract: contractName,
          artifact: 'tck',
          uri: entry.tckUrl,
          expectedSha256: entry.tckSha256,
          actualSha256: tCheck.sha256,
          reason: `SHA-256 mismatch for TCK "${contractName}" (expected ${entry.tckSha256}, got ${tCheck.sha256})`,
        });
        tckValid = false;
      }
    }

    let providersValid = true;
    if (entry.providers && typeof entry.providers === 'object') {
      const registered = new Map(listProviders(contractName, { env }).map((item) => [item.id, item]));
      for (const [providerId, pin] of Object.entries(entry.providers).sort(([a], [b]) => a.localeCompare(b))) {
        const current = registered.get(providerId);
        if (!current) {
          missing.push(`${contractName}#provider:${providerId}`);
          providersValid = false;
          continue;
        }
        if (pin.entrypointSha256) {
          const entryFile = resolveProviderEntrypointFile(current.descriptor, env);
          const actualSha = entryFile ? hashFileSha256(entryFile) : null;
          if (!actualSha || actualSha !== pin.entrypointSha256) {
            mismatches.push({
              contract: contractName,
              artifact: 'provider',
              uri: entryFile ?? `provider://${providerId}`,
              expectedSha256: pin.entrypointSha256,
              actualSha256: actualSha,
              reason: actualSha
                ? `Provider "${providerId}" entrypoint SHA-256 mismatch (expected ${pin.entrypointSha256}, got ${actualSha})`
                : `Provider "${providerId}" entrypoint file missing or unreadable`,
            });
            providersValid = false;
          }
        }
      }
    }

    if (contractValid && tckValid && providersValid) {
      verified.push(contractName);
    }
  }

  return {
    ok: mismatches.length === 0 && missing.length === 0,
    lockfilePath,
    verified,
    mismatches,
    missing,
  };
}
