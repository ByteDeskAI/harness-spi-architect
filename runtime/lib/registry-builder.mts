// Static Self-Hosted Registry Scaffold, Multi-Version Builder, Integrity/Signature Validator, and CF Worker Exporter.
import fs from 'node:fs';
import path from 'node:path';
import { lintContract } from './contracts-lifecycle.mts';
import {
  SPI_VERSION,
  classifyContractNamespace,
  contractSlug,
  isValidContractId,
  readJsonSafe,
  sha256Hex,
} from './paths.mts';
import { tokenizeQuery, type SearchIndex, type SearchIndexDocument } from './search-engine.mts';
import { compareSemver, parseSemver } from './semver.mts';
import {
  exportPublicJwks,
  signPayload,
  verifyPayloadSignature,
  type ManifestSignature,
  type PublicJwks,
} from './signing.mts';
import type { ContractSpecification, TckSuite } from './types.mts';

import { contributionPolicy, type ContributionPolicy } from './contributions.mts';
const DEFAULT_CATALOG_VERSION = '0.1.0';


export interface RegistryManifestConfig {
  readonly contributions?: ContributionPolicy;
  readonly spiVersion?: string;
  readonly catalogVersion?: string;
  readonly domain: string;
  readonly registryId: string;
  readonly name: string;
  readonly baseUrl: string;
}

export interface InitRegistryOptions {
  readonly dir?: string;
  readonly domain: string;
  readonly registryId?: string;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly includeProviders?: boolean;
}

export interface InitRegistryResult {
  readonly ok: true;
  readonly dir: string;
  readonly domain: string;
  readonly registryId: string;
  readonly registryJsonPath: string;
  readonly sampleContractId: string;
  readonly sampleVersion: string;
  readonly files: readonly string[];
}

export interface RegistrySigningKeyConfig {
  readonly kid: string;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
}

export interface BuildStaticRegistryOptions {
  readonly dir: string;
  readonly outDir?: string;
  readonly signingKey?: RegistrySigningKeyConfig | null;
  readonly domain?: string;
  readonly registryId?: string;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly catalogVersion?: string;
  readonly trust?: string;
}

export interface BuildStaticRegistryResult {
  readonly ok: boolean;
  readonly outDir: string;
  readonly contracts: number;
  readonly versions: number;
  readonly tckSuites: number;
  readonly providers: number;
  readonly indexedFiles: number;
  readonly signed: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export interface ValidateStaticRegistryResult {
  readonly ok: boolean;
  readonly dir: string;
  readonly contractsChecked: number;
  readonly versionsChecked: number;
  readonly filesVerified: number;
  readonly signatureVerified: boolean | null;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export interface ExportWorkerTemplateOptions {
  readonly outDir: string;
  readonly domain?: string;
  readonly registryId?: string;
  readonly name?: string;
  readonly baseUrl?: string;
}

export interface ExportWorkerTemplateResult {
  readonly ok: true;
  readonly outDir: string;
  readonly files: readonly string[];
}

export interface RegistryVersionEntry {
  readonly version: string;
  readonly status: string;
  readonly trust: string;
  readonly contractUrl: string;
  readonly contractSha256: string;
  readonly tckUrl: string | null;
  readonly tckSha256: string | null;
  readonly publishedAt?: string;
}

export interface RegistryVersionsManifest {
  readonly spiVersion: string;
  readonly contract: string;
  readonly latest: string | null;
  readonly latestStable: string | null;
  readonly versions: readonly RegistryVersionEntry[];
}

export interface RegistryProviderEntry {
  readonly id: string;
  readonly providerId: string;
  readonly contractId: string;
  readonly contractVersion: string;
  readonly pluginName: string;
  readonly pluginVersion: string;
  readonly repositoryUrl: string | null;
  readonly marketplace: string | null;
  readonly tckPassed: boolean;
  readonly tckChecksPassed: number;
  readonly tckChecksTotal: number;
  readonly tckSha256: string | null;
  readonly publisherHandle: string;
  readonly trust: string;
  readonly summary: string;
  readonly updatedAt: string;
}

interface DiscoveredContractRevision {
  readonly dir: string;
  readonly contractPath: string;
  readonly contract: ContractSpecification;
  readonly tck: TckSuite | null;
}

interface WrittenArtifactMeta {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly estimatedTokens: number;
}

function estimateTokens(value: unknown): number {
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  return Math.max(1, Math.ceil(str.length / 4));
}

function normalizeDomain(raw: string): string {
  const cleaned = String(raw || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!cleaned || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(cleaned)) {
    throw new Error(`Invalid reverse-DNS domain "${raw}" (expected e.g. "acme.com")`);
  }
  return cleaned;
}

function collectContractDirs(rootDir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(rootDir)) return out;
  const walk = (current: string): void => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const hasContract = entries.some((e) => e.isFile() && e.name === 'contract.json');
    if (hasContract) out.push(current);
    for (const ent of entries) {
      if (ent.isDirectory()) {
        walk(path.join(current, ent.name));
      }
    }
  };
  walk(rootDir);
  return out;
}

function selectFloatingVersion(versions: readonly { readonly version: string; readonly status: string }[]): {
  readonly latest: string | null;
  readonly latestStable: string | null;
} {
  const active = versions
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

function loadProviderAttestations(providersDir: string, defaultTrust: string): RegistryProviderEntry[] {
  if (!fs.existsSync(providersDir) || !fs.statSync(providersDir).isDirectory()) {
    return [];
  }
  const items: RegistryProviderEntry[] = [];
  const files = fs
    .readdirSync(providersDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .sort((a, b) => a.name.localeCompare(b.name));

  const normalizeItem = (raw: Record<string, unknown>): RegistryProviderEntry | null => {
    const providerId = String(raw.providerId ?? raw.id ?? '').trim();
    const contractId = String(raw.contractId ?? raw.contract ?? '').trim();
    if (!providerId || !contractId) return null;
    const contractVersion = String(raw.contractVersion ?? '1.0.0');
    const id = String(raw.id ?? `${contractId}:${providerId}@${contractVersion}`);
    return {
      id,
      providerId,
      contractId,
      contractVersion,
      pluginName: typeof raw.pluginName === 'string' ? raw.pluginName : providerId,
      pluginVersion: typeof raw.pluginVersion === 'string' ? raw.pluginVersion : '1.0.0',
      repositoryUrl: typeof raw.repositoryUrl === 'string' ? raw.repositoryUrl : null,
      marketplace: typeof raw.marketplace === 'string' ? raw.marketplace : null,
      tckPassed: typeof raw.tckPassed === 'boolean' ? raw.tckPassed : false,
      tckChecksPassed: typeof raw.tckChecksPassed === 'number' ? raw.tckChecksPassed : 0,
      tckChecksTotal: typeof raw.tckChecksTotal === 'number' ? raw.tckChecksTotal : 0,
      tckSha256: raw.tckSha256 ? String(raw.tckSha256) : null,
      publisherHandle: typeof raw.publisherHandle === 'string' ? raw.publisherHandle : 'registry',
      trust: String(raw.trust ?? defaultTrust),
      summary: String(raw.summary ?? `${providerId} provider for ${contractId}`),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    };
  };

  for (const file of files) {
    const parsed = readJsonSafe<unknown>(path.join(providersDir, file.name), null);
    if (!parsed || typeof parsed !== 'object') continue;
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (entry && typeof entry === 'object') {
          const norm = normalizeItem(entry as Record<string, unknown>);
          if (norm) items.push(norm);
        }
      }
    } else {
      const rec = parsed as Record<string, unknown>;
      if (Array.isArray(rec.items)) {
        for (const entry of rec.items) {
          if (entry && typeof entry === 'object') {
            const norm = normalizeItem(entry as Record<string, unknown>);
            if (norm) items.push(norm);
          }
        }
      } else {
        const norm = normalizeItem(rec);
        if (norm) items.push(norm);
      }
    }
  }
  return items;
}

