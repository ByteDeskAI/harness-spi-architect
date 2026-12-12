// Authoritative Contract URI Resolver & Pluggable Scheme Handlers for Harness SPI.
// Enforces that EVERY contract, TCK, and versions retrieval resolves its canonical URI first
// and fetches directly from that authoritative local (file://, local/*) or remote (https://, domain/.well-known, registry) location.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_CATALOG_URL,
  SPI_VERSION,
  classifyContractNamespace,
  contractSlug,
  ensurePrivateDir,
  isValidContractId,
  readJsonSafe,
  sha256Hex,
  spiCacheDir,
  spiConfigPath,
  spiLocalContractsDir,
  writeJsonAtomic,
} from './paths.mts';
import {
  compareSemver,
  contractVersionMatchesChannel,
  isValidSemver,
  maxSatisfying,
  parseContractRef,
} from './semver.mts';
import type {
  ConfiguredCatalogEntry,
  ContractSpecification,
  ContractUriResolution,
  ResolvedContractUri,
  SpiConfig,
  SpiErrorCode,
  TckSuite,
} from './types.mts';

export interface UriResolveContext {
  readonly version?: string | null;
  readonly range?: string | null;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
}

export interface UriFetchMeta {
  readonly resolvedUri: string;
  readonly source: string;
  readonly fromCache: boolean;
  readonly sha256?: string;
  readonly etag?: string | null;
  readonly revalidated304?: boolean;
  readonly offlineFallback?: boolean;
  readonly warning?: string;
  readonly locationKind?: string;
  readonly authority?: string;
  readonly resolvedVersion?: string | null;
  readonly wellKnownUri?: string | null;
  readonly url?: string;
  readonly pinnedVersion?: string | null;
  readonly fallbackFloating?: boolean;
}

export interface RawUriFetchSuccess<T = unknown> {
  readonly ok: true;
  readonly data: T;
  readonly meta: UriFetchMeta;
}

export interface RawUriFetchFailure {
  readonly ok: false;
  readonly status?: number;
  readonly code?: SpiErrorCode | 'INTEGRITY_MISMATCH';
  readonly resolvedUri?: string | null;
  readonly error: string;
  readonly resolution?: ResolvedContractUri;
}

export type RawUriFetchResult<T = unknown> = RawUriFetchSuccess<T> | RawUriFetchFailure;

export interface FetchContractResult {
  readonly ok: boolean;
  readonly contract?: ContractSpecification;
  readonly meta?: UriFetchMeta;
  readonly status?: number;
  readonly code?: SpiErrorCode | 'INTEGRITY_MISMATCH';
  readonly resolvedUri?: string | null;
  readonly resolution?: ResolvedContractUri;
  readonly error?: string;
}

export interface FetchTckResult {
  readonly ok: boolean;
  readonly suite?: TckSuite;
  readonly meta?: UriFetchMeta;
  readonly status?: number;
  readonly code?: SpiErrorCode | 'INTEGRITY_MISMATCH';
  readonly resolvedUri?: string | null;
  readonly error?: string;
}

export interface ContractVersionEntry {
  readonly version: string;
  readonly status?: string;
  readonly trust?: string;
  readonly installedAt?: string;
  readonly contractUrl?: string;
  readonly contractSha256?: string;
  readonly tckUrl?: string | null;
  readonly tckSha256?: string | null;
}

export interface InstallLocalContractSuccess {
  readonly ok: true;
  readonly scope: 'user' | 'workspace';
  readonly contract: string;
  readonly version: string;
  readonly installDir: string;
  readonly resolvedContractUri: string;
  readonly resolvedTckUri: string | null;
  readonly resolvedVersionsUri: string;
}

export interface InstallLocalContractFailure {
  readonly ok: false;
  readonly error: string;
}

export type InstallLocalContractResult = InstallLocalContractSuccess | InstallLocalContractFailure;

export interface InstallLocalContractOptions {
  readonly scope?: 'user' | 'workspace';
  readonly workspaceRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}
export interface FetchVersionsResult {
  readonly ok: boolean;
  readonly spiVersion?: string;
  readonly contract?: string;
  readonly latest?: string;
  readonly latestStable?: string | null;
  readonly versions?: readonly ContractVersionEntry[];
  readonly meta?: UriFetchMeta;
  readonly resolvedUri?: string | null;
  readonly resolution?: ResolvedContractUri;
  readonly error?: string;
}

function isAllowedRemoteUrl(rawUrl: string): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly reason: string } {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, reason: `Invalid URL: "${rawUrl}"` };
  }
  if (u.protocol === 'https:') return { ok: true, url: u };
  if (u.protocol === 'http:') {
    const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname);
    if (isLoopback) return { ok: true, url: u };
    return { ok: false, reason: `Plaintext http:// contract URIs are restricted strictly to loopback hosts (got "${u.hostname}")` };
  }
  return { ok: false, reason: `Unsupported remote URI protocol: "${u.protocol}"` };
}

function readRawSpiConfig(env: NodeJS.ProcessEnv = process.env): Partial<SpiConfig> {
  return readJsonSafe<Partial<SpiConfig>>(spiConfigPath(env), {}) || {};
}

function parseDomainMapEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (!env.HARNESS_SPI_DOMAIN_MAP) return {};
  try {
    const parsed = JSON.parse(env.HARNESS_SPI_DOMAIN_MAP);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

interface RegistrySourceInfo {
  readonly id: string;
  readonly locationKind: 'local-mirror' | 'remote-registry';
  readonly scheme: string;
  readonly source: string;
  readonly localDir: string | null;
  readonly authTokenEnv?: string | null;
  readonly verifyIntegrity: boolean;
}

function matchesCatalogScope(scope: string, contractId: string): boolean {
  const s = String(scope || '').trim();
  if (!s) return false;
  if (s === contractId) return true;
  if (s.endsWith('*')) {
    return contractId.startsWith(s.slice(0, -1));
  }
  return false;
}

function catalogEntryToSourceInfo(entry: ConfiguredCatalogEntry): RegistrySourceInfo | null {
  try {
    const u = new URL(entry.source);
    return {
      id: entry.id || 'custom',
      locationKind: u.protocol === 'file:' ? 'local-mirror' : 'remote-registry',
      scheme: u.protocol.replace(':', ''),
      source: entry.source,
      localDir: u.protocol === 'file:' ? path.dirname(path.dirname(fileURLToPath(entry.source))) : null,
      authTokenEnv: entry.authTokenEnv || null,
      verifyIntegrity: entry.verifyIntegrity !== false,
    };
  } catch {
    return null;
  }
}

function scopeSpecificityScore(entry: ConfiguredCatalogEntry, contractId: string): number {
  let best = 0;
  for (const s of entry.scopes || []) {
    const trimmed = String(s || '').trim();
    if (!matchesCatalogScope(trimmed, contractId)) continue;
    if (trimmed === contractId) best = Math.max(best, 10_000 + trimmed.length);
    else best = Math.max(best, trimmed.length);
  }
  return best;
}

function resolveRegistrySourcesForContract(
  contractId: string | null,
  env: NodeJS.ProcessEnv = process.env,
): RegistrySourceInfo[] {
  const cfg = readRawSpiConfig(env);
  const allCatalogs = Array.isArray(cfg.catalogs) ? cfg.catalogs : [];
  const candidates: RegistrySourceInfo[] = [];
  const seenSources = new Set<string>();
  const pushCandidate = (info: RegistrySourceInfo | null): void => {
    if (!info) return;
    const key = `${info.id}:${info.source}`;
    if (seenSources.has(key)) return;
    seenSources.add(key);
    candidates.push(info);
  };

  // 1. Scope-matched catalogs take precedence (exact match or trailing `*` prefix like `@acme/*`).
  if (contractId) {
    const scopedMatches = allCatalogs
      .filter(
        (c) =>
          Boolean(c && c.enabled !== false && c.source && Array.isArray(c.scopes) && c.scopes.length > 0) &&
          c.scopes!.some((s) => matchesCatalogScope(s, contractId)),
      )
      .sort(
        (a, b) =>
          Number(b.priority ?? 100) - Number(a.priority ?? 100) ||
          scopeSpecificityScore(b, contractId) - scopeSpecificityScore(a, contractId) ||
          a.id.localeCompare(b.id),
      );
    for (const c of scopedMatches) {
      pushCandidate(catalogEntryToSourceInfo(c));
    }
  }

  // 2. Non-domain-restricted, non-scope-restricted catalogs (env overrides + configured fallbacks by priority).
  const unscopedPool: Array<{ readonly priority: number; readonly id: string; readonly info: RegistrySourceInfo }> = [];
  if (env.HARNESS_SPI_CATALOG_DIR && String(env.HARNESS_SPI_CATALOG_DIR).trim()) {
    const dir = path.resolve(String(env.HARNESS_SPI_CATALOG_DIR).trim());
    unscopedPool.push({
      priority: 1000,
      id: 'env-local',
      info: {
        id: 'env-local',
        locationKind: 'local-mirror',
        scheme: 'file',
        source: pathToFileURL(path.join(dir, '.well-known', 'harness-spi.json')).toString(),
        localDir: dir,
        verifyIntegrity: true,
      },
    });
  }
  if (env.HARNESS_SPI_CATALOG_URL && String(env.HARNESS_SPI_CATALOG_URL).trim()) {
    const src = String(env.HARNESS_SPI_CATALOG_URL).trim();
    try {
      const u = new URL(src);
      unscopedPool.push({
        priority: 900,
        id: 'env-http',
        info: {
          id: 'env-http',
          locationKind: u.protocol === 'file:' ? 'local-mirror' : 'remote-registry',
          scheme: u.protocol.replace(':', ''),
          source: src,
          localDir: u.protocol === 'file:' ? path.dirname(path.dirname(fileURLToPath(src))) : null,
          verifyIntegrity: env.HARNESS_SPI_SKIP_INTEGRITY !== '1',
        },
      });
    } catch {
      // ignore invalid URL here; resolved handler check will reject cleanly
    }
  }

  for (const c of allCatalogs) {
    if (!c || c.enabled === false || !c.source) continue;
    if (Array.isArray(c.domains) && c.domains.length > 0) continue;
    if (Array.isArray(c.scopes) && c.scopes.length > 0) continue;
    const info = catalogEntryToSourceInfo(c);
    if (info) {
      unscopedPool.push({ priority: Number(c.priority ?? 100), id: info.id, info });
    }
  }

  unscopedPool.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  for (const item of unscopedPool) {
    pushCandidate(item.info);
  }

  if (unscopedPool.length === 0) {
    pushCandidate({
      id: 'official',
      locationKind: 'remote-registry',
      scheme: 'https',
      source: DEFAULT_CATALOG_URL,
      localDir: null,
      verifyIntegrity: true,
    });
  }

  return candidates;
}

function resolveDomainOverride(
  domain: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly source: string; readonly authTokenEnv: string | null; readonly verifyIntegrity: boolean } | null {
  const envMap = parseDomainMapEnv(env);
  if (envMap[domain]) return { source: String(envMap[domain]), authTokenEnv: null, verifyIntegrity: true };

  const cfg = readRawSpiConfig(env);
  if (cfg.domainResolvers && typeof cfg.domainResolvers === 'object' && cfg.domainResolvers[domain]) {
    const entry = cfg.domainResolvers[domain];
    if (typeof entry === 'string') return { source: entry, authTokenEnv: null, verifyIntegrity: true };
    if (entry && typeof entry === 'object' && entry.source) {
      return { source: entry.source, authTokenEnv: entry.authTokenEnv || null, verifyIntegrity: entry.verifyIntegrity !== false };
    }
  }
  for (const c of cfg.catalogs || []) {
    if (!c || c.enabled === false || !c.source) continue;
    if (Array.isArray(c.domains) && c.domains.includes(domain)) {
      return { source: c.source, authTokenEnv: c.authTokenEnv || null, verifyIntegrity: c.verifyIntegrity !== false };
    }
  }
  return null;
}

function normalizeOriginOrWellKnown(source: string): {
  readonly scheme: string;
  readonly localDir: string | null;
  readonly wellKnownUri: string;
  readonly origin: string | null;
} {
  if (source.startsWith('file://')) {
    const p = fileURLToPath(source);
    const rootDir = p.endsWith('harness-spi.json') ? path.dirname(path.dirname(p)) : p;
    return {
      scheme: 'file',
      localDir: rootDir,
      wellKnownUri: pathToFileURL(path.join(rootDir, '.well-known', 'harness-spi.json')).toString(),
      origin: null,
    };
  }
  const u = new URL(source);
  const origin = `${u.protocol}//${u.host}`;
  const wellKnownUri = u.pathname.endsWith('harness-spi.json') ? u.toString() : `${origin}/.well-known/harness-spi.json`;
  return { scheme: u.protocol.replace(':', ''), localDir: null, wellKnownUri, origin };
}

function resolveLocalContractPaths(
  slug: string,
  version: string | null,
  { env = process.env, cwd = process.cwd() }: { readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
) {
  const roots = [
    path.join(path.resolve(cwd), '.harness-spi', 'contracts', slug),
    path.join(spiLocalContractsDir(env), slug),
  ];
  const chosenRoot = roots.find((r) => fs.existsSync(r)) || roots[1]!;
  const contractFile = version
    ? path.join(chosenRoot, version, 'contract.json')
    : path.join(chosenRoot, 'contract.json');
  const fallbackFlatContract = path.join(chosenRoot, 'contract.json');
  const tckFile = version ? path.join(chosenRoot, version, 'tck.json') : path.join(chosenRoot, 'tck.json');
  const versionsFile = path.join(chosenRoot, 'versions.json');

  return {
    rootDir: chosenRoot,
    searchRoots: roots,
    contractFile: fs.existsSync(contractFile) ? contractFile : version ? contractFile : fallbackFlatContract,
    tckFile: fs.existsSync(tckFile) ? tckFile : path.join(chosenRoot, 'tck.json'),
    versionsFile,
  };
}

function uriCacheKey(urlStr: string, env: NodeJS.ProcessEnv): { readonly file: string; readonly meta: string } {
  const u = new URL(urlStr);
  const hostSlug = u.host.replace(/[^a-zA-Z0-9._-]/g, '_');
  const relSlug = u.pathname.replace(/^\/+/, '').replace(/[^a-zA-Z0-9._@/-]/g, '_') || 'index.json';
  const file = path.join(spiCacheDir(env), 'uri', hostSlug, relSlug);
  return { file, meta: `${file}.meta.json` };
}

interface WellKnownJwk {
  readonly kid?: string;
  readonly kty: string;
  readonly crv: string;
  readonly alg?: string;
  readonly use?: string;
  readonly x: string;
}

interface WellKnownManifestWithJwks {
  readonly jwks?: {
    readonly keys?: readonly WellKnownJwk[];
  };
}

interface IntegritySignatureFile {
  readonly spiVersion?: string;
  readonly kid?: string;
  readonly alg?: string;
  readonly target?: string;
  readonly payloadSha256?: string;
  readonly signature?: string;
  readonly sig?: string;
  readonly signedAt?: string;
}

interface ImmutableContractPathParts {
  readonly slug: string;
  readonly version: string;
  readonly artifact: 'contract' | 'tck';
}

function parseImmutableContractPath(pathname: string): ImmutableContractPathParts | null {
  const m = pathname.match(/^\/v0\.1\/contracts\/([^/]+)\/([^/]+)\/(contract|tck)\.json$/);
  if (!m) return null;
  return {
    slug: decodeURIComponent(m[1]!),
    version: decodeURIComponent(m[2]!),
    artifact: m[3] as 'contract' | 'tck',
  };
}

function verifyIntegrityManifestSignature(
  integrityRaw: string,
  wellKnown: WellKnownManifestWithJwks | null,
  sigData: IntegritySignatureFile | null,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const keys = wellKnown?.jwks?.keys;
  if (!Array.isArray(keys) || keys.length === 0 || !sigData) {
    return { ok: true };
  }
  if (sigData.payloadSha256 && sha256Hex(integrityRaw) !== sigData.payloadSha256) {
    return { ok: false, error: 'Integrity manifest signature payloadSha256 mismatch' };
  }
  const matchingJwk = sigData.kid ? keys.find((k) => k.kid === sigData.kid) : keys[0];
  if (!matchingJwk) {
    return { ok: false, error: `No matching public JWK found for kid "${sigData.kid || 'unknown'}"` };
  }
  const sigB64 = sigData.signature || sigData.sig;
  if (!sigB64 || typeof sigB64 !== 'string') {
    return { ok: false, error: 'Missing Ed25519 signature in /v0.1/integrity.sig.json' };
  }
  try {
    const publicKey = crypto.createPublicKey({
      key: { kty: matchingJwk.kty, crv: matchingJwk.crv, x: matchingJwk.x },
      format: 'jwk',
    });
    const verified = crypto.verify(
      null,
      Buffer.from(integrityRaw, 'utf8'),
      publicKey,
      Buffer.from(sigB64, 'base64url'),
    );
    if (!verified) {
      return { ok: false, error: 'Ed25519 signature verification failed for /v0.1/integrity.json' };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: `Ed25519 signature verification error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function checkVersionManifestSha(
  versionsJson: { readonly versions?: readonly ContractVersionEntry[] } | null | undefined,
  version: string,
  artifact: 'contract' | 'tck',
  actualSha: string,
  uriLabel: string,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const entry = versionsJson?.versions?.find((v) => v.version === version);
  const expected = artifact === 'contract' ? entry?.contractSha256 : entry?.tckSha256;
  if (expected && expected !== actualSha) {
    return {
      ok: false,
      error: `SHA-256 integrity mismatch against versions.json for ${uriLabel} (expected ${expected}, got ${actualSha})`,
    };
  }
  return { ok: true };
}

export async function fetchJsonFromResolvedLocation<T = unknown>(
  uri: string | null | undefined,
  {
    integrityUri = null,
    wellKnownUri = null,
    versionsUri = null,
    verifyIntegrity = true,
    authTokenEnv = null,
    query = null,
    env = process.env,
  }: {
    readonly integrityUri?: string | null;
    readonly wellKnownUri?: string | null;
    readonly versionsUri?: string | null;
    readonly verifyIntegrity?: boolean;
    readonly authTokenEnv?: string | null;
    readonly query?: Record<string, string | number | null | undefined> | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<RawUriFetchResult<T>> {
  if (!uri) return { ok: false, error: 'Missing URI' };

  if (uri.startsWith('file://')) {
    const abs = fileURLToPath(uri);
    if (!fs.existsSync(abs)) {
      return { ok: false, status: 404, resolvedUri: uri, error: `Local artifact not found at ${abs}` };
    }
    const raw = fs.readFileSync(abs, 'utf8');
    const actualSha = sha256Hex(raw);
    if (verifyIntegrity) {
      let verifiedByIntegrity = false;
      if (integrityUri && integrityUri.startsWith('file://')) {
        const intPath = fileURLToPath(integrityUri);
        if (fs.existsSync(intPath)) {
          const intRaw = fs.readFileSync(intPath, 'utf8');
          const rootDir = path.dirname(path.dirname(intPath));
          const wkPath =
            wellKnownUri && wellKnownUri.startsWith('file://')
              ? fileURLToPath(wellKnownUri)
              : path.join(rootDir, '.well-known', 'harness-spi.json');
          const sigPath = path.join(path.dirname(intPath), 'integrity.sig.json');
          if (fs.existsSync(wkPath) && fs.existsSync(sigPath)) {
            const wk = readJsonSafe<WellKnownManifestWithJwks | null>(wkPath, null);
            const sig = readJsonSafe<IntegritySignatureFile | null>(sigPath, null);
            if (wk?.jwks?.keys && wk.jwks.keys.length > 0) {
              if (!sig) {
                return {
                  ok: false,
                  code: 'INTEGRITY_MISMATCH',
                  resolvedUri: uri,
                  error: `Unreadable integrity signature at ${sigPath}`,
                };
              }
              const sigCheck = verifyIntegrityManifestSignature(intRaw, wk, sig);
              if (!sigCheck.ok) {
                return {
                  ok: false,
                  code: 'INTEGRITY_MISMATCH',
                  resolvedUri: uri,
                  error: sigCheck.error,
                };
              }
            }
          }
          let intMap: Record<string, string> | undefined;
          try {
            intMap = (JSON.parse(intRaw) as { files?: Record<string, string> })?.files;
          } catch {
            return {
              ok: false,
              code: 'INTEGRITY_MISMATCH',
              resolvedUri: uri,
              error: `Invalid integrity manifest JSON at ${intPath}`,
            };
          }
          if (intMap) {
            const rel = `/${path.relative(rootDir, abs).split(path.sep).join('/')}`;
            if (intMap[rel]) {
              verifiedByIntegrity = true;
              if (intMap[rel] !== actualSha) {
                return {
                  ok: false,
                  code: 'INTEGRITY_MISMATCH',
                  resolvedUri: uri,
                  error: `SHA-256 integrity mismatch for ${uri}`,
                };
              }
            }
          }
        }
      }
      if (!verifiedByIntegrity && versionsUri && versionsUri.startsWith('file://')) {
        const baseName = path.basename(abs);
        if (baseName === 'contract.json' || baseName === 'tck.json') {
          const ver = path.basename(path.dirname(abs));
          const vPath = fileURLToPath(versionsUri);
          const vJson = readJsonSafe<{ versions?: readonly ContractVersionEntry[] } | null>(vPath, null);
          const vCheck = checkVersionManifestSha(
            vJson,
            ver,
            baseName === 'contract.json' ? 'contract' : 'tck',
            actualSha,
            uri,
          );
          if (!vCheck.ok) {
            return { ok: false, code: 'INTEGRITY_MISMATCH', resolvedUri: uri, error: vCheck.error };
          }
        }
      }
    }
    try {
      return {
        ok: true,
        data: JSON.parse(raw) as T,
        meta: { resolvedUri: uri, source: 'file', fromCache: false, sha256: actualSha },
      };
    } catch (err) {
      return { ok: false, resolvedUri: uri, error: `Invalid JSON at ${abs}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  const check = isAllowedRemoteUrl(uri);
  if (!check.ok) return { ok: false, code: 'PERMISSION_DENIED', resolvedUri: uri, error: check.reason };
  const targetUrl = new URL(uri);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== null && v !== undefined && v !== '') targetUrl.searchParams.set(k, String(v));
    }
  }

  const cfg = readRawSpiConfig(env);
  const mode = cfg.catalogMode || 'http-with-cache';
  const canUseCache = !query && mode !== 'http-only';
  const cache = canUseCache ? uriCacheKey(targetUrl.toString(), env) : null;
  const prevMeta = cache ? readJsonSafe<{ etag?: string | null } | null>(cache.meta, null) : null;

  if (mode === 'local-only') {
    if (cache && fs.existsSync(cache.file)) {
      const raw = fs.readFileSync(cache.file, 'utf8');
      return {
        ok: true,
        data: JSON.parse(raw) as T,
        meta: { resolvedUri: targetUrl.toString(), source: 'cache', fromCache: true, sha256: sha256Hex(raw) },
      };
    }
    return { ok: false, resolvedUri: targetUrl.toString(), error: 'Offline (local-only mode) and no cached copy available' };
  }

  const headers: Record<string, string> = { accept: 'application/json' };
  if (prevMeta?.etag && canUseCache) headers['if-none-match'] = prevMeta.etag;
  if (authTokenEnv && env[authTokenEnv]) {
    headers.authorization = `Bearer ${String(env[authTokenEnv]).trim()}`;
  }

  try {
    const resp = await fetch(targetUrl.toString(), { headers, signal: AbortSignal.timeout(6000) });
    if (resp.status === 304 && cache && fs.existsSync(cache.file)) {
      const raw = fs.readFileSync(cache.file, 'utf8');
      return {
        ok: true,
        data: JSON.parse(raw) as T,
        meta: {
          resolvedUri: targetUrl.toString(),
          source: 'http-304',
          fromCache: true,
          revalidated304: true,
          etag: prevMeta?.etag || null,
          sha256: sha256Hex(raw),
        },
      };
    }
    if (!resp.ok) {
      return { ok: false, status: resp.status, resolvedUri: targetUrl.toString(), error: `HTTP ${resp.status} fetching ${targetUrl.toString()}` };
    }
    const raw = await resp.text();
    const actualSha = sha256Hex(raw);

    if (verifyIntegrity && !query) {
      const effectiveIntegrityUri =
        integrityUri && integrityUri.startsWith('http') ? integrityUri : `${targetUrl.origin}/v0.1/integrity.json`;
      const effectiveWellKnownUri =
        wellKnownUri && wellKnownUri.startsWith('http')
          ? wellKnownUri
          : `${targetUrl.origin}/.well-known/harness-spi.json`;
      const effectiveSigUri = effectiveIntegrityUri.replace(/integrity\.json$/, 'integrity.sig.json');
      const authHeaders: Record<string, string> = { accept: 'application/json' };
      if (authTokenEnv && env[authTokenEnv]) {
        authHeaders.authorization = `Bearer ${String(env[authTokenEnv]).trim()}`;
      }

      let verifiedByIntegrity = false;
      try {
        const iResp = await fetch(effectiveIntegrityUri, { headers: authHeaders, signal: AbortSignal.timeout(3000) });
        if (iResp.ok) {
          const intRaw = await iResp.text();
          // Verify Ed25519 signature if /.well-known/harness-spi.json provides jwks AND /v0.1/integrity.sig.json exists.
          let wkManifest: WellKnownManifestWithJwks | null = null;
          let sigPayload: IntegritySignatureFile | null = null;
          let sigPresent = false;
          let sigParseError = false;
          try {
            const [wkResp, sigResp] = await Promise.all([
              fetch(effectiveWellKnownUri, { headers: authHeaders, signal: AbortSignal.timeout(3000) }),
              fetch(effectiveSigUri, { headers: authHeaders, signal: AbortSignal.timeout(3000) }),
            ]);
            if (wkResp.ok) {
              wkManifest = (await wkResp.json()) as WellKnownManifestWithJwks;
            }
            if (sigResp.ok) {
              sigPresent = true;
              try {
                sigPayload = (await sigResp.json()) as IntegritySignatureFile;
              } catch {
                sigParseError = true;
              }
            }
          } catch {
            // well-known or signature endpoint unreachable
          }
          if (wkManifest?.jwks?.keys && wkManifest.jwks.keys.length > 0 && sigPresent) {
            if (sigParseError || !sigPayload) {
              return {
                ok: false,
                code: 'INTEGRITY_MISMATCH',
                resolvedUri: targetUrl.toString(),
                error: `Invalid integrity signature JSON at ${effectiveSigUri}`,
              };
            }
            const sigCheck = verifyIntegrityManifestSignature(intRaw, wkManifest, sigPayload);
            if (!sigCheck.ok) {
              return {
                ok: false,
                code: 'INTEGRITY_MISMATCH',
                resolvedUri: targetUrl.toString(),
                error: sigCheck.error,
              };
            }
          }
          let iJson: { files?: Record<string, string> };
          try {
            iJson = JSON.parse(intRaw) as { files?: Record<string, string> };
          } catch {
            return {
              ok: false,
              code: 'INTEGRITY_MISMATCH',
              resolvedUri: targetUrl.toString(),
              error: `Invalid integrity manifest JSON at ${effectiveIntegrityUri}`,
            };
          }
          const expected = iJson?.files?.[targetUrl.pathname];
          if (expected) {
            verifiedByIntegrity = true;
            if (expected !== actualSha) {
              return {
                ok: false,
                code: 'INTEGRITY_MISMATCH',
                resolvedUri: targetUrl.toString(),
                error: `SHA-256 integrity mismatch for ${targetUrl.toString()} (expected ${expected}, got ${actualSha})`,
              };
            }
          }
        }
      } catch {
        // origin may not publish /v0.1/integrity.json
      }

      if (!verifiedByIntegrity) {
        const imm = parseImmutableContractPath(targetUrl.pathname);
        if (imm) {
          const effectiveVersionsUri =
            versionsUri && versionsUri.startsWith('http')
              ? versionsUri
              : `${targetUrl.origin}/v0.1/contracts/${encodeURIComponent(imm.slug)}/versions.json`;
          try {
            const vResp = await fetch(effectiveVersionsUri, { headers: authHeaders, signal: AbortSignal.timeout(3000) });
            if (vResp.ok) {
              const vJson = (await vResp.json()) as { versions?: readonly ContractVersionEntry[] };
              const vCheck = checkVersionManifestSha(vJson, imm.version, imm.artifact, actualSha, targetUrl.toString());
              if (!vCheck.ok) {
                return {
                  ok: false,
                  code: 'INTEGRITY_MISMATCH',
                  resolvedUri: targetUrl.toString(),
                  error: vCheck.error,
                };
              }
            }
          } catch {
            // versions.json unavailable
          }
        }
      }
    }

    if (cache) {
      ensurePrivateDir(path.dirname(cache.file));
      fs.writeFileSync(cache.file, raw, { encoding: 'utf8', mode: 0o600 });
      writeJsonAtomic(cache.meta, {
        etag: resp.headers.get('etag') || null,
        sha256: actualSha,
        fetchedAt: new Date().toISOString(),
        url: targetUrl.toString(),
      });
    }

    return {
      ok: true,
      data: JSON.parse(raw) as T,
      meta: {
        resolvedUri: targetUrl.toString(),
        source: 'http',
        fromCache: false,
        etag: resp.headers.get('etag') || null,
        sha256: actualSha,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (cache && fs.existsSync(cache.file)) {
      const raw = fs.readFileSync(cache.file, 'utf8');
      return {
        ok: true,
        data: JSON.parse(raw) as T,
        meta: {
          resolvedUri: targetUrl.toString(),
          source: 'cache',
          fromCache: true,
          offlineFallback: true,
          warning: msg,
          sha256: sha256Hex(raw),
        },
      };
    }
    return { ok: false, resolvedUri: targetUrl.toString(), error: `Fetch failed (${targetUrl.toString()}): ${msg}` };
  }
}

/**
 * Pluggable URI Scheme Handler Base Class!
 * Subclass this and register via `resolver.registerHandler(new MyCustomSchemeHandler())`
 * to support custom contract URI schemes (e.g., `mem://`, `oci://`, `git://`, `s3://`).
 */
export abstract class SpiUriSchemeHandler {
  abstract readonly schemeName: string;

  abstract canHandle(rawInput: string, ctx: UriResolveContext): boolean;

  abstract resolve(rawInput: string, ctx: UriResolveContext): ContractUriResolution;

  /**
   * Optional custom JSON fetcher for non-file/non-HTTP schemes (e.g. mem:// or oci://).
   * Return `undefined` to fall through to default file:// / https:// fetching.
   */
  fetchJson?(
    _uri: string,
    _opts: {
      readonly resolved: ResolvedContractUri;
      readonly query?: Record<string, string | number | null | undefined> | null;
      readonly env: NodeJS.ProcessEnv;
    },
  ): Promise<RawUriFetchResult<unknown>> | RawUriFetchResult<unknown>;
}

export class FileUriHandler extends SpiUriSchemeHandler {
  readonly schemeName = 'file';

  override canHandle(raw: string): boolean {
    return raw.startsWith('file://') || path.isAbsolute(raw) || raw.startsWith('./') || raw.startsWith('../');
  }

  override resolve(raw: string, ctx: UriResolveContext): ContractUriResolution {
    let abs: string;
    try {
      abs = raw.startsWith('file://') ? fileURLToPath(raw) : path.resolve(ctx.cwd, raw);
    } catch (err) {
      return { ok: false, error: `Invalid file URI "${raw}": ${err instanceof Error ? err.message : String(err)}` };
    }
    const isDir = fs.existsSync(abs) && fs.statSync(abs).isDirectory();
    const contractFile = isDir ? path.join(abs, 'contract.json') : abs;
    const baseDir = path.dirname(contractFile);
    const tckFile = path.join(baseDir, 'tck.json');
    const versionsFile = path.join(baseDir, 'versions.json');
    return {
      ok: true,
      input: raw,
      locationKind: 'local-file',
      scheme: 'file',
      authority: 'localhost',
      contractId: null,
      slug: null,
      namespace: null,
      requestedVersion: ctx.version || null,
      requestedRange: ctx.range || null,
      resolvedContractUri: pathToFileURL(contractFile).toString(),
      resolvedTckUri: pathToFileURL(tckFile).toString(),
      resolvedVersionsUri: fs.existsSync(versionsFile) ? pathToFileURL(versionsFile).toString() : null,
      localContractPath: contractFile,
      localTckPath: tckFile,
      localVersionsPath: fs.existsSync(versionsFile) ? versionsFile : null,
      wellKnownUri: null,
      integrityUri: null,
    };
  }
}

export class DirectHttpUriHandler extends SpiUriSchemeHandler {
  readonly schemeName = 'http';

  override canHandle(raw: string): boolean {
    return raw.startsWith('https://') || raw.startsWith('http://');
  }

  override resolve(raw: string, ctx: UriResolveContext): ContractUriResolution {
    const check = isAllowedRemoteUrl(raw);
    if (!check.ok) return { ok: false, code: 'PERMISSION_DENIED', error: check.reason };
    const u = check.url;
    const origin = `${u.protocol}//${u.host}`;
    let tckUri: string | null = null;
    let versionsUri: string | null = null;
    if (u.pathname.endsWith('/contract.json')) {
      tckUri = new URL('tck.json', u).toString();
      versionsUri = new URL('../versions.json', u).toString();
    } else {
      const m = u.pathname.match(/^\/v0\.1\/contracts\/([^/]+)\.json$/);
      if (m) {
        const slug = m[1]!;
        tckUri = `${origin}/v0.1/tck/${slug}.tck.json`;
        versionsUri = `${origin}/v0.1/contracts/${slug}/versions.json`;
      }
    }
    return {
      ok: true,
      input: raw,
      locationKind: u.protocol === 'http:' ? 'remote-loopback' : 'remote-direct',
      scheme: u.protocol.replace(':', ''),
      authority: u.host,
      contractId: null,
      slug: null,
      namespace: null,
      requestedVersion: ctx.version || null,
      requestedRange: ctx.range || null,
      resolvedContractUri: u.toString(),
      resolvedTckUri: tckUri,
      resolvedVersionsUri: versionsUri,
      wellKnownUri: `${origin}/.well-known/harness-spi.json`,
      integrityUri: `${origin}/v0.1/integrity.json`,
      verifyIntegrity: ctx.env.HARNESS_SPI_SKIP_INTEGRITY !== '1',
    };
  }
}

function normalizeSpiContractRef(raw: string) {
  let normalized = raw;
  if (normalized.startsWith('spi://')) {
    normalized = normalized.slice('spi://'.length);
    if (normalized.startsWith('core/')) normalized = normalized.slice('core/'.length);
  }
  const parsedRef = parseContractRef(normalized);
  if (!parsedRef || !isValidContractId(parsedRef.contract)) return null;
  return {
    parsedRef,
    contractId: parsedRef.contract,
    ns: classifyContractNamespace(parsedRef.contract),
    slug: contractSlug(parsedRef.contract),
  };
}

export class LocalRegistryUriHandler extends SpiUriSchemeHandler {
  readonly schemeName = 'local';

  override canHandle(raw: string): boolean {
    const info = normalizeSpiContractRef(raw);
    return info !== null && info.ns.tier === 'local';
  }

  override resolve(raw: string, ctx: UriResolveContext): ContractUriResolution {
    const info = normalizeSpiContractRef(raw);
    if (!info) return { ok: false, error: `Invalid local contract ref: "${raw}"` };
    const targetVersion = ctx.version || info.parsedRef.contractVersion || null;
    const targetRange = ctx.range || (!targetVersion ? info.parsedRef.contractRange : null) || null;
    const lp = resolveLocalContractPaths(info.slug, targetVersion, { env: ctx.env, cwd: ctx.cwd });
    return {
      ok: true,
      input: raw,
      normalizedRef: `spi://${info.contractId}`,
      locationKind: 'local-registry',
      scheme: 'file',
      authority: 'local',
      contractId: info.contractId,
      slug: info.slug,
      namespace: info.ns,
      requestedVersion: targetVersion,
      requestedRange: targetRange,
      resolvedContractUri: pathToFileURL(lp.contractFile).toString(),
      resolvedTckUri: pathToFileURL(lp.tckFile).toString(),
      resolvedVersionsUri: pathToFileURL(lp.versionsFile).toString(),
      localRootDir: lp.rootDir,
      localContractPath: lp.contractFile,
      localTckPath: lp.tckFile,
      localVersionsPath: lp.versionsFile,
      searchRoots: lp.searchRoots,
      wellKnownUri: null,
      integrityUri: null,
    };
  }
}

export class DomainUriHandler extends SpiUriSchemeHandler {
  readonly schemeName = 'domain';

  override canHandle(raw: string): boolean {
    const info = normalizeSpiContractRef(raw);
    return info !== null && info.ns.tier === 'domain';
  }

  override resolve(raw: string, ctx: UriResolveContext): ContractUriResolution {
    const info = normalizeSpiContractRef(raw);
    if (!info || !info.ns.owner) return { ok: false, error: `Invalid domain contract ref: "${raw}"` };
    const targetVersion = ctx.version || info.parsedRef.contractVersion || null;
    const targetRange = ctx.range || (!targetVersion ? info.parsedRef.contractRange : null) || null;
    const override = resolveDomainOverride(info.ns.owner, ctx.env);
    const domainSource = override ? override.source : `https://${info.ns.owner}/.well-known/harness-spi.json`;
    const norm = normalizeOriginOrWellKnown(domainSource);
    const relContract = targetVersion
      ? `/v0.1/contracts/${info.slug}/${targetVersion}/contract.json`
      : `/v0.1/contracts/${info.slug}.json`;
    const relTck = targetVersion
      ? `/v0.1/contracts/${info.slug}/${targetVersion}/tck.json`
      : `/v0.1/tck/${info.slug}.tck.json`;
    const relVersions = `/v0.1/contracts/${info.slug}/versions.json`;

    if (norm.scheme === 'file' && norm.localDir) {
      const cPath = path.join(norm.localDir, relContract.replace(/^\/+/, ''));
      const tPath = path.join(norm.localDir, relTck.replace(/^\/+/, ''));
      const vPath = path.join(norm.localDir, relVersions.replace(/^\/+/, ''));
      return {
        ok: true,
        input: raw,
        normalizedRef: `spi://${info.contractId}`,
        locationKind: 'local-domain-mirror',
        scheme: 'file',
        authority: info.ns.owner,
        contractId: info.contractId,
        slug: info.slug,
        namespace: info.ns,
        requestedVersion: targetVersion,
        requestedRange: targetRange,
        resolvedContractUri: pathToFileURL(cPath).toString(),
        resolvedTckUri: pathToFileURL(tPath).toString(),
        resolvedVersionsUri: pathToFileURL(vPath).toString(),
        localContractPath: cPath,
        localTckPath: tPath,
        localVersionsPath: vPath,
        localDir: norm.localDir,
        wellKnownUri: norm.wellKnownUri,
        integrityUri: pathToFileURL(path.join(norm.localDir, 'v0.1', 'integrity.json')).toString(),
        verifyIntegrity: override ? override.verifyIntegrity : true,
      };
    }

    const remoteCheck = isAllowedRemoteUrl(norm.wellKnownUri);
    if (!remoteCheck.ok) return { ok: false, code: 'PERMISSION_DENIED', error: remoteCheck.reason };

    return {
      ok: true,
      input: raw,
      normalizedRef: `spi://${info.contractId}`,
      locationKind: 'remote-domain',
      scheme: norm.scheme,
      authority: info.ns.owner,
      contractId: info.contractId,
      slug: info.slug,
      namespace: info.ns,
      requestedVersion: targetVersion,
      requestedRange: targetRange,
      resolvedContractUri: `${norm.origin}${relContract}`,
      resolvedTckUri: `${norm.origin}${relTck}`,
      resolvedVersionsUri: `${norm.origin}${relVersions}`,
      wellKnownUri: norm.wellKnownUri,
      integrityUri: `${norm.origin}/v0.1/integrity.json`,
      authTokenEnv: override?.authTokenEnv || null,
      verifyIntegrity: override ? override.verifyIntegrity : ctx.env.HARNESS_SPI_SKIP_INTEGRITY !== '1',
    };
  }
}

export class RegistryUriHandler extends SpiUriSchemeHandler {
  readonly schemeName = 'registry';

  override canHandle(raw: string): boolean {
    const info = normalizeSpiContractRef(raw);
    return info !== null && (info.ns.tier === 'core' || info.ns.tier === 'org');
  }

  resolveCandidates(raw: string, ctx: UriResolveContext): ContractUriResolution[] {
    const info = normalizeSpiContractRef(raw);
    if (!info) return [{ ok: false, error: `Invalid registry contract ref: "${raw}"` }];
    const targetVersion = ctx.version || info.parsedRef.contractVersion || null;
    const targetRange = ctx.range || (!targetVersion ? info.parsedRef.contractRange : null) || null;
    const sources = resolveRegistrySourcesForContract(info.contractId, ctx.env);
    const candidateIds = sources.map((s) => s.id);
    const relContract = targetVersion
      ? `/v0.1/contracts/${info.slug}/${targetVersion}/contract.json`
      : `/v0.1/contracts/${info.slug}.json`;
    const relTck = targetVersion
      ? `/v0.1/contracts/${info.slug}/${targetVersion}/tck.json`
      : `/v0.1/tck/${info.slug}.tck.json`;
    const relVersions = `/v0.1/contracts/${info.slug}/versions.json`;

    const out: ContractUriResolution[] = [];
    for (const reg of sources) {
      if (reg.scheme === 'file' && reg.localDir) {
        const cPath = path.join(reg.localDir, relContract.replace(/^\/+/, ''));
        const tPath = path.join(reg.localDir, relTck.replace(/^\/+/, ''));
        const vPath = path.join(reg.localDir, relVersions.replace(/^\/+/, ''));
        out.push({
          ok: true,
          input: raw,
          normalizedRef: info.ns.tier === 'core' ? `spi://core/${info.contractId}` : `spi://${info.contractId}`,
          locationKind: 'local-mirror',
          scheme: 'file',
          authority: reg.id,
          contractId: info.contractId,
          slug: info.slug,
          namespace: info.ns,
          requestedVersion: targetVersion,
          requestedRange: targetRange,
          resolvedContractUri: pathToFileURL(cPath).toString(),
          resolvedTckUri: pathToFileURL(tPath).toString(),
          resolvedVersionsUri: pathToFileURL(vPath).toString(),
          localContractPath: cPath,
          localTckPath: tPath,
          localVersionsPath: vPath,
          localDir: reg.localDir,
          wellKnownUri: reg.source,
          integrityUri: pathToFileURL(path.join(reg.localDir, 'v0.1', 'integrity.json')).toString(),
          verifyIntegrity: reg.verifyIntegrity,
          candidateCatalogs: candidateIds,
        });
        continue;
      }

      const norm = normalizeOriginOrWellKnown(reg.source);
      const remoteCheck = isAllowedRemoteUrl(norm.wellKnownUri);
      if (!remoteCheck.ok) {
        out.push({ ok: false, code: 'PERMISSION_DENIED', error: remoteCheck.reason });
        continue;
      }

      out.push({
        ok: true,
        input: raw,
        normalizedRef: info.ns.tier === 'core' ? `spi://core/${info.contractId}` : `spi://${info.contractId}`,
        locationKind: reg.locationKind,
        scheme: norm.scheme,
        authority: new URL(norm.origin!).host,
        contractId: info.contractId,
        slug: info.slug,
        namespace: info.ns,
        requestedVersion: targetVersion,
        requestedRange: targetRange,
        resolvedContractUri: `${norm.origin}${relContract}`,
        resolvedTckUri: `${norm.origin}${relTck}`,
        resolvedVersionsUri: `${norm.origin}${relVersions}`,
        wellKnownUri: norm.wellKnownUri,
        integrityUri: `${norm.origin}/v0.1/integrity.json`,
        authTokenEnv: reg.authTokenEnv || null,
        verifyIntegrity: reg.verifyIntegrity,
        candidateCatalogs: candidateIds,
      });
    }
    return out;
  }

  override resolve(raw: string, ctx: UriResolveContext): ContractUriResolution {
    const candidates = this.resolveCandidates(raw, ctx);
    return candidates[0] ?? { ok: false, error: `No registry source available for "${raw}"` };
  }
}

/**
 * Extensible Contract URI Resolver & Authoritative Fetcher.
 * Supports registering custom `SpiUriSchemeHandler` subclasses (evaluated before built-ins).
 */
export class ContractUriResolver {
  private readonly handlers: SpiUriSchemeHandler[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly defaultCwd: string;

  constructor({
    env = process.env,
    cwd = process.cwd(),
    handlers,
  }: { readonly env?: NodeJS.ProcessEnv; readonly cwd?: string; readonly handlers?: SpiUriSchemeHandler[] } = {}) {
    this.env = env;
    this.defaultCwd = cwd;
    this.handlers = handlers
      ? [...handlers]
      : [
          new FileUriHandler(),
          new DirectHttpUriHandler(),
          new LocalRegistryUriHandler(),
          new DomainUriHandler(),
          new RegistryUriHandler(),
        ];
  }

  /** Prepend a custom URI scheme handler (takes precedence over built-in handlers). */
  registerHandler(handler: SpiUriSchemeHandler): this {
    this.handlers.unshift(handler);
    return this;
  }

  private findHandler(raw: string, ctx: UriResolveContext): SpiUriSchemeHandler | null {
    for (const h of this.handlers) {
      if (h.canHandle(raw, ctx)) return h;
    }
    return null;
  }

  resolve(
    refOrUri: string,
    { version = null, range = null, env = this.env, cwd = this.defaultCwd }: { readonly version?: string | null; readonly range?: string | null; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
  ): ContractUriResolution {
    const raw = String(refOrUri || '').trim();
    if (!raw) return { ok: false, error: 'Missing contract ID or URI' };
    const ctx: UriResolveContext = { version, range, env, cwd };
    const handler = this.findHandler(raw, ctx);
    if (!handler) {
      return {
        ok: false,
        error: `Invalid contract ID or URI: "${raw}". Use <id>@<epoch>, @<org>/<id>@<epoch>, <domain>/<id>@<epoch>, local/<id>@<epoch>, spi://..., https://..., or file://...`,
      };
    }
    return handler.resolve(raw, ctx);
  }

  private resolveCandidatesForInput(
    refOrUri: string,
    { version = null, range = null, env = this.env, cwd = this.defaultCwd }: { readonly version?: string | null; readonly range?: string | null; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
  ): { readonly handler: SpiUriSchemeHandler | null; readonly candidates: ContractUriResolution[] } {
    const raw = String(refOrUri || '').trim();
    if (!raw) return { handler: null, candidates: [{ ok: false, error: 'Missing contract ID or URI' }] };
    const ctx: UriResolveContext = { version, range, env, cwd };
    const handler = this.findHandler(raw, ctx);
    if (!handler) {
      return {
        handler: null,
        candidates: [
          {
            ok: false,
            error: `Invalid contract ID or URI: "${raw}". Use <id>@<epoch>, @<org>/<id>@<epoch>, <domain>/<id>@<epoch>, local/<id>@<epoch>, spi://..., https://..., or file://...`,
          },
        ],
      };
    }
    if (handler instanceof RegistryUriHandler) {
      return { handler, candidates: handler.resolveCandidates(raw, ctx) };
    }
    return { handler, candidates: [handler.resolve(raw, ctx)] };
  }

  private async fetchViaHandler<T>(
    handler: SpiUriSchemeHandler | null,
    resolved: ResolvedContractUri,
    uri: string | null,
    opts: {
      readonly integrityUri?: string | null;
      readonly wellKnownUri?: string | null;
      readonly versionsUri?: string | null;
      readonly verifyIntegrity?: boolean;
      readonly authTokenEnv?: string | null;
      readonly query?: Record<string, string | number | null | undefined> | null;
      readonly env: NodeJS.ProcessEnv;
    },
  ): Promise<RawUriFetchResult<T>> {
    if (uri && handler?.fetchJson) {
      const custom = await handler.fetchJson(uri, { resolved, query: opts.query, env: opts.env });
      if (custom) return custom as RawUriFetchResult<T>;
    }
    return fetchJsonFromResolvedLocation<T>(uri, opts);
  }

  async fetchVersions(
    refOrUri: string,
    { env = this.env, cwd = this.defaultCwd }: { readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
  ): Promise<FetchVersionsResult> {
    const { handler, candidates } = this.resolveCandidatesForInput(refOrUri, { env, cwd });
    const first = candidates[0];
    if (!first) return { ok: false, error: `Cannot resolve "${refOrUri}"` };
    if (!first.ok) return first;
    const resolved = first;

    if (resolved.locationKind === 'local-registry') {
      if (resolved.localVersionsPath && fs.existsSync(resolved.localVersionsPath)) {
        const data = readJsonSafe<Record<string, unknown> | null>(resolved.localVersionsPath, null);
        if (data) {
          return {
            ok: true,
            ...(data as Partial<FetchVersionsResult>),
            meta: {
              resolvedUri: resolved.resolvedVersionsUri || '',
              locationKind: resolved.locationKind,
              source: 'file',
              fromCache: false,
            },
          };
        }
      }
      const versions: ContractVersionEntry[] = [];
      if (resolved.localRootDir && fs.existsSync(resolved.localRootDir)) {
        for (const ent of fs.readdirSync(resolved.localRootDir, { withFileTypes: true })) {
          if (ent.isDirectory() && isValidSemver(ent.name)) {
            const cf = path.join(resolved.localRootDir, ent.name, 'contract.json');
            if (fs.existsSync(cf)) {
              const tf = path.join(resolved.localRootDir, ent.name, 'tck.json');
              versions.push({
                version: ent.name,
                status: 'draft',
                trust: 'local',
                contractUrl: pathToFileURL(cf).toString(),
                tckUrl: fs.existsSync(tf) ? pathToFileURL(tf).toString() : null,
              });
            }
          }
        }
        const flat = path.join(resolved.localRootDir, 'contract.json');
        if (versions.length === 0 && fs.existsSync(flat)) {
          const c = readJsonSafe<{ version?: string; status?: string } | null>(flat, null);
          if (c?.version) {
            versions.push({
              version: c.version,
              status: c.status || 'draft',
              trust: 'local',
              contractUrl: pathToFileURL(flat).toString(),
            });
          }
        }
      }
      if (versions.length === 0) {
        return {
          ok: false,
          resolvedUri: resolved.resolvedVersionsUri,
          error: `No local contract installed for "${resolved.contractId}" under ${resolved.localRootDir}`,
        };
      }
      versions.sort((a, b) => compareSemver(b.version, a.version));
      return {
        ok: true,
        spiVersion: SPI_VERSION,
        contract: resolved.contractId || undefined,
        latest: versions[0]!.version,
        latestStable: versions.find((v) => !v.version.includes('-'))?.version || null,
        versions,
        meta: {
          resolvedUri: resolved.resolvedVersionsUri || '',
          locationKind: resolved.locationKind,
          source: 'file',
          fromCache: false,
        },
      };
    }

    let firstFailure: FetchVersionsResult | null = null;
    for (const candidate of candidates) {
      if (!candidate.ok) {
        if (candidate.code === 'PERMISSION_DENIED') return candidate;
        firstFailure ??= candidate;
        continue;
      }
      if (!candidate.resolvedVersionsUri) {
        firstFailure ??= { ok: false, error: `Cannot derive versions endpoint for URI "${refOrUri}"` };
        continue;
      }
      const res = await this.fetchViaHandler<Record<string, unknown>>(handler, candidate, candidate.resolvedVersionsUri, {
        integrityUri: candidate.integrityUri,
        wellKnownUri: candidate.wellKnownUri,
        verifyIntegrity: false,
        authTokenEnv: candidate.authTokenEnv,
        env,
      });
      if (res.ok) {
        return {
          ok: true,
          ...(res.data as Partial<FetchVersionsResult>),
          meta: { ...res.meta, locationKind: candidate.locationKind, authority: candidate.authority },
        };
      }
      if (res.code === 'INTEGRITY_MISMATCH' || res.code === 'PERMISSION_DENIED') {
        return { ...res, resolution: candidate };
      }
      firstFailure ??= { ...res, resolution: candidate };
    }
    return firstFailure ?? { ok: false, error: `Cannot derive versions endpoint for URI "${refOrUri}"` };
  }

  async fetchContract(
    refOrUri: string,
    {
      version = null,
      range = null,
      fields = null,
      env = this.env,
      cwd = this.defaultCwd,
    }: {
      readonly version?: string | null;
      readonly range?: string | null;
      readonly fields?: string | null;
      readonly env?: NodeJS.ProcessEnv;
      readonly cwd?: string;
    } = {},
  ): Promise<FetchContractResult> {
    const initial = this.resolveCandidatesForInput(refOrUri, { version, range, env, cwd });
    let handler = initial.handler;
    const first = initial.candidates[0];
    if (!first) return { ok: false, error: `Cannot resolve "${refOrUri}"` };
    if (!first.ok) return first;

    let candidatesToTry = initial.candidates;
    if (!first.requestedVersion && first.requestedRange) {
      const vers = await this.fetchVersions(first.contractId || refOrUri, { env, cwd });
      if (vers.ok && Array.isArray(vers.versions)) {
        const list = vers.versions
          .map((v) => (typeof v === 'string' ? v : v.version))
          .filter((x): x is string => Boolean(x));
        const best = maxSatisfying(list, first.requestedRange);
        if (!best) {
          return {
            ok: false,
            resolvedUri: first.resolvedVersionsUri,
            error: `No published revision of "${first.contractId}" satisfies SemVer range "${first.requestedRange}" (available: ${list.join(', ') || 'none'})`,
          };
        }
        const pinned = this.resolveCandidatesForInput(first.contractId || refOrUri, { version: best, env, cwd });
        handler = pinned.handler;
        candidatesToTry = pinned.candidates;
      }
    }

    let firstFailure: FetchContractResult | null = null;
    for (const cand of candidatesToTry) {
      if (!cand.ok) {
        if (cand.code === 'PERMISSION_DENIED') return cand;
        firstFailure ??= cand;
        continue;
      }
      let resolved = cand;

      if (resolved.locationKind === 'remote-domain' && resolved.wellKnownUri && !resolved.requestedVersion && !resolved.requestedRange) {
        const wk = await fetchJsonFromResolvedLocation<{ endpoints?: { contracts?: string } }>(resolved.wellKnownUri, {
          verifyIntegrity: false,
          authTokenEnv: resolved.authTokenEnv,
          env,
        });
        if (wk.ok && wk.data?.endpoints?.contracts) {
          const origin = new URL(resolved.wellKnownUri).origin;
          const idxUri = new URL(wk.data.endpoints.contracts, origin).toString();
          const idx = await fetchJsonFromResolvedLocation<{ items?: Array<{ id: string; url?: string }> }>(idxUri, {
            integrityUri: resolved.integrityUri,
            wellKnownUri: resolved.wellKnownUri,
            verifyIntegrity: resolved.verifyIntegrity,
            authTokenEnv: resolved.authTokenEnv,
            env,
          });
          if (!idx.ok && idx.code === 'INTEGRITY_MISMATCH') {
            return { ...idx, resolution: resolved };
          }
          if (idx.ok && Array.isArray(idx.data?.items)) {
            const targetContractId = resolved.contractId;
            const match = idx.data.items.find((it) => it.id === targetContractId);
            if (match?.url) {
              resolved = { ...resolved, resolvedContractUri: new URL(match.url, origin).toString() };
            }
          }
        }
      }

      const fetched = await this.fetchViaHandler<ContractSpecification>(handler, resolved, resolved.resolvedContractUri, {
        integrityUri: resolved.integrityUri,
        wellKnownUri: resolved.wellKnownUri,
        versionsUri: resolved.resolvedVersionsUri,
        verifyIntegrity: resolved.verifyIntegrity !== false,
        authTokenEnv: resolved.authTokenEnv,
        query: fields ? { fields } : null,
        env,
      });
      if (!fetched.ok) {
        if (fetched.code === 'INTEGRITY_MISMATCH' || fetched.code === 'PERMISSION_DENIED') {
          return { ...fetched, resolution: resolved };
        }
        firstFailure ??= { ...fetched, resolution: resolved };
        continue;
      }

      let contract: ContractSpecification = fetched.data;
      if (fields && resolved.scheme === 'file') {
        const want = String(fields)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const out: Record<string, unknown> = {};
        if (contract.id !== undefined) out.id = contract.id;
        if (contract.spiVersion !== undefined) out.spiVersion = contract.spiVersion;
        for (const f of want) {
          if (Object.prototype.hasOwnProperty.call(contract, f)) out[f] = (contract as Record<string, unknown>)[f];
        }
        contract = out as ContractSpecification;
      }

      return {
        ok: true,
        contract,
        meta: {
          ...fetched.meta,
          locationKind: resolved.locationKind,
          authority: resolved.authority,
          resolvedVersion: resolved.requestedVersion || contract?.version || null,
          wellKnownUri: resolved.wellKnownUri || null,
        },
      };
    }

    return firstFailure ?? { ok: false, error: `Failed to fetch contract "${refOrUri}"` };
  }

  async fetchTck(
    refOrUri: string,
    {
      version = null,
      env = this.env,
      cwd = this.defaultCwd,
    }: { readonly version?: string | null; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
  ): Promise<FetchTckResult> {
    const { handler, candidates } = this.resolveCandidatesForInput(refOrUri, { version, env, cwd });
    const first = candidates[0];
    if (!first) return { ok: false, error: `Cannot resolve "${refOrUri}"` };
    if (!first.ok) return first;

    let firstFailure: FetchTckResult | null = null;
    for (const resolved of candidates) {
      if (!resolved.ok) {
        if (resolved.code === 'PERMISSION_DENIED') return resolved;
        firstFailure ??= resolved;
        continue;
      }
      if (resolved.resolvedTckUri) {
        const pinned = await this.fetchViaHandler<TckSuite>(handler, resolved, resolved.resolvedTckUri, {
          integrityUri: resolved.integrityUri,
          wellKnownUri: resolved.wellKnownUri,
          versionsUri: resolved.resolvedVersionsUri,
          verifyIntegrity: resolved.verifyIntegrity !== false,
          authTokenEnv: resolved.authTokenEnv,
          env,
        });
        if (pinned.ok) {
          return {
            ok: true,
            suite: pinned.data,
            meta: {
              ...pinned.meta,
              url: resolved.resolvedTckUri.startsWith('http') ? new URL(resolved.resolvedTckUri).pathname : resolved.resolvedTckUri,
              locationKind: resolved.locationKind,
              authority: resolved.authority,
              pinnedVersion: resolved.requestedVersion || pinned.data?.version || null,
              fallbackFloating: false,
            },
          };
        }
        if (pinned.code === 'INTEGRITY_MISMATCH' || pinned.code === 'PERMISSION_DENIED') return pinned;
        firstFailure ??= pinned;
      }
    }

    if (first.requestedVersion && first.contractId) {
      const floatingSet = this.resolveCandidatesForInput(first.contractId, { env, cwd });
      for (const floating of floatingSet.candidates) {
        if (!floating.ok || !floating.resolvedTckUri || floating.resolvedTckUri === first.resolvedTckUri) continue;
        const res = await this.fetchViaHandler<TckSuite>(floatingSet.handler, floating, floating.resolvedTckUri, {
          integrityUri: floating.integrityUri,
          wellKnownUri: floating.wellKnownUri,
          versionsUri: floating.resolvedVersionsUri,
          verifyIntegrity: floating.verifyIntegrity !== false,
          authTokenEnv: floating.authTokenEnv,
          env,
        });
        if (res.ok) {
          return {
            ok: true,
            suite: res.data,
            meta: {
              ...res.meta,
              url: floating.resolvedTckUri.startsWith('http') ? new URL(floating.resolvedTckUri).pathname : floating.resolvedTckUri,
              locationKind: floating.locationKind,
              authority: floating.authority,
              pinnedVersion: null,
              fallbackFloating: true,
            },
          };
        }
        if (res.code === 'INTEGRITY_MISMATCH' || res.code === 'PERMISSION_DENIED') return res;
      }
    }

    return firstFailure ?? {
      ok: false,
      resolvedUri: first.resolvedTckUri,
      error: `TCK suite not found at resolved URI: ${first.resolvedTckUri || refOrUri}`,
    };
  }

  installLocal(
    sourceDirOrFile: string,
    opts: InstallLocalContractOptions = {},
  ): InstallLocalContractResult {
    return installLocalContract(sourceDirOrFile, {
      scope: opts.scope ?? 'user',
      workspaceRoot: opts.workspaceRoot ?? this.defaultCwd,
      env: opts.env ?? this.env,
    });
  }
}

export function resolveContractUri(
  refOrUri: string,
  opts: { readonly version?: string | null; readonly range?: string | null; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
): ContractUriResolution {
  return new ContractUriResolver({ env: opts.env ?? process.env, cwd: opts.cwd ?? process.cwd() }).resolve(refOrUri, opts);
}

export async function fetchVersionsFromUri(
  refOrUri: string,
  opts: { readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
): Promise<FetchVersionsResult> {
  return new ContractUriResolver({ env: opts.env ?? process.env, cwd: opts.cwd ?? process.cwd() }).fetchVersions(refOrUri, opts);
}

export async function fetchContractFromUri(
  refOrUri: string,
  opts: {
    readonly version?: string | null;
    readonly range?: string | null;
    readonly fields?: string | null;
    readonly env?: NodeJS.ProcessEnv;
    readonly cwd?: string;
  } = {},
): Promise<FetchContractResult> {
  return new ContractUriResolver({ env: opts.env ?? process.env, cwd: opts.cwd ?? process.cwd() }).fetchContract(refOrUri, opts);
}

export async function fetchTckFromUri(
  refOrUri: string,
  opts: { readonly version?: string | null; readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {},
): Promise<FetchTckResult> {
  return new ContractUriResolver({ env: opts.env ?? process.env, cwd: opts.cwd ?? process.cwd() }).fetchTck(refOrUri, opts);
}

// Install a local draft contract + companion TCK into ~/.config/harness-spi/local-contracts/<slug>/ (or workspace .harness-spi/contracts/<slug>/).
export function installLocalContract(
  sourceDirOrFile: string,
  { scope = 'user', workspaceRoot = process.cwd(), env = process.env }: InstallLocalContractOptions = {},
): InstallLocalContractResult {
  const abs = path.resolve(sourceDirOrFile);
  const isDir = fs.existsSync(abs) && fs.statSync(abs).isDirectory();
  const contractFile = isDir ? path.join(abs, 'contract.json') : abs;
  const tckFile = path.join(path.dirname(contractFile), 'tck.json');
  const contract = readJsonSafe<ContractSpecification | null>(contractFile, null);
  if (!contract || typeof contract !== 'object') {
    return { ok: false as const, error: `Unreadable contract JSON at ${contractFile}` };
  }
  if (!isValidContractId(contract.id)) {
    return { ok: false as const, error: `Invalid contract id "${contract.id}"` };
  }
  if (!isValidSemver(contract.version) || !contractVersionMatchesChannel(contract.id, contract.version)) {
    return { ok: false as const, error: `Contract version "${contract.version}" does not match epoch channel "${contract.id}"` };
  }

  const slug = contractSlug(contract.id);
  const baseRoot =
    scope === 'workspace'
      ? path.join(path.resolve(workspaceRoot), '.harness-spi', 'contracts', slug)
      : path.join(spiLocalContractsDir(env), slug);
  const verDir = path.join(baseRoot, contract.version);
  ensurePrivateDir(verDir);

  const contractRaw = `${JSON.stringify(contract, null, 2)}\n`;
  const installedContractPath = path.join(verDir, 'contract.json');
  const flatContractPath = path.join(baseRoot, 'contract.json');
  fs.writeFileSync(installedContractPath, contractRaw, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(flatContractPath, contractRaw, { encoding: 'utf8', mode: 0o600 });

  let installedTckPath: string | null = null;
  let tckSha: string | null = null;
  const tck = readJsonSafe<TckSuite | null>(tckFile, null);
  if (tck) {
    const tckRaw = `${JSON.stringify(tck, null, 2)}\n`;
    installedTckPath = path.join(verDir, 'tck.json');
    fs.writeFileSync(installedTckPath, tckRaw, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(path.join(baseRoot, 'tck.json'), tckRaw, { encoding: 'utf8', mode: 0o600 });
    tckSha = sha256Hex(tckRaw);
  }

  const versionsPath = path.join(baseRoot, 'versions.json');
  const existing = readJsonSafe<{ versions?: ContractVersionEntry[] }>(versionsPath, { versions: [] });
  const filtered = (existing.versions || []).filter((v) => v.version !== contract.version);
  filtered.push({
    version: contract.version,
    status: contract.status || 'draft',
    trust: 'local',
    installedAt: new Date().toISOString(),
    contractUrl: pathToFileURL(installedContractPath).toString(),
    contractSha256: sha256Hex(contractRaw),
    tckUrl: installedTckPath ? pathToFileURL(installedTckPath).toString() : null,
    tckSha256: tckSha,
  });
  filtered.sort((a, b) => compareSemver(b.version, a.version));
  writeJsonAtomic(versionsPath, {
    spiVersion: SPI_VERSION,
    contract: contract.id,
    latest: filtered[0]!.version,
    latestStable: filtered.find((v) => !v.version.includes('-'))?.version || null,
    versions: filtered,
  });

  return {
    ok: true as const,
    scope,
    contract: contract.id,
    version: contract.version,
    installDir: baseRoot,
    resolvedContractUri: pathToFileURL(installedContractPath).toString(),
    resolvedTckUri: installedTckPath ? pathToFileURL(installedTckPath).toString() : null,
    resolvedVersionsUri: pathToFileURL(versionsPath).toString(),
  };
}
