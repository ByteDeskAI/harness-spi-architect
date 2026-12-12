// Filesystem-backed Writable Catalog & Registry Store for self-hosted and local writable servers.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { diffContracts, lintContract } from '../lib/contracts-lifecycle.mts';
import {
  SPI_VERSION,
  classifyContractNamespace,
  contractSlug,
  ensurePrivateDir,
  isValidContractId,
  isValidProviderId,
  readJsonSafe,
  sha256Hex,
  writeJsonAtomic,
} from '../lib/paths.mts';
import type {
  RegistryProviderEntry,
  RegistryVersionEntry,
  RegistryVersionsManifest,
} from '../lib/registry-builder.mts';
import { tokenizeQuery, type SearchIndex, type SearchIndexDocument } from '../lib/search-engine.mts';
import { compareSemver, parseSemver } from '../lib/semver.mts';
import type { ContractSpecification, TckSuite } from '../lib/types.mts';

const DEFAULT_CATALOG_VERSION = '0.1.0';
const MAX_FEED_EVENTS = 200;

export interface WritableFsCatalogStoreOptions {
  readonly dataDir: string;
  readonly adminToken?: string;
  readonly registryId?: string;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly catalogVersion?: string;
}

export interface PublisherRecord {
  readonly id: string;
  readonly handle: string;
  readonly tokenSha256: string;
  readonly allowedPrefixes: readonly string[];
  readonly trust: string;
  readonly createdAt: string;
}

export interface PublisherInput {
  readonly id?: string;
  readonly handle: string;
  readonly token?: string;
  readonly tokenSha256?: string;
  readonly allowedPrefixes: readonly string[];
  readonly trust?: string;
}

interface PublishersFile {
  readonly spiVersion: string;
  readonly publishers: readonly PublisherRecord[];
}

export interface StoreAuthSuccess {
  readonly ok: true;
  readonly isAdmin: boolean;
  readonly handle: string;
  readonly allowedPrefixes: readonly string[];
  readonly trust: string;
}

export interface StoreAuthFailure {
  readonly ok: false;
  readonly error: string;
}

export type StoreAuthResult = StoreAuthSuccess | StoreAuthFailure;

export interface PublishContractInput {
  readonly contract?: ContractSpecification | null;
  readonly tck?: TckSuite | null;
}

export interface PublishContractResult {
  readonly ok: boolean;
  readonly status: number;
  readonly contract?: string;
  readonly version?: string;
  readonly trust?: string;
  readonly sha256?: string;
  readonly immutableUrl?: string;
  readonly floatingUrl?: string;
  readonly versionsUrl?: string;
  readonly error?: string;
  readonly errors?: readonly string[];
  readonly warnings?: readonly string[];
  readonly breaking?: readonly string[];
}

export interface DeprecateContractInput {
  readonly reason?: string;
  readonly replacementId?: string;
  readonly replacement?: string;
}

export interface DeprecateContractResult {
  readonly ok: boolean;
  readonly status: number;
  readonly contract?: string;
  readonly deprecationStatus?: string;
  readonly reason?: string | null;
  readonly replacementId?: string | null;
  readonly error?: string;
}

export interface YankContractInput {
  readonly reason?: string;
}

export interface YankContractResult {
  readonly ok: boolean;
  readonly status: number;
  readonly contract?: string;
  readonly version?: string;
  readonly versionStatus?: string;
  readonly latest?: string | null;
  readonly latestStable?: string | null;
  readonly error?: string;
}

export interface ProviderQueryFilters {
  readonly contract?: string | null;
  readonly trust?: string | null;
  readonly providerId?: string | null;
  readonly tckPassed?: boolean | null;
}

export interface ProviderIndexResponse {
  readonly ok: true;
  readonly spiVersion: string;
  readonly count: number;
  readonly items: readonly RegistryProviderEntry[];
}

export interface RegisterProviderInput {
  readonly providerId?: string;
  readonly id?: string;
  readonly contractId?: string;
  readonly contract?: string;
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
}

export interface RegisterProviderResult {
  readonly ok: boolean;
  readonly status: number;
  readonly provider?: RegistryProviderEntry;
  readonly error?: string;
}

export interface ChangelogFeedEvent {
  readonly id: string;
  readonly event_type: string;
  readonly contract_id: string | null;
  readonly version: string | null;
  readonly trust: string | null;
  readonly summary: string;
  readonly actor: string | null;
  readonly created_at: string;
}

export interface FeedResponse {
  readonly ok: true;
  readonly spiVersion: string;
  readonly items: readonly ChangelogFeedEvent[];
}

interface ContractIndexItem {
  readonly id: string;
  readonly version: string | null;
  readonly name: string;
  readonly trust: string;
  readonly status: string;
  readonly namespace: string;
  readonly owner: string | null;
  readonly sourceDomain: string | null;
  readonly cardinality: string;
  readonly failMode: string;
  readonly summary: string;
  readonly features?: unknown;
  readonly supportedTransports?: readonly string[];
  readonly tags?: readonly string[];
  readonly deprecated?: boolean;
  readonly deprecationReason?: string | null;
  readonly replacementId?: string | null;
  readonly url: string;
  readonly immutableUrl: string | null;
  readonly versionsUrl: string;
  readonly tckUrl: string;
  readonly estimatedTokens: number;
  readonly sha256: string;
}