/**
 * Scaffolds a self-hosted Harness SPI registry source directory with `registry.json`,
 * a sample `<domain>/example@1/1.0.0/{contract,tck}.json`, optional `providers/`, and `README.md`.
 */
export function initRegistryScaffold(opts: InitRegistryOptions): InitRegistryResult {
  const domain = normalizeDomain(opts.domain);
  const dir = path.resolve(opts.dir ?? process.cwd());
  const registryId = (opts.registryId?.trim() || `${domain.replace(/[^a-z0-9-]+/g, '-')}-registry`).toLowerCase();
  const name = opts.name?.trim() || `${domain} Harness SPI Registry`;
  const baseUrl = (opts.baseUrl?.trim() || `https://${domain}`).replace(/\/+$/, '');
  const includeProviders = opts.includeProviders !== false;

  fs.mkdirSync(dir, { recursive: true });

  const registryConfig: RegistryManifestConfig = {
    spiVersion: SPI_VERSION,
    catalogVersion: DEFAULT_CATALOG_VERSION,
    domain,
    registryId,
    name,
    baseUrl,
  };
  const registryJsonPath = path.join(dir, 'registry.json');
  fs.writeFileSync(registryJsonPath, `${JSON.stringify(registryConfig, null, 2)}\n`, 'utf8');

  const sampleContractId = `${domain}/example@1`;
  const sampleVersion = '1.0.0';
  const sampleDir = path.join(dir, 'contracts', domain, 'example@1', sampleVersion);
  fs.mkdirSync(sampleDir, { recursive: true });

  const sampleContract: ContractSpecification = {
    id: sampleContractId,
    name: 'Example Capability',
    version: sampleVersion,
    spiVersion: SPI_VERSION,
    status: 'stable',
    namespace: 'domain',
    owner: domain,
    cardinality: 'singleton',
    failMode: 'fail-open',
    allowWorkspaceStatic: false,
    summary: `Sample domain capability contract hosted at ${domain}.`,
    tags: ['example', domain, 'singleton'],
    synonyms: [],
    supportedTransports: ['static', 'state', 'exec', 'ipc', 'hybrid', 'injected'],
    features: {
      required: ['query'],
      optional: [],
    },
    operations: {
      query: {
        required: true,
        summary: `Primary query operation for ${sampleContractId}.`,
        inputSchema: { type: 'object', properties: { subject: { type: 'string' } } },
        outputSchema: {
          type: 'object',
          required: ['ok'],
          properties: { ok: { type: 'boolean' }, value: { type: 'string' } },
        },
      },
    },
    events: [],
    aiHints: {
      constructorRecipe: 'Implement query and return UNSUPPORTED_OP for unknown operations.',
      invariants: ['Ignore unknown fields in wire envelopes for forward compatibility.'],
    },
  };

  const sampleTck: TckSuite = {
    spiVersion: SPI_VERSION,
    contract: sampleContractId,
    version: sampleVersion,
    summary: `Conformance suite for ${sampleContractId} (v${sampleVersion}).`,
    requiredFeatures: ['query'],
    checks: [
      {
        id: 'query-basic',
        title: 'query() returns a valid response shape',
        op: 'query',
        params: {},
        expectOk: true,
        assertions: [{ path: 'ok', type: 'boolean' }],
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

  const sampleContractPath = path.join(sampleDir, 'contract.json');
  const sampleTckPath = path.join(sampleDir, 'tck.json');
  fs.writeFileSync(sampleContractPath, `${JSON.stringify(sampleContract, null, 2)}\n`, 'utf8');
  fs.writeFileSync(sampleTckPath, `${JSON.stringify(sampleTck, null, 2)}\n`, 'utf8');

  const files: string[] = [registryJsonPath, sampleContractPath, sampleTckPath];

  if (includeProviders) {
    const providersDir = path.join(dir, 'providers');
    fs.mkdirSync(providersDir, { recursive: true });
  }

  const readmePath = path.join(dir, 'README.md');
  const readmeContent = [
    `# ${name}`,
    '',
    `Self-hosted Harness SPI registry for \`${domain}\` (\`${baseUrl}\`).`,
    '',
    '## Layout',
    '',
    '- `registry.json` — Registry identity (`domain`, `registryId`, `name`, `baseUrl`).',
    `- \`contracts/${domain}/example@1/1.0.0/{contract,tck}.json\` — Versioned contract & TCK sources.`,
    '- `providers/*.json` — Optional provider attestation JSON descriptors.',
    '',
    '## Build & Validate',
    '',
    '```bash',
    'harness-spi registry build --dir . --out ./dist',
    'harness-spi registry validate ./dist',
    '```',
    '',
  ].join('\n');
  fs.writeFileSync(readmePath, readmeContent, 'utf8');
  files.push(readmePath);

  return {
    ok: true,
    dir,
    domain,
    registryId,
    registryJsonPath,
    sampleContractId,
    sampleVersion,
    files,
  };
}

/**
 * Compiles a registry source directory (`registry.json`, `contracts/**`, `providers/*.json`)
 * into a static HTTP-discoverable Harness SPI registry with multi-version SemVer support,
 * floating aliases, BM25 faceted search index, SHA-256 integrity manifest, and optional Ed25519 signature.
 */
export function buildStaticRegistry(opts: BuildStaticRegistryOptions): BuildStaticRegistryResult {
  const sourceDir = path.resolve(opts.dir);
  const outDir = path.resolve(opts.outDir ?? path.join(sourceDir, 'dist'));
  const regCfg = readJsonSafe<Partial<RegistryManifestConfig> | null>(path.join(sourceDir, 'registry.json'), null);

  const contributions = regCfg?.contributions === undefined ? undefined : contributionPolicy(regCfg.contributions);
  const domain = opts.domain ?? regCfg?.domain ?? null;
  const registryId = opts.registryId ?? regCfg?.registryId ?? (domain ? `${domain}-registry` : 'custom-harness-spi');
  const name = opts.name ?? regCfg?.name ?? (domain ? `${domain} Harness SPI Registry` : 'Self-Hosted Harness SPI Registry');
  const baseUrl = (opts.baseUrl ?? regCfg?.baseUrl ?? (domain ? `https://${domain}` : 'http://127.0.0.1:4173')).replace(/\/+$/, '');
  const catalogVersion = opts.catalogVersion ?? regCfg?.catalogVersion ?? DEFAULT_CATALOG_VERSION;

  const contractsRoot = path.join(sourceDir, 'contracts');
  const discoveredDirs = collectContractDirs(contractsRoot);
  const errors: string[] = [];
  const warnings: string[] = [];
  const revisionsByContract = new Map<string, DiscoveredContractRevision[]>();
  const seenKeys = new Set<string>();

  for (const cDir of discoveredDirs) {
    const contractPath = path.join(cDir, 'contract.json');
    const contract = readJsonSafe<ContractSpecification | null>(contractPath, null);
    if (!contract) {
      errors.push(`Unreadable contract JSON at ${contractPath}`);
      continue;
    }
    const tckPath = path.join(cDir, 'tck.json');
    const tck = fs.existsSync(tckPath) ? readJsonSafe<TckSuite | null>(tckPath, null) : null;
    if (fs.existsSync(tckPath) && !tck) {
      errors.push(`Unreadable TCK JSON at ${tckPath}`);
      continue;
    }

    const lint = lintContract({ contract, tck });
    warnings.push(...lint.warnings.map((w) => `${contract.id || contractPath}: ${w}`));
    if (!lint.ok) {
      errors.push(...lint.errors.map((e) => `${contract.id || contractPath}: ${e}`));
      continue;
    }

    const key = `${contract.id}@${contract.version}`;
    if (seenKeys.has(key)) {
      errors.push(`Duplicate contract version ${contract.id} v${contract.version} at ${contractPath}`);
      continue;
    }
    seenKeys.add(key);

    const list = revisionsByContract.get(contract.id) ?? [];
    list.push({ dir: cDir, contractPath, contract, tck });
    revisionsByContract.set(contract.id, list);
  }

  if (errors.length > 0) {
    return {
      ok: false,
      outDir,
      contracts: 0,
      versions: 0,
      tckSuites: 0,
      providers: 0,
      indexedFiles: 0,
      signed: false,
      errors,
      warnings,
    };
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const integrity: Record<string, string> = {};
  const searchDocs: Array<{
    chunkId: string;
    kind: string;
    id: string;
    title: string;
    url: string;
    summary: string;
    estimatedTokens: number;
    facets: Record<string, unknown>;
    tokens: string[];
  }> = [];

  const writeArtifact = (relUrlPath: string, content: unknown, isJson = true): WrittenArtifactMeta => {
    const cleanRel = relUrlPath.replace(/^\/+/, '');
    const abs = path.join(outDir, cleanRel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const serialized = isJson ? `${JSON.stringify(content, null, 2)}\n` : String(content);
    fs.writeFileSync(abs, serialized, 'utf8');
    const hash = sha256Hex(serialized);
    if (
      cleanRel !== 'v0.1/integrity.json' &&
      cleanRel !== 'v0.1/integrity.sig.json' &&
      cleanRel !== '.well-known/harness-spi.json'
    ) {
      integrity[`/${cleanRel}`] = hash;
    }
    return {
      path: `/${cleanRel}`,
      sha256: hash,
      bytes: Buffer.byteLength(serialized, 'utf8'),
      estimatedTokens: estimateTokens(serialized),
    };
  };

  const contractIndexItems: Array<Record<string, unknown>> = [];
  const tckIndexItems: Array<Record<string, unknown>> = [];
  let totalVersions = 0;

  const sortedContractIds = [...revisionsByContract.keys()].sort((a, b) => a.localeCompare(b));
  for (const contractId of sortedContractIds) {
    const revs = [...(revisionsByContract.get(contractId) ?? [])].sort((a, b) =>
      compareSemver(b.contract.version, a.contract.version),
    );
    const slug = contractSlug(contractId);
    const ns = classifyContractNamespace(contractId);
    const defaultTrust =
      opts.trust ??
      (ns.tier === 'core'
        ? 'official'
        : ns.tier === 'domain' && domain && ns.owner === domain
          ? 'verified'
          : 'community');
    const sourceDomain = domain ?? (ns.tier === 'domain' ? ns.owner : null);

    const versionEntries: RegistryVersionEntry[] = [];
    const enrichedByVersion = new Map<string, { readonly contract: Record<string, unknown>; readonly tck: Record<string, unknown> | null }>();

    for (const rev of revs) {
      totalVersions += 1;
      const ver = rev.contract.version;
      const status = String(rev.contract.status || 'stable');
      const enrichedContract: Record<string, unknown> = {
        ...rev.contract,
        spiVersion: SPI_VERSION,
        chunkId: `contract:${contractId}`,
        estimatedTokens: estimateTokens(rev.contract),
        tckUrl: `/v0.1/tck/${slug}.tck.json`,
        immutableUrl: `/v0.1/contracts/${slug}/${ver}/contract.json`,
        immutableTckUrl: rev.tck ? `/v0.1/contracts/${slug}/${ver}/tck.json` : null,
        versionsUrl: `/v0.1/contracts/${slug}/versions.json`,
      };
      const immContractMeta = writeArtifact(`/v0.1/contracts/${slug}/${ver}/contract.json`, enrichedContract);
      const enrichedTck: Record<string, unknown> | null = rev.tck
        ? { ...rev.tck, spiVersion: SPI_VERSION, version: ver }
        : null;
      const immTckMeta = enrichedTck ? writeArtifact(`/v0.1/contracts/${slug}/${ver}/tck.json`, enrichedTck) : null;

      enrichedByVersion.set(ver, { contract: enrichedContract, tck: enrichedTck });
      versionEntries.push({
        version: ver,
        status,
        trust: defaultTrust,
        contractUrl: immContractMeta.path,
        contractSha256: immContractMeta.sha256,
        tckUrl: immTckMeta ? immTckMeta.path : null,
        tckSha256: immTckMeta ? immTckMeta.sha256 : null,
      });
    }

    const { latest, latestStable } = selectFloatingVersion(versionEntries);
    const floatingVer = latest ?? revs[0]!.contract.version;
    const versionsManifest: RegistryVersionsManifest = {
      spiVersion: SPI_VERSION,
      contract: contractId,
      latest,
      latestStable,
      versions: versionEntries,
    };
    writeArtifact(`/v0.1/contracts/${slug}/versions.json`, versionsManifest);

    const floatingRev = revs.find((r) => r.contract.version === floatingVer) ?? revs[0]!;
    const floatingEnriched = enrichedByVersion.get(floatingRev.contract.version)!;
    const floatingContractMeta = writeArtifact(`/v0.1/contracts/${slug}.json`, floatingEnriched.contract);
    const floatingStatus = String(floatingRev.contract.status || 'stable');
    const requiredFeatures = floatingRev.contract.features?.required ?? [];
    const optionalFeatures = floatingRev.contract.features?.optional ?? [];
    const allFeatures = [...requiredFeatures, ...optionalFeatures];
    const transports = floatingRev.contract.supportedTransports ?? [];
    const tags = floatingRev.contract.tags ?? [];
    const synonyms = floatingRev.contract.synonyms ?? [];

    contractIndexItems.push({
      id: contractId,
      version: floatingRev.contract.version,
      name: floatingRev.contract.name,
      trust: defaultTrust,
      status: floatingStatus,
      namespace: ns.tier,
      owner: ns.owner,
      sourceDomain,
      cardinality: floatingRev.contract.cardinality,
      failMode: floatingRev.contract.failMode,
      summary: floatingRev.contract.summary,
      features: floatingRev.contract.features,
      supportedTransports: transports,
      tags,
      url: floatingContractMeta.path,
      immutableUrl: `/v0.1/contracts/${slug}/${floatingRev.contract.version}/contract.json`,
      versionsUrl: `/v0.1/contracts/${slug}/versions.json`,
      tckUrl: `/v0.1/tck/${slug}.tck.json`,
      estimatedTokens: floatingContractMeta.estimatedTokens,
      sha256: floatingContractMeta.sha256,
    });

    const contractText = [
      contractId,
      floatingRev.contract.name,
      floatingRev.contract.cardinality,
      floatingRev.contract.failMode,
      floatingRev.contract.summary,
      ns.tier,
      sourceDomain ?? '',
      defaultTrust,
      floatingStatus,
      ...tags,
      ...synonyms,
      ...Object.keys(floatingRev.contract.operations || {}),
      ...allFeatures,
      ...transports,
      ...(floatingRev.contract.events ?? []).map((e) => `${e.type} ${e.summary ?? ''}`),
    ].join(' ');

    searchDocs.push({
      chunkId: `contract:${contractId}`,
      kind: 'contract',
      id: contractId,
      title: `${floatingRev.contract.name} (${contractId})`,
      url: floatingContractMeta.path,
      summary: floatingRev.contract.summary,
      estimatedTokens: floatingContractMeta.estimatedTokens,
      facets: {
        kind: 'contract',
        cardinality: floatingRev.contract.cardinality,
        failMode: floatingRev.contract.failMode,
        trust: defaultTrust,
        status: floatingStatus,
        namespace: ns.tier,
        sourceDomain,
        transports,
        features: allFeatures,
        tags,
      },
      tokens: tokenizeQuery(contractText),
    });

    const tckSource = floatingEnriched.tck
      ? { ver: floatingRev.contract.version, tck: floatingEnriched.tck, suite: floatingRev.tck! }
      : (() => {
          const fallbackRev = revs.find((r) => r.tck !== null);
          if (!fallbackRev || !fallbackRev.tck) return null;
          return {
            ver: fallbackRev.contract.version,
            tck: enrichedByVersion.get(fallbackRev.contract.version)!.tck!,
            suite: fallbackRev.tck,
          };
        })();

    if (tckSource) {
      const tckMeta = writeArtifact(`/v0.1/tck/${slug}.tck.json`, tckSource.tck);
      tckIndexItems.push({
        contract: contractId,
        version: tckSource.ver,
        trust: defaultTrust,
        status: floatingStatus,
        namespace: ns.tier,
        sourceDomain,
        checks: tckSource.suite.checks.length,
        url: tckMeta.path,
        sha256: tckMeta.sha256,
        estimatedTokens: tckMeta.estimatedTokens,
      });
      searchDocs.push({
        chunkId: `tck:${contractId}`,
        kind: 'tck',
        id: contractId,
        title: `TCK Conformance Suite for ${contractId}`,
        url: tckMeta.path,
        summary: tckSource.suite.summary,
        estimatedTokens: tckMeta.estimatedTokens,
        facets: {
          kind: 'tck',
          contract: contractId,
          trust: defaultTrust,
          status: floatingStatus,
          namespace: ns.tier,
          sourceDomain,
          tags: ['tck', 'conformance', 'verify', contractId],
        },
        tokens: tokenizeQuery(`tck conformance verify test ${contractId} ${tckSource.suite.summary}`),
      });
    }
  }

  writeArtifact('/v0.1/contracts/index.json', {
    spiVersion: SPI_VERSION,
    count: contractIndexItems.length,
    items: contractIndexItems,
  });
  writeArtifact('/v0.1/tck/index.json', {
    spiVersion: SPI_VERSION,
    count: tckIndexItems.length,
    items: tckIndexItems,
  });

  const providerTrustDefault = opts.trust ?? (domain ? 'verified' : 'community');
  const providerItems = loadProviderAttestations(path.join(sourceDir, 'providers'), providerTrustDefault);
  writeArtifact('/v0.1/providers/index.json', {
    spiVersion: SPI_VERSION,
    count: providerItems.length,
    items: providerItems,
  });

  const avgDocLen =
    searchDocs.length > 0 ? searchDocs.reduce((sum, d) => sum + d.tokens.length, 0) / searchDocs.length : 1;
  const docFreq: Record<string, number> = {};
  for (const doc of searchDocs) {
    for (const tok of new Set(doc.tokens)) {
      docFreq[tok] = (docFreq[tok] || 0) + 1;
    }
  }
  const searchIndexPayload: SearchIndex & {
    readonly spiVersion: string;
    readonly catalogVersion: string;
    readonly algorithm: string;
    readonly documents: readonly SearchIndexDocument[];
  } = {
    spiVersion: SPI_VERSION,
    catalogVersion,
    algorithm: 'bm25-faceted-v1',
    docCount: searchDocs.length,
    avgDocLen,
    docFreq,
    documents: searchDocs,
  };
  writeArtifact('/v0.1/search-index.json', searchIndexPayload);

  const llmsLines = [
    `# ${name}`,
    '',
    `> Self-Hosted Harness SPI Registry (${baseUrl})`,
    '',
    '## Discovery & Integrity',
    '- Discovery Manifest: `/.well-known/harness-spi.json`',
    '- Search Index: `/v0.1/search-index.json`',
    '- Contracts Index: `/v0.1/contracts/index.json`',
    '- Providers Index: `/v0.1/providers/index.json`',
    '- SHA-256 Integrity Manifest: `/v0.1/integrity.json`',
    '',
    `## Contracts (${contractIndexItems.length})`,
    ...contractIndexItems.map(
      (c) => `- \`${String(c.id)}\` (v${String(c.version)}, ${String(c.cardinality)}, ${String(c.failMode)}): ${String(c.summary)} — \`${String(c.url)}\``,
    ),
    '',
  ];
  writeArtifact('/llms.txt', llmsLines.join('\n'), false);

  const sortedIntegrity: Record<string, string> = {};
  for (const key of Object.keys(integrity).sort()) {
    sortedIntegrity[key] = integrity[key]!;
  }
  const integrityObj = {
    spiVersion: SPI_VERSION,
    catalogVersion,
    algorithm: 'sha256',
    files: sortedIntegrity,
  };
  const integritySerialized = `${JSON.stringify(integrityObj, null, 2)}\n`;
  const integrityAbs = path.join(outDir, 'v0.1', 'integrity.json');
  fs.mkdirSync(path.dirname(integrityAbs), { recursive: true });
  fs.writeFileSync(integrityAbs, integritySerialized, 'utf8');
  const integritySha = sha256Hex(integritySerialized);

  let jwks: PublicJwks | undefined;
  let signed = false;
  if (opts.signingKey) {
    const signature = signPayload(integritySerialized, opts.signingKey.privateKeyPem, opts.signingKey.kid);
    writeArtifact('/v0.1/integrity.sig.json', signature);
    jwks = exportPublicJwks([
      { kid: opts.signingKey.kid, publicKeyPem: opts.signingKey.publicKeyPem },
    ]);
    signed = true;
  }

  const wellKnown = {
    ...(contributions ? { contributions } : {}),
    spiVersion: SPI_VERSION,
    registryId,
    name,
    ...(domain ? { domain } : {}),
    baseUrl,
    catalogVersion,
    updatedAt: new Date().toISOString(),
    integrity: {
      algorithm: 'sha256',
      manifestUrl: '/v0.1/integrity.json',
      manifestSha256: integritySha,
      ...(signed ? { signatureUrl: '/v0.1/integrity.sig.json' } : {}),
    },
    ...(jwks ? { jwks } : {}),
    counts: {
      contract: contractIndexItems.length,
      tck: tckIndexItems.length,
      provider: providerItems.length,
    },
    endpoints: {
      llms: '/llms.txt',
      searchIndex: '/v0.1/search-index.json',
      contracts: '/v0.1/contracts/index.json',
      tck: '/v0.1/tck/index.json',
      providers: '/v0.1/providers/index.json',
    },
    capabilities: {
      ...(contributions ? { contributions: true } : {}),
      cors: true,
      etag: true,
      offlineSearchIndex: true,
      semverRanges: true,
      versionedTck: true,
      preReleaseChannels: true,
      signedIntegrity: signed,
    },
  };
  writeArtifact('/.well-known/harness-spi.json', wellKnown);

  return {
    ok: true,
    outDir,
    contracts: contractIndexItems.length,
    versions: totalVersions,
    tckSuites: tckIndexItems.length,
    providers: providerItems.length,
    indexedFiles: Object.keys(sortedIntegrity).length,
    signed,
    errors: [],
    warnings,
  };
}

/**
 * Validates a compiled static registry directory: discovery manifest, contracts & TCKs,
 * `versions.json`, SHA-256 hashes in `/v0.1/integrity.json`, and Ed25519 signature if present.
 */
export function validateStaticRegistry(dir: string): ValidateStaticRegistryResult {
  const absRoot = path.resolve(dir);
  const errors: string[] = [];
  const warnings: string[] = [];
  let contractsChecked = 0;
  let versionsChecked = 0;
  let filesVerified = 0;
  let signatureVerified: boolean | null = null;

  const readAbs = (relUrlPath: string): string | null => {
    const clean = relUrlPath.replace(/^\/+/, '');
    const target = path.resolve(absRoot, clean);
    if (!target.startsWith(absRoot + path.sep) && target !== absRoot) return null;
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return null;
    return fs.readFileSync(target, 'utf8');
  };

  const wkRaw = readAbs('/.well-known/harness-spi.json');
  interface WellKnownManifestShape {
    readonly spiVersion?: string;
    readonly registryId?: string;
    readonly integrity?: {
      readonly algorithm?: string;
      readonly manifestUrl?: string;
      readonly manifestSha256?: string;
      readonly signatureUrl?: string;
    };
    readonly jwks?: PublicJwks;
    readonly endpoints?: {
      readonly contracts?: string;
      readonly tck?: string;
      readonly providers?: string;
      readonly searchIndex?: string;
      readonly llms?: string;
    };
  }
  let wk: WellKnownManifestShape | null = null;
  if (!wkRaw) {
    errors.push('Missing /.well-known/harness-spi.json');
  } else {
    try {
      wk = JSON.parse(wkRaw) as WellKnownManifestShape;
      if (!wk?.spiVersion) errors.push('/.well-known/harness-spi.json missing spiVersion');
      if (!wk?.registryId) errors.push('/.well-known/harness-spi.json missing registryId');
    } catch (err) {
      errors.push(`Invalid /.well-known/harness-spi.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const integrityPath = wk?.integrity?.manifestUrl || '/v0.1/integrity.json';
  const integrityRaw = readAbs(integrityPath);
  let integrityFiles: Record<string, string> = {};
  if (!integrityRaw) {
    errors.push(`Missing ${integrityPath}`);
  } else {
    if (wk?.integrity?.manifestSha256 && sha256Hex(integrityRaw) !== wk.integrity.manifestSha256) {
      errors.push(`SHA-256 mismatch on ${integrityPath} vs /.well-known/harness-spi.json manifestSha256`);
    }
    try {
      const parsedInt = JSON.parse(integrityRaw) as { files?: Record<string, string> };
      if (!parsedInt.files || typeof parsedInt.files !== 'object') {
        errors.push(`${integrityPath} missing files map`);
      } else {
        integrityFiles = parsedInt.files;
        for (const [relPath, expectedSha] of Object.entries(integrityFiles)) {
          const content = readAbs(relPath);
          if (content === null) {
            errors.push(`Integrity entry missing on disk: ${relPath}`);
          } else if (sha256Hex(content) !== expectedSha) {
            errors.push(`SHA-256 mismatch for ${relPath}`);
          } else {
            filesVerified += 1;
          }
        }
      }
    } catch (err) {
      errors.push(`Invalid ${integrityPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const sigPath = wk?.integrity?.signatureUrl || '/v0.1/integrity.sig.json';
  const sigRaw = readAbs(sigPath);
  if (sigRaw !== null) {
    if (!wk?.jwks) {
      signatureVerified = false;
      errors.push(`${sigPath} is present, but /.well-known/harness-spi.json has no jwks`);
    } else if (!integrityRaw) {
      signatureVerified = false;
      errors.push(`Cannot verify ${sigPath} without ${integrityPath}`);
    } else {
      try {
        const sigObj = JSON.parse(sigRaw) as ManifestSignature;
        const ver = verifyPayloadSignature(integrityRaw, sigObj, wk.jwks);
        if (!ver.ok) {
          signatureVerified = false;
          errors.push(`Signature verification failed: ${ver.error ?? 'unknown error'}`);
        } else {
          signatureVerified = true;
        }
      } catch (err) {
        signatureVerified = false;
        errors.push(`Invalid ${sigPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else if (wk?.jwks) {
    warnings.push('/.well-known/harness-spi.json defines jwks but no /v0.1/integrity.sig.json was found');
  }

  const contractsIdxPath = wk?.endpoints?.contracts || '/v0.1/contracts/index.json';
  const contractsIdxRaw = readAbs(contractsIdxPath);
  if (!contractsIdxRaw) {
    errors.push(`Missing ${contractsIdxPath}`);
  } else {
    try {
      const idx = JSON.parse(contractsIdxRaw) as { items?: Array<{ id?: string; url?: string; versionsUrl?: string }> };
      if (!Array.isArray(idx.items)) {
        errors.push(`${contractsIdxPath} missing items[]`);
      } else {
        for (const item of idx.items) {
          contractsChecked += 1;
          const cid = String(item.id || '');
          if (!isValidContractId(cid)) {
            errors.push(`Invalid contract id in index: "${cid}"`);
            continue;
          }
          const slug = contractSlug(cid);
          const floatingPath = item.url || `/v0.1/contracts/${slug}.json`;
          const floatingRaw = readAbs(floatingPath);
          if (!floatingRaw) {
            errors.push(`Missing floating contract artifact: ${floatingPath}`);
          } else {
            if (!integrityFiles[floatingPath]) {
              errors.push(`Floating contract path missing from integrity.json: ${floatingPath}`);
            }
            const floatingSpec = JSON.parse(floatingRaw) as ContractSpecification;
            const floatingLint = lintContract({ contract: floatingSpec, tck: null });
            if (!floatingLint.ok) {
              errors.push(...floatingLint.errors.map((e) => `${floatingPath}: ${e}`));
            }
          }

          const versionsPath = item.versionsUrl || `/v0.1/contracts/${slug}/versions.json`;
          const versionsRaw = readAbs(versionsPath);
          if (!versionsRaw) {
            errors.push(`Missing versions manifest: ${versionsPath}`);
          } else {
            const vm = JSON.parse(versionsRaw) as RegistryVersionsManifest;
            if (!Array.isArray(vm.versions) || vm.versions.length === 0) {
              errors.push(`${versionsPath} must list at least one version`);
            } else {
              for (const verEntry of vm.versions) {
                versionsChecked += 1;
                const cRaw = readAbs(verEntry.contractUrl);
                if (!cRaw) {
                  errors.push(`Missing immutable contract revision: ${verEntry.contractUrl}`);
                  continue;
                }
                if (!integrityFiles[verEntry.contractUrl]) {
                  errors.push(`Immutable contract path missing from integrity.json: ${verEntry.contractUrl}`);
                }
                const cSpec = JSON.parse(cRaw) as ContractSpecification;
                let tSpec: TckSuite | null = null;
                if (verEntry.tckUrl) {
                  const tRaw = readAbs(verEntry.tckUrl);
                  if (!tRaw) {
                    errors.push(`Missing immutable TCK revision: ${verEntry.tckUrl}`);
                  } else {
                    if (!integrityFiles[verEntry.tckUrl]) {
                      errors.push(`Immutable TCK path missing from integrity.json: ${verEntry.tckUrl}`);
                    }
                    tSpec = JSON.parse(tRaw) as TckSuite;
                  }
                }
                const lint = lintContract({ contract: cSpec, tck: tSpec });
                if (!lint.ok) {
                  errors.push(...lint.errors.map((e) => `${verEntry.contractUrl}: ${e}`));
                }
              }
            }
          }
        }
      }
    } catch (err) {
      errors.push(`Invalid ${contractsIdxPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const tckIdxPath = wk?.endpoints?.tck || '/v0.1/tck/index.json';
  const tckIdxRaw = readAbs(tckIdxPath);
  if (!tckIdxRaw) {
    errors.push(`Missing ${tckIdxPath}`);
  } else {
    try {
      const tIdx = JSON.parse(tckIdxRaw) as { items?: Array<{ url?: string }> };
      for (const tItem of tIdx.items || []) {
        if (tItem.url && !readAbs(tItem.url)) {
          errors.push(`Missing TCK file listed in ${tckIdxPath}: ${tItem.url}`);
        }
      }
    } catch (err) {
      errors.push(`Invalid ${tckIdxPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const providersIdxPath = wk?.endpoints?.providers || '/v0.1/providers/index.json';
  const providersIdxRaw = readAbs(providersIdxPath);
  if (!providersIdxRaw) {
    errors.push(`Missing ${providersIdxPath}`);
  } else {
    try {
      const pIdx = JSON.parse(providersIdxRaw) as { items?: unknown[] };
      if (!Array.isArray(pIdx.items)) errors.push(`${providersIdxPath} missing items[]`);
    } catch (err) {
      errors.push(`Invalid ${providersIdxPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const searchIdxPath = wk?.endpoints?.searchIndex || '/v0.1/search-index.json';
  const searchIdxRaw = readAbs(searchIdxPath);
  if (!searchIdxRaw) {
    errors.push(`Missing ${searchIdxPath}`);
  } else {
    try {
      const sIdx = JSON.parse(searchIdxRaw) as { documents?: unknown[] };
      if (!Array.isArray(sIdx.documents)) errors.push(`${searchIdxPath} missing documents[]`);
    } catch (err) {
      errors.push(`Invalid ${searchIdxPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const llmsPath = wk?.endpoints?.llms || '/llms.txt';
  const llmsRaw = readAbs(llmsPath);
  if (!llmsRaw || !llmsRaw.trim()) {
    errors.push(`Missing or empty ${llmsPath}`);
  }

  return {
    ok: errors.length === 0,
    dir: absRoot,
    contractsChecked,
    versionsChecked,
    filesVerified,
    signatureVerified,
    errors,
    warnings,
  };
}

/**
 * Scaffolds a standalone Cloudflare Worker + D1 + R2 self-hosted registry template.
 */
export function exportWorkerTemplate(opts: ExportWorkerTemplateOptions): ExportWorkerTemplateResult {
  const outDir = path.resolve(opts.outDir);
  const domain = opts.domain ? normalizeDomain(opts.domain) : 'registry.example.com';
  const registryId = opts.registryId?.trim() || `${domain.replace(/[^a-z0-9-]+/g, '-')}-registry`;
  const name = opts.name?.trim() || `${domain} Harness SPI Registry`;
  const baseUrl = (opts.baseUrl?.trim() || `https://${domain}`).replace(/\/+$/, '');

  fs.mkdirSync(path.join(outDir, 'migrations'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'worker'), { recursive: true });

  const wranglerPath = path.join(outDir, 'wrangler.jsonc');
  const wranglerContent = `{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "${registryId}",
  "main": "./worker/index.ts",
  "compatibility_date": "2026-12-11",
  "compatibility_flags": ["nodejs_compat"],
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "${registryId}-db",
      "database_id": "REPLACE_WITH_D1_DATABASE_ID",
      "migrations_dir": "migrations"
    }
  ],
  "r2_buckets": [
    {
      "binding": "ARTIFACTS",
      "bucket_name": "${registryId}-artifacts"
    }
  ],
  "vars": {
    "REGISTRY_ID": "${registryId}",
    "REGISTRY_NAME": "${name}",
    "REGISTRY_BASE_URL": "${baseUrl}",
    "REGISTRY_DOMAIN": "${domain}"
  }
}
`;
  fs.writeFileSync(wranglerPath, wranglerContent, 'utf8');

  const pkgPath = path.join(outDir, 'package.json');
  const pkgContent = `${JSON.stringify(
    {
      name: registryId,
      version: '0.1.0',
      private: true,
      type: 'module',
      scripts: {
        typecheck: 'tsc --noEmit',
        dev: 'wrangler dev',
        'db:migrate': `wrangler d1 migrations apply ${registryId}-db`,
        deploy: 'wrangler deploy',
      },
      devDependencies: {
        '@cloudflare/workers-types': '^4.20260405.0',
        typescript: '^5.8.0',
        wrangler: '^4.0.0',
      },
    },
    null,
    2,
  )}\n`;
  fs.writeFileSync(pkgPath, pkgContent, 'utf8');

  const migrationPath = path.join(outDir, 'migrations', '0001_init.sql');
  const migrationSql = `-- Self-Hosted Harness SPI Registry Schema (Cloudflare D1 + FTS5)

CREATE TABLE IF NOT EXISTS catalog_items (
  chunk_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  namespace TEXT NOT NULL DEFAULT 'domain',
  owner TEXT,
  revision TEXT NOT NULL DEFAULT '1.0.0',
  status TEXT NOT NULL DEFAULT 'stable',
  trust TEXT NOT NULL DEFAULT 'verified',
  cardinality TEXT,
  fail_mode TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  url_path TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  estimated_tokens INTEGER NOT NULL DEFAULT 100,
  transports_json TEXT NOT NULL DEFAULT '[]',
  features_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  search_text TEXT NOT NULL,
  source_domain TEXT,
  updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS catalog_fts USING fts5(
  chunk_id UNINDEXED,
  item_id,
  title,
  summary,
  search_text,
  tokenize='porter unicode61'
);

CREATE TABLE IF NOT EXISTS contract_revisions (
  contract_id TEXT NOT NULL,
  version TEXT NOT NULL,
  r2_contract_key TEXT NOT NULL,
  r2_tck_key TEXT,
  contract_sha256 TEXT NOT NULL,
  tck_sha256 TEXT,
  publisher TEXT NOT NULL,
  trust TEXT NOT NULL DEFAULT 'verified',
  status TEXT NOT NULL DEFAULT 'stable',
  published_at TEXT NOT NULL,
  PRIMARY KEY (contract_id, version)
);

CREATE TABLE IF NOT EXISTS provider_attestations (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  contract_id TEXT NOT NULL,
  contract_version TEXT NOT NULL,
  plugin_name TEXT,
  plugin_version TEXT,
  repository_url TEXT,
  marketplace TEXT,
  tck_passed INTEGER NOT NULL DEFAULT 0,
  tck_checks_passed INTEGER NOT NULL DEFAULT 0,
  tck_checks_total INTEGER NOT NULL DEFAULT 0,
  tck_sha256 TEXT,
  publisher_handle TEXT NOT NULL,
  trust TEXT NOT NULL DEFAULT 'verified',
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (provider_id, contract_id, contract_version)
);

CREATE TABLE IF NOT EXISTS publishers (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE,
  token_sha256 TEXT NOT NULL UNIQUE,
  allowed_prefixes_json TEXT NOT NULL DEFAULT '[]',
  trust TEXT NOT NULL DEFAULT 'verified',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS changelog_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  contract_id TEXT,
  version TEXT,
  trust TEXT,
  summary TEXT NOT NULL,
  actor TEXT,
  created_at TEXT NOT NULL
);
`;
  fs.writeFileSync(migrationPath, migrationSql, 'utf8');

  const workerPath = path.join(outDir, 'worker', 'index.ts');
  const workerTs = `// Standalone Self-Hosted Harness SPI Registry Worker (D1 + R2)
export interface Env {
  readonly DB: D1Database;
  readonly ARTIFACTS: R2Bucket;
  readonly REGISTRY_ID?: string;
  readonly REGISTRY_NAME?: string;
  readonly REGISTRY_BASE_URL?: string;
  readonly REGISTRY_DOMAIN?: string;
  readonly REGISTRY_ADMIN_TOKEN?: string;
}

interface CatalogRow {
  readonly chunk_id: string;
  readonly kind: string;
  readonly item_id: string;
  readonly namespace: string;
  readonly owner: string | null;
  readonly revision: string;
  readonly status: string;
  readonly trust: string;
  readonly cardinality: string | null;
  readonly fail_mode: string | null;
  readonly title: string;
  readonly summary: string;
  readonly url_path: string;
  readonly r2_key: string;
  readonly sha256: string;
  readonly estimated_tokens: number;
  readonly transports_json: string;
  readonly features_json: string;
  readonly tags_json: string;
  readonly source_domain: string | null;
}

interface RevisionRow {
  readonly contract_id: string;
  readonly version: string;
  readonly r2_contract_key: string;
  readonly r2_tck_key: string | null;
  readonly contract_sha256: string;
  readonly tck_sha256: string | null;
  readonly publisher: string;
  readonly trust: string;
  readonly status: string;
  readonly published_at: string;
}

interface AuthResult {
  readonly ok: boolean;
  readonly isAdmin?: boolean;
  readonly handle?: string;
  readonly allowedPrefixes?: readonly string[];
  readonly trust?: string;
  readonly error?: string;
}

const SPI_VERSION = '0.2';
const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
  'access-control-allow-headers': 'Accept, Content-Type, Authorization, If-None-Match',
};

const CONTRACT_ID_RE =
  /^(?:(?:@[a-z0-9][a-z0-9-]{0,38}|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)\\/)?[a-z][a-z0-9-]{1,62}@(?:[1-9][0-9]*|0\\.(?:0|[1-9][0-9]*))$/;

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function contractSlug(id: string): string {
  return id.replace(/\\//g, '__');
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

async function respondWithEtag(
  request: Request,
  body: string,
  contentType: string,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const etag = \`"spi-\${(await sha256Hex(body)).slice(0, 24)}"\`;
  const headers: Record<string, string> = {
    ...CORS_HEADERS,
    'content-type': contentType,
    etag,
    'cache-control': 'public, max-age=60, must-revalidate',
    vary: 'Accept',
    ...extraHeaders,
  };
  if (status === 200 && request.headers.get('if-none-match')?.trim() === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === 'HEAD' ? null : body, { status, headers });
}

function jsonResponse(
  request: Request,
  payload: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return respondWithEtag(request, \`\${JSON.stringify(payload, null, 2)}\\n\`, 'application/json; charset=utf-8', status, extraHeaders);
}

async function authenticate(request: Request, env: Env): Promise<AuthResult> {
  const auth = request.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return { ok: false, error: 'Missing Authorization: Bearer <token>' };
  const token = auth.slice('Bearer '.length).trim();
  if (!token) return { ok: false, error: 'Empty bearer token' };
  if (env.REGISTRY_ADMIN_TOKEN && (await sha256Hex(token)) === (await sha256Hex(env.REGISTRY_ADMIN_TOKEN))) {
    return { ok: true, isAdmin: true, handle: 'admin', allowedPrefixes: ['*'], trust: 'verified' };
  }
  const hash = await sha256Hex(token);
  const pub = await env.DB.prepare('SELECT handle, allowed_prefixes_json, trust FROM publishers WHERE token_sha256 = ?')
    .bind(hash)
    .first<{ handle: string; allowed_prefixes_json: string; trust: string }>();
  if (!pub) return { ok: false, error: 'Invalid publisher token' };
  return {
    ok: true,
    isAdmin: false,
    handle: pub.handle,
    allowedPrefixes: parseJsonArray(pub.allowed_prefixes_json),
    trust: pub.trust || 'verified',
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(request.url);
    const p = decodeURIComponent(url.pathname);

    if (p === '/.well-known/harness-spi.json') {
      const counts = await env.DB.prepare("SELECT kind, COUNT(*) AS cnt FROM catalog_items WHERE status != 'archived' GROUP BY kind")
        .all<{ kind: string; cnt: number }>();
      const map = Object.fromEntries((counts.results || []).map((r) => [r.kind, r.cnt]));
      return jsonResponse(request, {
        spiVersion: SPI_VERSION,
        registryId: env.REGISTRY_ID || 'self-hosted-registry',
        name: env.REGISTRY_NAME || 'Self-Hosted Harness SPI Registry',
        domain: env.REGISTRY_DOMAIN || url.hostname,
        baseUrl: env.REGISTRY_BASE_URL || url.origin,
        updatedAt: new Date().toISOString(),
        integrity: { algorithm: 'sha256', manifestUrl: '/v0.1/integrity.json' },
        counts: map,
        endpoints: {
          llms: '/llms.txt',
          search: '/v0.1/search',
          contracts: '/v0.1/contracts/index.json',
          providers: '/v0.1/providers/index.json',
          feed: '/v0.1/feed.json',
          publish: '/api/v0.1/publish',
        },
        capabilities: { cors: true, etag: true, semverRanges: true, versionedTck: true, communityPublishing: true },
      });
    }

    if (p === '/llms.txt') {
      const rows = await env.DB.prepare("SELECT item_id, revision, summary, url_path FROM catalog_items WHERE kind = 'contract' AND status != 'archived' ORDER BY item_id ASC")
        .all<{ item_id: string; revision: string; summary: string; url_path: string }>();
      const lines = [
        \`# \${env.REGISTRY_NAME || 'Self-Hosted Harness SPI Registry'}\`,
        '',
        ...(rows.results || []).map((r) => \`- \\\`\${r.item_id}\\\` (v\${r.revision}): \${r.summary} — \\\`\${r.url_path}\\\`\`),
      ];
      return respondWithEtag(request, \`\${lines.join('\\n')}\\n\`, 'text/plain; charset=utf-8');
    }

    if (p === '/v0.1/integrity.json') {
      const rows = await env.DB.prepare('SELECT url_path, sha256 FROM catalog_items ORDER BY url_path ASC')
        .all<{ url_path: string; sha256: string }>();
      const files: Record<string, string> = {};
      for (const r of rows.results || []) files[r.url_path] = r.sha256;
      return jsonResponse(request, { spiVersion: SPI_VERSION, algorithm: 'sha256', files });
    }

    if (p === '/v0.1/feed.json') {
      const rows = await env.DB.prepare('SELECT id, event_type, contract_id, version, trust, summary, actor, created_at FROM changelog_events ORDER BY created_at DESC LIMIT 50').all();
      return jsonResponse(request, { ok: true, spiVersion: SPI_VERSION, items: rows.results || [] });
    }

    if (p === '/v0.1/providers/index.json' || p === '/api/v0.1/providers') {
      const rows = await env.DB.prepare('SELECT * FROM provider_attestations ORDER BY contract_id ASC, provider_id ASC').all();
      return jsonResponse(request, { ok: true, spiVersion: SPI_VERSION, count: (rows.results || []).length, items: rows.results || [] });
    }

    if (p === '/v0.1/contracts/index.json') {
      const rows = await env.DB.prepare("SELECT * FROM catalog_items WHERE kind = 'contract' AND status != 'archived' ORDER BY item_id ASC")
        .all<CatalogRow>();
      return jsonResponse(request, {
        spiVersion: SPI_VERSION,
        count: (rows.results || []).length,
        items: (rows.results || []).map((r) => ({
          id: r.item_id,
          version: r.revision,
          name: r.title,
          trust: r.trust,
          status: r.status,
          namespace: r.namespace,
          sourceDomain: r.source_domain,
          cardinality: r.cardinality,
          failMode: r.fail_mode,
          summary: r.summary,
          url: r.url_path,
          sha256: r.sha256,
        })),
      });
    }

    const versMatch = p.match(/^\\/v0\\.1\\/contracts\\/([^/]+)\\/versions\\.json$/);
    if (versMatch) {
      const slug = versMatch[1]!;
      const contractId = slug.replace(/__/g, '/');
      const revs = await env.DB.prepare('SELECT * FROM contract_revisions WHERE contract_id = ? ORDER BY published_at DESC')
        .bind(contractId)
        .all<RevisionRow>();
      const list = revs.results || [];
      if (list.length === 0) return jsonResponse(request, { ok: false, error: 'Not found' }, 404);
      const active = list.filter((r) => r.status !== 'yanked' && r.status !== 'archived');
      const latestStable = active.find((r) => !r.version.includes('-'))?.version ?? null;
      const latest = latestStable ?? active[0]?.version ?? null;
      return jsonResponse(request, {
        spiVersion: SPI_VERSION,
        contract: contractId,
        latest,
        latestStable,
        versions: list.map((r) => ({
          version: r.version,
          status: r.status,
          trust: r.trust,
          contractUrl: \`/v0.1/contracts/\${slug}/\${r.version}/contract.json\`,
          contractSha256: r.contract_sha256,
          tckUrl: r.r2_tck_key ? \`/v0.1/contracts/\${slug}/\${r.version}/tck.json\` : null,
          tckSha256: r.tck_sha256,
        })),
      });
    }

    const immMatch = p.match(/^\\/v0\\.1\\/contracts\\/([^/]+)\\/([^/]+)\\/(contract|tck)\\.json$/);
    if (immMatch) {
      const [, slug, version, kind] = immMatch;
      const obj = await env.ARTIFACTS.get(\`contracts/\${slug}/\${version}/\${kind}.json\`);
      if (!obj) return jsonResponse(request, { ok: false, error: 'Not found' }, 404);
      return respondWithEtag(request, await obj.text(), 'application/json; charset=utf-8', 200, {
        'cache-control': 'public, max-age=31536000, immutable',
        'x-contract-version': version!,
      });
    }

    if (p.startsWith('/v0.1/')) {
      const key = p.replace(/^\\/+/, '');
      const obj = await env.ARTIFACTS.get(key);
      if (!obj) return jsonResponse(request, { ok: false, error: \`Not found: \${p}\` }, 404);
      return respondWithEtag(request, await obj.text(), 'application/json; charset=utf-8');
    }

    if (p === '/api/v0.1/publish' && request.method === 'POST') {
      const auth = await authenticate(request, env);
      if (!auth.ok) return jsonResponse(request, { ok: false, error: auth.error }, 401);
      const body = (await request.json()) as { contract?: Record<string, unknown>; tck?: Record<string, unknown> | null };
      const contract = body.contract;
      if (!contract || typeof contract.id !== 'string' || !CONTRACT_ID_RE.test(contract.id)) {
        return jsonResponse(request, { ok: false, error: 'Invalid or missing contract.id' }, 400);
      }
      const version = String(contract.version || '1.0.0');
      const slug = contractSlug(contract.id);
      const existing = await env.DB.prepare('SELECT version FROM contract_revisions WHERE contract_id = ? AND version = ?')
        .bind(contract.id, version)
        .first();
      if (existing) {
        return jsonResponse(request, { ok: false, error: \`Revision \${contract.id}@\${version} already published\` }, 409);
      }
      const raw = \`\${JSON.stringify(contract, null, 2)}\\n\`;
      const contractSha = await sha256Hex(raw);
      const immKey = \`contracts/\${slug}/\${version}/contract.json\`;
      await env.ARTIFACTS.put(immKey, raw);
      await env.ARTIFACTS.put(\`v0.1/contracts/\${slug}.json\`, raw);
      const now = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare(
          'INSERT INTO contract_revisions (contract_id, version, r2_contract_key, contract_sha256, publisher, trust, status, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind(contract.id, version, immKey, contractSha, auth.handle || 'admin', auth.trust || 'verified', String(contract.status || 'stable'), now),
        env.DB.prepare(
          'INSERT INTO catalog_items (chunk_id, kind, item_id, revision, status, trust, title, summary, url_path, r2_key, sha256, estimated_tokens, search_text, source_domain, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(chunk_id) DO UPDATE SET revision=excluded.revision, status=excluded.status, sha256=excluded.sha256, updated_at=excluded.updated_at',
        ).bind(
          \`contract:\${contract.id}\`,
          'contract',
          contract.id,
          version,
          String(contract.status || 'stable'),
          auth.trust || 'verified',
          String(contract.name || contract.id),
          String(contract.summary || ''),
          \`/v0.1/contracts/\${slug}.json\`,
          \`v0.1/contracts/\${slug}.json\`,
          contractSha,
          Math.max(1, Math.ceil(raw.length / 4)),
          \`\${contract.id} \${String(contract.name || '')} \${String(contract.summary || '')}\`,
          env.REGISTRY_DOMAIN || null,
          now,
        ),
      ]);
      return jsonResponse(request, { ok: true, contract: contract.id, version, sha256: contractSha }, 201);
    }

    return jsonResponse(request, { ok: false, error: \`Unknown endpoint: \${p}\` }, 404);
  },
} satisfies ExportedHandler<Env>;
`;
  fs.writeFileSync(workerPath, workerTs, 'utf8');

  const readmePath = path.join(outDir, 'README.md');
  const readmeContent = [
    `# ${name} — Cloudflare Worker Template`,
    '',
    `Self-hosted Harness SPI Registry Worker for \`${baseUrl}\`.`,
    '',
    '## Provision & Deploy',
    '',
    '```bash',
    'npm install',
    `npx wrangler d1 create ${registryId}-db`,
    `npx wrangler r2 bucket create ${registryId}-artifacts`,
    '# Update database_id in wrangler.jsonc, then apply migrations:',
    'npm run db:migrate',
    'npx wrangler secret put REGISTRY_ADMIN_TOKEN',
    'npm run deploy',
    '```',
    '',
  ].join('\n');
  fs.writeFileSync(readmePath, readmeContent, 'utf8');

  return {
    ok: true,
    outDir,
    files: [wranglerPath, pkgPath, migrationPath, workerPath, readmePath],
  };
}