interface ContractsIndexFile {
  readonly spiVersion: string;
  readonly count: number;
  readonly items: readonly ContractIndexItem[];
}

interface TckIndexItem {
  readonly contract: string;
  readonly version: string;
  readonly checks: number;
  readonly url: string;
  readonly sha256: string;
  readonly estimatedTokens: number;
}

interface TckIndexFile {
  readonly spiVersion: string;
  readonly count: number;
  readonly items: readonly TckIndexItem[];
}

function constantTimeTokenEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a.toLowerCase(), 'utf8');
  const bb = Buffer.from(b.toLowerCase(), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function estimateTokens(value: unknown): number {
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  return Math.max(1, Math.ceil(str.length / 4));
}

function selectFloatingVersion(versions: readonly RegistryVersionEntry[]): {
  readonly latest: string | null;
  readonly latestStable: string | null;
} {
  const active = [...versions]
    .filter((v) => v.status !== 'yanked' && v.status !== 'archived')
    .sort((a, b) => compareSemver(b.version, a.version));
  const stable = active.find((v) => {
    const sv = parseSemver(v.version);
    return sv !== null && sv.prerelease.length === 0;
  });
  const latestStable = stable ? stable.version : null;
  const latest = latestStable ?? active[0]?.version ?? null;
  return { latest, latestStable };
}

function slugToContractId(slug: string): string {
  return slug.replace(/__/g, '/');
}

function isAuthorizedForContract(auth: StoreAuthSuccess, contractId: string): boolean {
  if (auth.isAdmin || auth.allowedPrefixes.includes('*')) return true;
  return auth.allowedPrefixes.some((p) => contractId === p || contractId.startsWith(p));
}

export class WritableFsCatalogStore {
  readonly writable: true = true;
  readonly dataDir: string;
  private readonly adminToken: string | null;
  private readonly registryId: string;
  private readonly name: string;
  private readonly baseUrl: string;
  private readonly catalogVersion: string;

  constructor(opts: WritableFsCatalogStoreOptions) {
    this.dataDir = path.resolve(opts.dataDir);
    this.adminToken = opts.adminToken?.trim() || null;
    this.registryId = opts.registryId?.trim() || 'local-writable-registry';
    this.name = opts.name?.trim() || 'Harness SPI Writable Registry';
    this.baseUrl = opts.baseUrl?.trim() || 'http://127.0.0.1:4173';
    this.catalogVersion = opts.catalogVersion?.trim() || DEFAULT_CATALOG_VERSION;
    this.ensureInitialized();
  }

  private resolveSafeTarget(relPath: string): string | null {
    const clean = String(relPath || '').replace(/^\/+/, '');
    if (!clean || clean.includes('..') || clean.includes('\0')) return null;
    if (clean === 'publishers.json') return null;
    const target = path.resolve(this.dataDir, clean);
    if (!target.startsWith(this.dataDir + path.sep) && target !== this.dataDir) return null;
    return target;
  }

  private writeDataFile(relUrlPath: string, content: unknown, isJson = true): { readonly path: string; readonly sha256: string; readonly serialized: string } {
    const clean = relUrlPath.replace(/^\/+/, '');
    const target = path.resolve(this.dataDir, clean);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const serialized = isJson ? `${JSON.stringify(content, null, 2)}\n` : String(content);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, serialized, 'utf8');
    fs.renameSync(tmp, target);
    return { path: `/${clean}`, sha256: sha256Hex(serialized), serialized };
  }

  private ensureInitialized(): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const publishersPath = path.join(this.dataDir, 'publishers.json');
    if (!fs.existsSync(publishersPath)) {
      writeJsonAtomic(publishersPath, { spiVersion: SPI_VERSION, publishers: [] });
    }
    if (this.readRaw('/v0.1/contracts/index.json') === null) {
      this.writeDataFile('/v0.1/contracts/index.json', { spiVersion: SPI_VERSION, count: 0, items: [] });
    }
    if (this.readRaw('/v0.1/tck/index.json') === null) {
      this.writeDataFile('/v0.1/tck/index.json', { spiVersion: SPI_VERSION, count: 0, items: [] });
    }
    if (this.readRaw('/v0.1/providers/index.json') === null) {
      this.writeDataFile('/v0.1/providers/index.json', { spiVersion: SPI_VERSION, count: 0, items: [] });
    }
    if (this.readRaw('/v0.1/search-index.json') === null) {
      this.writeDataFile('/v0.1/search-index.json', {
        spiVersion: SPI_VERSION,
        catalogVersion: this.catalogVersion,
        algorithm: 'bm25-faceted-v1',
        docCount: 0,
        avgDocLen: 1,
        docFreq: {},
        documents: [],
      });
    }
    if (this.readRaw('/v0.1/feed.json') === null) {
      this.writeDataFile('/v0.1/feed.json', { ok: true, spiVersion: SPI_VERSION, items: [] });
    }
    if (this.readRaw('/llms.txt') === null) {
      this.writeDataFile('/llms.txt', `# ${this.name}\n\n> Writable Harness SPI Registry\n`, false);
    }
    if (this.readRaw('/v0.1/integrity.json') === null || this.readRaw('/.well-known/harness-spi.json') === null) {
      this.recomputeIntegrityAndManifest();
    }
  }

  readRaw(relPath: string): string | null {
    const target = this.resolveSafeTarget(relPath);
    if (!target) return null;
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return null;
    return fs.readFileSync(target, 'utf8');
  }

  readJson<T = unknown>(relPath: string): T | null {
    const raw = this.readRaw(relPath);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  /**
   * Registers or updates a publisher in `publishers.json` using SHA-256 token hashing.
   */
  addPublisher(input: PublisherInput): PublisherRecord {
    const handle = input.handle.trim();
    if (!handle) {
      throw new Error('Publisher handle is required');
    }
    const tokenSha256 = input.tokenSha256
      ? input.tokenSha256.trim().toLowerCase()
      : input.token
        ? sha256Hex(input.token.trim())
        : '';
    if (!tokenSha256) {
      throw new Error('Either token or tokenSha256 is required');
    }

    const publishersPath = path.join(this.dataDir, 'publishers.json');
    ensurePrivateDir(this.dataDir);
    const current = readJsonSafe<PublishersFile>(publishersPath, { spiVersion: SPI_VERSION, publishers: [] });
    const record: PublisherRecord = {
      id: input.id?.trim() || `pub-${handle}`,
      handle,
      tokenSha256,
      allowedPrefixes: [...input.allowedPrefixes],
      trust: input.trust?.trim() || 'community',
      createdAt: new Date().toISOString(),
    };
    const nextList = [
      ...current.publishers.filter((p) => p.handle !== handle && p.id !== record.id),
      record,
    ];
    writeJsonAtomic(publishersPath, { spiVersion: SPI_VERSION, publishers: nextList });
    return record;
  }

  authenticate(bearerToken: string): StoreAuthResult {
    const token = bearerToken.trim();
    if (!token) {
      return { ok: false, error: 'Empty bearer token' };
    }
    if (this.adminToken && constantTimeTokenEqual(token, this.adminToken)) {
      return {
        ok: true,
        isAdmin: true,
        handle: 'admin',
        allowedPrefixes: ['*'],
        trust: 'official',
      };
    }

    const publishersPath = path.join(this.dataDir, 'publishers.json');
    const file = readJsonSafe<PublishersFile | null>(publishersPath, null);
    if (!file || !Array.isArray(file.publishers)) {
      return { ok: false, error: 'Invalid publisher token' };
    }
    const tokenHash = sha256Hex(token);
    for (const pub of file.publishers) {
      const storedHash = pub.tokenSha256 || (pub as unknown as { token_sha256?: string }).token_sha256 || '';
      if (storedHash && constantTimeHexEqual(tokenHash, storedHash)) {
        const prefixes = Array.isArray(pub.allowedPrefixes)
          ? pub.allowedPrefixes
          : Array.isArray((pub as unknown as { allowed_prefixes?: string[] }).allowed_prefixes)
            ? (pub as unknown as { allowed_prefixes: string[] }).allowed_prefixes
            : [];
        return {
          ok: true,
          isAdmin: false,
          handle: pub.handle,
          allowedPrefixes: prefixes,
          trust: pub.trust || 'community',
        };
      }
    }
    return { ok: false, error: 'Invalid publisher token' };
  }

  publishContract(payload: PublishContractInput, auth: StoreAuthSuccess): PublishContractResult {
    const contract = payload.contract ?? null;
    const tck = payload.tck ?? null;
    const lint = lintContract({ contract, tck });
    if (!lint.ok || !contract) {
      return {
        ok: false,
        status: 400,
        error: lint.errors[0] || 'Contract validation failed',
        errors: lint.errors,
        warnings: lint.warnings,
      };
    }

    const ns = classifyContractNamespace(contract.id);
    if (ns.tier === 'local') {
      return {
        ok: false,
        status: 400,
        error: 'Private local/* contracts cannot be published to the registry',
      };
    }
    if (ns.tier === 'core' && !auth.isAdmin) {
      return {
        ok: false,
        status: 403,
        error: 'Bare core contracts require registry admin authorization',
      };
    }
    if (!isAuthorizedForContract(auth, contract.id)) {
      return {
        ok: false,
        status: 403,
        error: `Publisher "${auth.handle}" is not authorized for "${contract.id}"`,
      };
    }

    const slug = contractSlug(contract.id);
    const version = String(contract.version);
    const immContractUrl = `/v0.1/contracts/${slug}/${version}/contract.json`;
    if (this.readRaw(immContractUrl) !== null) {
      return {
        ok: false,
        status: 409,
        error: `Revision ${contract.id}@${version} is immutable and already published`,
      };
    }

    const versionsUrl = `/v0.1/contracts/${slug}/versions.json`;
    const prevVersions = this.readJson<RegistryVersionsManifest>(versionsUrl);
    if (prevVersions && Array.isArray(prevVersions.versions)) {
      const nonYanked = prevVersions.versions
        .filter((v) => v.status !== 'yanked' && v.status !== 'archived')
        .sort((a, b) => compareSemver(b.version, a.version));
      const comparisonTarget =
        nonYanked.find((v) => compareSemver(v.version, version) < 0) ??
        (nonYanked[0] && compareSemver(version, nonYanked[0].version) > 0 ? nonYanked[0] : null);
      if (comparisonTarget) {
        const prevContract = this.readJson<ContractSpecification>(comparisonTarget.contractUrl);
        if (prevContract) {
          const diff = diffContracts(prevContract, contract);
          const breaking = diff.breaking ?? [];
          if (breaking.length > 0) {
            return {
              ok: false,
              status: 422,
              error: `Breaking changes detected against ${contract.id} v${comparisonTarget.version}`,
              breaking,
            };
          }
        }
      }
    }

    const now = new Date().toISOString();
    const enrichedContract: ContractSpecification = {
      ...contract,
      spiVersion: SPI_VERSION,
      chunkId: `contract:${contract.id}`,
      estimatedTokens: estimateTokens(contract),
      tckUrl: `/v0.1/tck/${slug}.tck.json`,
      immutableUrl: immContractUrl,
      immutableTckUrl: tck ? `/v0.1/contracts/${slug}/${version}/tck.json` : null,
      versionsUrl,
    };
    const immContractMeta = this.writeDataFile(immContractUrl, enrichedContract);

    let immTckUrl: string | null = null;
    let immTckSha: string | null = null;
    let enrichedTck: TckSuite | null = null;
    if (tck) {
      immTckUrl = `/v0.1/contracts/${slug}/${version}/tck.json`;
      enrichedTck = { ...tck, spiVersion: SPI_VERSION, version };
      const immTckMeta = this.writeDataFile(immTckUrl, enrichedTck);
      immTckSha = immTckMeta.sha256;
    }

    const existingEntries = prevVersions?.versions ? [...prevVersions.versions] : [];
    const newEntry: RegistryVersionEntry = {
      version,
      status: String(contract.status || 'stable'),
      trust: auth.trust,
      contractUrl: immContractUrl,
      contractSha256: immContractMeta.sha256,
      tckUrl: immTckUrl,
      tckSha256: immTckSha,
      publishedAt: now,
    };
    const mergedEntries = [...existingEntries.filter((e) => e.version !== version), newEntry].sort((a, b) =>
      compareSemver(b.version, a.version),
    );
    const { latest, latestStable } = selectFloatingVersion(mergedEntries);
    const nextManifest: RegistryVersionsManifest = {
      spiVersion: SPI_VERSION,
      contract: contract.id,
      latest,
      latestStable,
      versions: mergedEntries,
    };
    this.writeDataFile(versionsUrl, nextManifest);

    const floatingVersion = latest ?? version;
    const floatingContract =
      floatingVersion === version
        ? enrichedContract
        : (this.readJson<ContractSpecification>(`/v0.1/contracts/${slug}/${floatingVersion}/contract.json`) ??
          enrichedContract);
    const floatingEntry = mergedEntries.find((e) => e.version === floatingVersion) ?? newEntry;
    const floatingTck =
      floatingVersion === version
        ? enrichedTck
        : floatingEntry.tckUrl
          ? this.readJson<TckSuite>(floatingEntry.tckUrl)
          : null;

    this.syncFloatingArtifacts(contract.id, slug, floatingContract, floatingTck, floatingEntry);
    this.appendFeedEvent({
      id: crypto.randomUUID(),
      event_type: existingEntries.length > 0 ? 'contract.updated' : 'contract.published',
      contract_id: contract.id,
      version,
      trust: auth.trust,
      summary: `${existingEntries.length > 0 ? 'Updated' : 'Published'} ${contract.id} v${version}`,
      actor: auth.handle,
      created_at: now,
    });
    this.recomputeLlmsTxt();
    this.recomputeIntegrityAndManifest();

    return {
      ok: true,
      status: 201,
      contract: contract.id,
      version,
      trust: auth.trust,
      sha256: immContractMeta.sha256,
      immutableUrl: immContractUrl,
      floatingUrl: `/v0.1/contracts/${slug}.json`,
      versionsUrl,
      warnings: lint.warnings,
    };
  }

  deprecateContract(slugOrId: string, payload: DeprecateContractInput, auth: StoreAuthSuccess): DeprecateContractResult {
    const slug = slugOrId.includes('/') ? contractSlug(slugOrId) : slugOrId;
    const contractId = slugOrId.includes('/') ? slugOrId : slugToContractId(slug);
    const floatingPath = `/v0.1/contracts/${slug}.json`;
    const floating = this.readJson<ContractSpecification>(floatingPath);
    if (!floating) {
      return { ok: false, status: 404, error: `Contract "${contractId}" not found` };
    }
    if (!isAuthorizedForContract(auth, floating.id)) {
      return { ok: false, status: 403, error: `Publisher "${auth.handle}" is not authorized for "${floating.id}"` };
    }

    const reason = payload.reason?.trim() || null;
    const replacementId = payload.replacementId?.trim() || payload.replacement?.trim() || null;
    const updatedContract: ContractSpecification = {
      ...floating,
      status: 'deprecated',
      deprecated: true,
      ...(reason ? { deprecationReason: reason } : {}),
      ...(replacementId ? { replacementId } : {}),
    };
    const meta = this.writeDataFile(floatingPath, updatedContract);

    const idx = this.readJson<ContractsIndexFile>('/v0.1/contracts/index.json') ?? {
      spiVersion: SPI_VERSION,
      count: 0,
      items: [],
    };
    const nextItems = idx.items.map((item) =>
      item.id === floating.id
        ? {
            ...item,
            status: 'deprecated',
            deprecated: true,
            deprecationReason: reason,
            replacementId,
            sha256: meta.sha256,
          }
        : item,
    );
    this.writeDataFile('/v0.1/contracts/index.json', {
      spiVersion: SPI_VERSION,
      count: nextItems.length,
      items: nextItems,
    });

    this.updateSearchIndexForContract(updatedContract, {
      trust: nextItems.find((i) => i.id === floating.id)?.trust ?? auth.trust,
      status: 'deprecated',
      sourceDomain: nextItems.find((i) => i.id === floating.id)?.sourceDomain ?? null,
    });

    this.appendFeedEvent({
      id: crypto.randomUUID(),
      event_type: 'contract.deprecated',
      contract_id: floating.id,
      version: floating.version,
      trust: auth.trust,
      summary: `Deprecated ${floating.id}${replacementId ? ` in favor of ${replacementId}` : ''}${reason ? `: ${reason}` : ''}`,
      actor: auth.handle,
      created_at: new Date().toISOString(),
    });
    this.recomputeLlmsTxt();
    this.recomputeIntegrityAndManifest();

    return {
      ok: true,
      status: 200,
      contract: floating.id,
      deprecationStatus: 'deprecated',
      reason,
      replacementId,
    };
  }

  yankContractVersion(
    slugOrId: string,
    version: string,
    payload: YankContractInput,
    auth: StoreAuthSuccess,
  ): YankContractResult {
    const slug = slugOrId.includes('/') ? contractSlug(slugOrId) : slugOrId;
    const contractId = slugOrId.includes('/') ? slugOrId : slugToContractId(slug);
    const versionsUrl = `/v0.1/contracts/${slug}/versions.json`;
    const manifest = this.readJson<RegistryVersionsManifest>(versionsUrl);
    if (!manifest) {
      return { ok: false, status: 404, error: `Contract "${contractId}" not found` };
    }
    if (!isAuthorizedForContract(auth, manifest.contract)) {
      return { ok: false, status: 403, error: `Publisher "${auth.handle}" is not authorized for "${manifest.contract}"` };
    }
    const targetEntry = manifest.versions.find((v) => v.version === version);
    if (!targetEntry) {
      return { ok: false, status: 404, error: `Version "${version}" not found for "${manifest.contract}"` };
    }

    const now = new Date().toISOString();
    const reason = payload.reason?.trim() || null;
    const updatedVersions: RegistryVersionEntry[] = manifest.versions.map((v) =>
      v.version === version
        ? {
            ...v,
            status: 'yanked',
            ...(reason ? { yankReason: reason } : {}),
          }
        : v,
    );
    const { latest, latestStable } = selectFloatingVersion(updatedVersions);
    const nextManifest: RegistryVersionsManifest = {
      spiVersion: SPI_VERSION,
      contract: manifest.contract,
      latest,
      latestStable,
      versions: updatedVersions,
    };
    this.writeDataFile(versionsUrl, nextManifest);

    if (latest) {
      const nextEntry = updatedVersions.find((v) => v.version === latest)!;
      const nextContract = this.readJson<ContractSpecification>(nextEntry.contractUrl);
      const nextTck = nextEntry.tckUrl ? this.readJson<TckSuite>(nextEntry.tckUrl) : null;
      if (nextContract) {
        this.syncFloatingArtifacts(manifest.contract, slug, nextContract, nextTck, nextEntry);
      }
    } else {
      const floatingPath = `/v0.1/contracts/${slug}.json`;
      const prevFloating = this.readJson<ContractSpecification>(floatingPath);
      if (prevFloating) {
        const yankedFloating: ContractSpecification = { ...prevFloating, status: 'yanked' };
        const meta = this.writeDataFile(floatingPath, yankedFloating);
        const idx = this.readJson<ContractsIndexFile>('/v0.1/contracts/index.json') ?? {
          spiVersion: SPI_VERSION,
          count: 0,
          items: [],
        };
        const nextItems = idx.items.map((item) =>
          item.id === manifest.contract ? { ...item, status: 'yanked', sha256: meta.sha256 } : item,
        );
        this.writeDataFile('/v0.1/contracts/index.json', {
          spiVersion: SPI_VERSION,
          count: nextItems.length,
          items: nextItems,
        });
        this.updateSearchIndexForContract(yankedFloating, {
          trust: targetEntry.trust,
          status: 'yanked',
          sourceDomain: nextItems.find((i) => i.id === manifest.contract)?.sourceDomain ?? null,
        });
      }
    }

    this.appendFeedEvent({
      id: crypto.randomUUID(),
      event_type: 'contract.yanked',
      contract_id: manifest.contract,
      version,
      trust: targetEntry.trust,
      summary: `Yanked ${manifest.contract} v${version}${reason ? `: ${reason}` : ''}`,
      actor: auth.handle,
      created_at: now,
    });
    this.recomputeLlmsTxt();
    this.recomputeIntegrityAndManifest();

    return {
      ok: true,
      status: 200,
      contract: manifest.contract,
      version,
      versionStatus: 'yanked',
      latest,
      latestStable,
    };
  }

  listProviders(filters: ProviderQueryFilters = {}): ProviderIndexResponse {
    const raw = this.readJson<{ spiVersion?: string; items?: RegistryProviderEntry[] }>('/v0.1/providers/index.json');
    let items = Array.isArray(raw?.items) ? [...raw.items] : [];
    if (filters.contract) {
      items = items.filter((p) => p.contractId === filters.contract);
    }
    if (filters.trust) {
      items = items.filter((p) => p.trust === filters.trust);
    }
    if (filters.providerId) {
      items = items.filter((p) => p.providerId === filters.providerId);
    }
    if (typeof filters.tckPassed === 'boolean') {
      items = items.filter((p) => p.tckPassed === filters.tckPassed);
    }
    return {
      ok: true,
      spiVersion: SPI_VERSION,
      count: items.length,
      items,
    };
  }

  registerProvider(payload: RegisterProviderInput, auth: StoreAuthSuccess): RegisterProviderResult {
    const providerId = String(payload.providerId ?? payload.id ?? '').trim();
    const contractId = String(payload.contractId ?? payload.contract ?? '').trim();
    if (!isValidProviderId(providerId)) {
      return { ok: false, status: 400, error: `Invalid providerId "${providerId}"` };
    }
    if (!isValidContractId(contractId)) {
      return { ok: false, status: 400, error: `Invalid contractId "${contractId}"` };
    }
    const contractVersion = String(payload.contractVersion ?? '1.0.0').trim();
    if (!parseSemver(contractVersion)) {
      return { ok: false, status: 400, error: `Invalid SemVer contractVersion "${contractVersion}"` };
    }
    const now = new Date().toISOString();
    const pluginName = payload.pluginName?.trim() || providerId;
    const pluginVersion = payload.pluginVersion?.trim() || '1.0.0';
    const entry: RegistryProviderEntry = {
      id: `${contractId}:${providerId}@${contractVersion}`,
      providerId,
      contractId,
      contractVersion,
      pluginName,
      pluginVersion,
      repositoryUrl: payload.repositoryUrl ?? null,
      marketplace: payload.marketplace ?? null,
      tckPassed: Boolean(payload.tckPassed),
      tckChecksPassed: Number(payload.tckChecksPassed ?? 0),
      tckChecksTotal: Number(payload.tckChecksTotal ?? 0),
      tckSha256: payload.tckSha256 ?? null,
      publisherHandle: auth.handle,
      trust: auth.trust,
      summary: payload.summary?.trim() || `${providerId} provider for ${contractId}`,
      updatedAt: now,
    };

    const current = this.readJson<{ spiVersion?: string; items?: RegistryProviderEntry[] }>('/v0.1/providers/index.json');
    const existing = Array.isArray(current?.items) ? current.items : [];
    const filtered = existing.filter(
      (item) =>
        !(
          item.providerId === entry.providerId &&
          item.contractId === entry.contractId &&
          item.contractVersion === entry.contractVersion &&
          item.pluginVersion === entry.pluginVersion
        ),
    );
    const nextItems = [...filtered, entry].sort(
      (a, b) => a.contractId.localeCompare(b.contractId) || a.providerId.localeCompare(b.providerId),
    );
    this.writeDataFile('/v0.1/providers/index.json', {
      spiVersion: SPI_VERSION,
      count: nextItems.length,
      items: nextItems,
    });

    this.appendFeedEvent({
      id: crypto.randomUUID(),
      event_type: 'provider.attested',
      contract_id: contractId,
      version: contractVersion,
      trust: auth.trust,
      summary: `Registered provider attestation ${providerId} for ${contractId} (${entry.tckChecksPassed}/${entry.tckChecksTotal} TCK checks)`,
      actor: auth.handle,
      created_at: now,
    });
    this.recomputeIntegrityAndManifest();

    return {
      ok: true,
      status: 201,
      provider: entry,
    };
  }

  getFeed(): FeedResponse {
    const raw = this.readJson<FeedResponse>('/v0.1/feed.json');
    return {
      ok: true,
      spiVersion: SPI_VERSION,
      items: Array.isArray(raw?.items) ? raw.items : [],
    };
  }

  private syncFloatingArtifacts(
    contractId: string,
    slug: string,
    floatingContract: ContractSpecification,
    floatingTck: TckSuite | null,
    entry: RegistryVersionEntry,
  ): void {
    const ns = classifyContractNamespace(contractId);
    const sourceDomain = ns.tier === 'domain' ? ns.owner : null;
    const status = String(floatingContract.status || entry.status || 'stable');
    const floatingPath = `/v0.1/contracts/${slug}.json`;
    const floatingMeta = this.writeDataFile(floatingPath, floatingContract);

    const idx = this.readJson<ContractsIndexFile>('/v0.1/contracts/index.json') ?? {
      spiVersion: SPI_VERSION,
      count: 0,
      items: [],
    };
    const nextItem: ContractIndexItem = {
      id: contractId,
      version: floatingContract.version,
      name: floatingContract.name,
      trust: entry.trust,
      status,
      namespace: ns.tier,
      owner: ns.owner,
      sourceDomain,
      cardinality: floatingContract.cardinality,
      failMode: floatingContract.failMode,
      summary: floatingContract.summary,
      features: floatingContract.features,
      supportedTransports: floatingContract.supportedTransports,
      tags: floatingContract.tags,
      url: floatingPath,
      immutableUrl: entry.contractUrl,
      versionsUrl: `/v0.1/contracts/${slug}/versions.json`,
      tckUrl: `/v0.1/tck/${slug}.tck.json`,
      estimatedTokens: estimateTokens(floatingContract),
      sha256: floatingMeta.sha256,
    };
    const nextItems = [...idx.items.filter((i) => i.id !== contractId), nextItem].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    this.writeDataFile('/v0.1/contracts/index.json', {
      spiVersion: SPI_VERSION,
      count: nextItems.length,
      items: nextItems,
    });
    this.updateSearchIndexForContract(floatingContract, { trust: entry.trust, status, sourceDomain });

    if (floatingTck) {
      const tckPath = `/v0.1/tck/${slug}.tck.json`;
      const tckMeta = this.writeDataFile(tckPath, floatingTck);
      const tIdx = this.readJson<TckIndexFile>('/v0.1/tck/index.json') ?? {
        spiVersion: SPI_VERSION,
        count: 0,
        items: [],
      };
      const nextTckItem: TckIndexItem = {
        contract: contractId,
        version: floatingTck.version ?? floatingContract.version,
        checks: floatingTck.checks.length,
        url: tckPath,
        sha256: tckMeta.sha256,
        estimatedTokens: estimateTokens(floatingTck),
      };
      const nextTckItems = [...tIdx.items.filter((t) => t.contract !== contractId), nextTckItem].sort((a, b) =>
        a.contract.localeCompare(b.contract),
      );
      this.writeDataFile('/v0.1/tck/index.json', {
        spiVersion: SPI_VERSION,
        count: nextTckItems.length,
        items: nextTckItems,
      });
      this.updateSearchIndexForTck(contractId, floatingTck, tckPath, {
        trust: entry.trust,
        status,
        namespace: ns.tier,
        sourceDomain,
      });
    }
  }

  private updateSearchIndexForContract(
    contract: ContractSpecification,
    meta: { readonly trust: string; readonly status: string; readonly sourceDomain: string | null },
  ): void {
    const ns = classifyContractNamespace(contract.id);
    const slug = contractSlug(contract.id);
    const allFeatures = [...(contract.features?.required ?? []), ...(contract.features?.optional ?? [])];
    const transports = contract.supportedTransports ?? [];
    const tags = contract.tags ?? [];
    const synonyms = contract.synonyms ?? [];
    const text = [
      contract.id,
      contract.name,
      contract.cardinality,
      contract.failMode,
      contract.summary,
      ns.tier,
      meta.sourceDomain ?? '',
      meta.trust,
      meta.status,
      ...tags,
      ...synonyms,
      ...Object.keys(contract.operations || {}),
      ...allFeatures,
      ...transports,
    ].join(' ');

    const doc: SearchIndexDocument = {
      chunkId: `contract:${contract.id}`,
      kind: 'contract',
      id: contract.id,
      title: `${contract.name} (${contract.id})`,
      url: `/v0.1/contracts/${slug}.json`,
      summary: contract.summary,
      estimatedTokens: estimateTokens(contract),
      facets: {
        kind: 'contract',
        cardinality: contract.cardinality,
        failMode: contract.failMode,
        trust: meta.trust,
        status: meta.status,
        namespace: ns.tier,
        sourceDomain: meta.sourceDomain,
        transports,
        features: allFeatures,
        tags,
      },
      tokens: tokenizeQuery(text),
    };
    this.upsertSearchDoc(doc);
  }

  private updateSearchIndexForTck(
    contractId: string,
    tck: TckSuite,
    url: string,
    meta: { readonly trust: string; readonly status: string; readonly namespace: string; readonly sourceDomain: string | null },
  ): void {
    const doc: SearchIndexDocument = {
      chunkId: `tck:${contractId}`,
      kind: 'tck',
      id: contractId,
      title: `TCK Conformance Suite for ${contractId}`,
      url,
      summary: tck.summary,
      estimatedTokens: estimateTokens(tck),
      facets: {
        kind: 'tck',
        contract: contractId,
        trust: meta.trust,
        status: meta.status,
        namespace: meta.namespace,
        sourceDomain: meta.sourceDomain,
        tags: ['tck', 'conformance', 'verify', contractId],
      },
      tokens: tokenizeQuery(`tck conformance verify test ${contractId} ${tck.summary}`),
    };
    this.upsertSearchDoc(doc);
  }

  private upsertSearchDoc(doc: SearchIndexDocument): void {
    const prev = this.readJson<SearchIndex>('/v0.1/search-index.json');
    const docs = [...(prev?.documents ?? []).filter((d) => d.chunkId !== doc.chunkId), doc].sort((a, b) =>
      a.chunkId.localeCompare(b.chunkId),
    );
    const avgDocLen = docs.length > 0 ? docs.reduce((sum, d) => sum + (d.tokens?.length ?? 0), 0) / docs.length : 1;
    const docFreq: Record<string, number> = {};
    for (const d of docs) {
      for (const tok of new Set(d.tokens ?? [])) {
        docFreq[tok] = (docFreq[tok] || 0) + 1;
      }
    }
    this.writeDataFile('/v0.1/search-index.json', {
      spiVersion: SPI_VERSION,
      catalogVersion: this.catalogVersion,
      algorithm: 'bm25-faceted-v1',
      docCount: docs.length,
      avgDocLen,
      docFreq,
      documents: docs,
    });
  }

  private appendFeedEvent(event: ChangelogFeedEvent): void {
    const prev = this.getFeed();
    const items = [event, ...prev.items].slice(0, MAX_FEED_EVENTS);
    this.writeDataFile('/v0.1/feed.json', {
      ok: true,
      spiVersion: SPI_VERSION,
      items,
    });
  }

  private recomputeLlmsTxt(): void {
    const idx = this.readJson<ContractsIndexFile>('/v0.1/contracts/index.json');
    const items = idx?.items ?? [];
    const lines = [
      `# ${this.name}`,
      '',
      `> Self-Hosted Writable Harness SPI Registry (${this.baseUrl})`,
      '',
      '## Endpoints',
      '- Discovery Manifest: `/.well-known/harness-spi.json`',
      '- Search: `/v0.1/search`',
      '- Contracts Index: `/v0.1/contracts/index.json`',
      '- Providers Index: `/v0.1/providers/index.json`',
      '- Feed: `/v0.1/feed.json`',
      '- Integrity: `/v0.1/integrity.json`',
      '',
      `## Contracts (${items.length})`,
      ...items.map(
        (c) => `- \`${c.id}\` (v${c.version ?? '0.0.0'}, ${c.status}, ${c.cardinality}): ${c.summary} — \`${c.url}\``,
      ),
      '',
    ];
    this.writeDataFile('/llms.txt', lines.join('\n'), false);
  }

  private recomputeIntegrityAndManifest(): void {
    const files: Record<string, string> = {};
    const walk = (dir: string): void => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full);
        } else if (ent.isFile()) {
          const rel = `/${path.relative(this.dataDir, full).replace(/\\/g, '/')}`;
          if (
            rel === '/publishers.json' ||
            rel === '/.well-known/harness-spi.json' ||
            rel === '/v0.1/integrity.json' ||
            rel === '/v0.1/integrity.sig.json' ||
            rel.endsWith('.tmp')
          ) {
            continue;
          }
          files[rel] = sha256Hex(fs.readFileSync(full, 'utf8'));
        }
      }
    };
    walk(this.dataDir);

    const sortedFiles: Record<string, string> = {};
    for (const key of Object.keys(files).sort()) {
      sortedFiles[key] = files[key]!;
    }

    const intMeta = this.writeDataFile('/v0.1/integrity.json', {
      spiVersion: SPI_VERSION,
      catalogVersion: this.catalogVersion,
      algorithm: 'sha256',
      files: sortedFiles,
    });

    const contractsCount = this.readJson<ContractsIndexFile>('/v0.1/contracts/index.json')?.items.length ?? 0;
    const tckCount = this.readJson<TckIndexFile>('/v0.1/tck/index.json')?.items.length ?? 0;
    const providerCount = this.listProviders().count;
    const existingWk = this.readJson<Record<string, unknown>>('/.well-known/harness-spi.json');

    this.writeDataFile('/.well-known/harness-spi.json', {
      ...(existingWk ?? {}),
      spiVersion: SPI_VERSION,
      registryId: (existingWk?.registryId as string | undefined) || this.registryId,
      name: (existingWk?.name as string | undefined) || this.name,
      baseUrl: (existingWk?.baseUrl as string | undefined) || this.baseUrl,
      catalogVersion: (existingWk?.catalogVersion as string | undefined) || this.catalogVersion,
      updatedAt: new Date().toISOString(),
      integrity: {
        algorithm: 'sha256',
        manifestUrl: '/v0.1/integrity.json',
        manifestSha256: intMeta.sha256,
      },
      counts: {
        contract: contractsCount,
        tck: tckCount,
        provider: providerCount,
      },
      endpoints: {
        ...((existingWk?.endpoints as Record<string, unknown> | undefined) ?? {}),
        llms: '/llms.txt',
        search: '/v0.1/search',
        searchIndex: '/v0.1/search-index.json',
        bundle: '/v0.1/bundle',
        contracts: '/v0.1/contracts/index.json',
        tck: '/v0.1/tck/index.json',
        providers: '/v0.1/providers/index.json',
        feed: '/v0.1/feed.json',
        publish: '/api/v0.1/publish',
      },
      capabilities: {
        ...((existingWk?.capabilities as Record<string, unknown> | undefined) ?? {}),
        cors: true,
        etag: true,
        contentNegotiation: ['application/json', 'text/markdown'],
        fieldProjection: true,
        serverSearch: ['lexical-bm25', 'faceted'],
        offlineSearchIndex: true,
        bundleHydration: true,
        communityPublishing: true,
        semverRanges: true,
        versionedTck: true,
        preReleaseChannels: true,
      },
    });
  }
}
