// Shared zero-dep BM25 + Faceted Search, Selective Field/Lang Hydration, and Markdown Renderer.
// Used identically by the Web-Standard HTTP server AND the thin client's offline search fallback.
import type { ContractSpecification, TckSuite } from './types.mts';

export interface SearchDocumentFacets {
  readonly cardinality?: string;
  readonly transports?: readonly string[];
  readonly languages?: readonly string[];
  readonly features?: readonly string[];
  readonly tags?: readonly string[];
  readonly trust?: string | null;
  readonly status?: string | null;
  readonly namespace?: string | null;
  readonly sourceDomain?: string | null;
  readonly [k: string]: unknown;
}

export interface SearchIndexDocument {
  readonly chunkId: string;
  readonly kind: string;
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly summary: string;
  readonly estimatedTokens: number;
  readonly trust?: string | null;
  readonly status?: string | null;
  readonly namespace?: string | null;
  readonly sourceDomain?: string | null;
  readonly facets?: SearchDocumentFacets;
  readonly tokens?: readonly string[];
}

export interface SearchIndex {
  readonly docCount?: number;
  readonly avgDocLen?: number;
  readonly docFreq?: Record<string, number>;
  readonly documents: readonly SearchIndexDocument[];
}

export interface SearchQueryParams {
  readonly q?: string;
  readonly kind?: string | null;
  readonly cardinality?: string | null;
  readonly transport?: string | null;
  readonly lang?: string | null;
  readonly feature?: string | null;
  readonly tag?: string | null;
  readonly trust?: string | null;
  readonly status?: string | null;
  readonly namespace?: string | null;
  readonly sourceDomain?: string | null;
  readonly offset?: number | null;
  readonly maxTokens?: number | null;
  readonly limit?: number;
}

export interface SearchResultItem {
  readonly chunkId: string;
  readonly kind: string;
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly summary: string;
  readonly estimatedTokens: number;
  readonly trust?: string | null;
  readonly status?: string | null;
  readonly namespace?: string | null;
  readonly sourceDomain?: string | null;
  readonly catalogId?: string;
  readonly facets: SearchDocumentFacets;
  readonly score: number;
}

export interface SearchResultFilters {
  readonly kind: string | null;
  readonly cardinality: string | null;
  readonly transport: string | null;
  readonly lang: string | null;
  readonly feature: string | null;
  readonly tag: string | null;
  readonly trust: string | null;
  readonly status: string | null;
  readonly namespace: string | null;
  readonly sourceDomain: string | null;
  readonly offset: number;
  readonly maxTokens: number | null;
}

export interface SearchCatalogResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly query?: string;
  readonly filters?: SearchResultFilters;
  readonly totalMatches?: number;
  readonly returned?: number;
  readonly estimatedTokensTotal?: number;
  readonly hasMore?: boolean;
  readonly nextOffset?: number | null;
  readonly results: SearchResultItem[];
}

export interface BaseObjectImplementation {
  readonly filename: string;
  readonly code: string;
  readonly [k: string]: unknown;
}

export interface BaseObjectArtifact {
  readonly id: string;
  readonly name: string;
  readonly summary?: string;
  readonly languages?: readonly string[];
  readonly implementations?: Record<string, BaseObjectImplementation>;
  readonly [k: string]: unknown;
}

export function tokenizeQuery(text: unknown): string[] {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9@._/-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

interface FilterableSearchCandidate {
  readonly kind: string;
  readonly trust?: string | null;
  readonly status?: string | null;
  readonly namespace?: string | null;
  readonly sourceDomain?: string | null;
  readonly facets?: SearchDocumentFacets;
}

function matchesSearchFilters(item: FilterableSearchCandidate, params: SearchQueryParams): boolean {
  const f = item.facets || {};
  const docTrust = (item.trust ?? f.trust ?? null) as string | null;
  const docStatus = (item.status ?? f.status ?? null) as string | null;
  const docNamespace = (item.namespace ?? f.namespace ?? null) as string | null;
  const docSourceDomain = (item.sourceDomain ?? f.sourceDomain ?? null) as string | null;
  if (params.kind && item.kind !== params.kind) return false;
  if (params.cardinality && f.cardinality !== params.cardinality) return false;
  if (params.transport && !(f.transports || []).includes(params.transport)) return false;
  if (params.lang && !(f.languages || []).includes(params.lang)) return false;
  if (params.feature && !(f.features || []).includes(params.feature)) return false;
  if (params.tag && !(f.tags || []).includes(params.tag)) return false;
  if (params.trust && docTrust !== params.trust) return false;
  if (params.status && docStatus !== params.status) return false;
  if (params.namespace && docNamespace !== params.namespace) return false;
  if (params.sourceDomain && docSourceDomain !== params.sourceDomain) return false;
  return true;
}

function paginateSearchResults(scored: readonly SearchResultItem[], params: SearchQueryParams = {}): SearchCatalogResult {
  const startOffset = Math.max(0, Math.floor(Number(params.offset) || 0));
  const maxResults = Math.max(1, Math.min(50, Number(params.limit) || 10));
  const budget = params.maxTokens ? Math.max(100, Number(params.maxTokens)) : null;
  const sliced = scored.slice(startOffset);
  const final: SearchResultItem[] = [];
  let tokenTotal = 0;
  for (const item of sliced) {
    if (final.length >= maxResults) break;
    if (budget && final.length > 0 && tokenTotal + item.estimatedTokens > budget) continue;
    final.push(item);
    tokenTotal += item.estimatedTokens || 0;
  }
  const nextCandidate = startOffset + final.length;
  const hasMore = nextCandidate < scored.length;
  const nextOffset = hasMore ? nextCandidate : null;

  return {
    ok: true,
    query: params.q || '',
    filters: {
      kind: params.kind ?? null,
      cardinality: params.cardinality ?? null,
      transport: params.transport ?? null,
      lang: params.lang ?? null,
      feature: params.feature ?? null,
      tag: params.tag ?? null,
      trust: params.trust ?? null,
      status: params.status ?? null,
      namespace: params.namespace ?? null,
      sourceDomain: params.sourceDomain ?? null,
      offset: startOffset,
      maxTokens: budget,
    },
    totalMatches: scored.length,
    returned: final.length,
    estimatedTokensTotal: tokenTotal,
    hasMore,
    nextOffset,
    results: final,
  };
}

export function searchCatalogIndex(
  index: SearchIndex | null | undefined,
  params: SearchQueryParams = {},
): SearchCatalogResult {
  if (!index || !Array.isArray(index.documents)) {
    return { ok: false, error: 'Invalid search index', results: [] };
  }
  const q = params.q || '';
  const qTokens = tokenizeQuery(q);
  const k1 = 1.5;
  const b = 0.75;
  const N = Math.max(1, index.docCount || index.documents.length);
  const avgdl = Math.max(1, index.avgDocLen || 10);
  const dfMap = index.docFreq || {};

  const scored: SearchResultItem[] = [];
  for (const doc of index.documents) {
    if (!matchesSearchFilters(doc, params)) continue;
    const f = doc.facets || {};

    let score = 0;
    if (qTokens.length === 0) {
      const kindWeight: Record<string, number> = {
        contract: 5,
        'base-object': 4,
        pattern: 3,
        template: 2,
        tck: 2,
        schema: 1,
      };
      score = kindWeight[doc.kind] || 1;
    } else {
      const tf = new Map<string, number>();
      for (const tok of doc.tokens || []) {
        tf.set(tok, (tf.get(tok) || 0) + 1);
      }
      const dl = Math.max(1, (doc.tokens || []).length);
      for (const qt of qTokens) {
        const freq = tf.get(qt) || 0;
        if (freq > 0) {
          const df = dfMap[qt] || 1;
          const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
          score += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * dl) / avgdl)));
        }
        if (String(doc.id).toLowerCase().includes(qt)) score += 3.5;
        if (String(doc.title).toLowerCase().includes(qt)) score += 1.5;
        if ((f.tags || []).some((t: string) => String(t).toLowerCase().includes(qt))) score += 1.0;
      }
      if (score <= 0) continue;
    }

    const docTrust = (doc.trust ?? f.trust ?? null) as string | null;
    const docStatus = (doc.status ?? f.status ?? null) as string | null;
    const docNamespace = (doc.namespace ?? f.namespace ?? null) as string | null;
    const docSourceDomain = (doc.sourceDomain ?? f.sourceDomain ?? null) as string | null;

    scored.push({
      chunkId: doc.chunkId,
      kind: doc.kind,
      id: doc.id,
      title: doc.title,
      url: doc.url,
      summary: doc.summary,
      estimatedTokens: doc.estimatedTokens,
      ...(docTrust ? { trust: docTrust } : {}),
      ...(docStatus ? { status: docStatus } : {}),
      ...(docNamespace ? { namespace: docNamespace } : {}),
      ...(docSourceDomain ? { sourceDomain: docSourceDomain } : {}),
      facets: f,
      score: Number(score.toFixed(4)),
    });
  }

  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return paginateSearchResults(scored, params);
}

/**
 * Merge, deduplicate, re-rank, and paginate search batches across multiple catalogs and local contracts.
 */
export function mergeSearchResults(
  batches: readonly SearchCatalogResult[],
  params: SearchQueryParams = {},
): SearchCatalogResult {
  const okBatches = batches.filter((b): b is SearchCatalogResult => Boolean(b && b.ok && Array.isArray(b.results)));
  if (okBatches.length === 0 && batches.length > 0) {
    const firstErr = batches.find((b) => b && !b.ok && b.error)?.error;
    return { ok: false, error: firstErr || 'Search failed across all catalogs', results: [] };
  }

  const deduped = new Map<string, { readonly item: SearchResultItem; readonly batchPriority: number }>();
  for (let i = 0; i < okBatches.length; i += 1) {
    const batch = okBatches[i]!;
    const batchPriority = okBatches.length - i;
    for (const rawItem of batch.results) {
      if (!matchesSearchFilters(rawItem, params)) continue;
      const key = rawItem.chunkId || `${rawItem.kind}:${rawItem.id}`;
      const existing = deduped.get(key);
      if (!existing) {
        deduped.set(key, { item: rawItem, batchPriority });
      } else if (
        rawItem.score > existing.item.score ||
        (rawItem.score === existing.item.score && batchPriority > existing.batchPriority)
      ) {
        deduped.set(key, { item: rawItem, batchPriority });
      }
    }
  }

  const merged = [...deduped.values()]
    .map((entry) => entry.item)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return paginateSearchResults(merged, params);
}

export function projectFields<T extends Record<string, unknown>>(obj: T, fieldsCsv?: string | null): Record<string, unknown> {
  if (!fieldsCsv || !obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const fields = String(fieldsCsv)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (fields.length === 0) return obj;
  const out: Record<string, unknown> = {};
  if (obj.id !== undefined) out.id = obj.id;
  if (obj.spiVersion !== undefined) out.spiVersion = obj.spiVersion;
  for (const f of fields) {
    if (Object.prototype.hasOwnProperty.call(obj, f)) {
      out[f] = obj[f];
    }
  }
  return out;
}

export function filterBaseObjectLang<T extends BaseObjectArtifact>(obj: T, lang?: string | null): T {
  if (!lang || !obj || typeof obj !== 'object' || !obj.implementations) return obj;
  const reqLangs = String(lang)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (reqLangs.length === 0) return obj;
  const filtered: Record<string, BaseObjectImplementation> = {};
  for (const l of reqLangs) {
    const impl = obj.implementations[l];
    if (impl) filtered[l] = impl;
  }
  return {
    ...obj,
    languages: Object.keys(filtered),
    implementations: filtered,
  };
}

export function renderArtifactAsMarkdown(urlPath: string, data: unknown): string {
  if (typeof data === 'string') return data;
  if (!data || typeof data !== 'object') return String(data);
  const rec = data as Record<string, unknown>;

  if (urlPath.startsWith('/v0.1/contracts/') && rec.operations && typeof rec.operations === 'object') {
    const features = rec.features as { required?: string[]; optional?: string[] } | undefined;
    const supported = Array.isArray(rec.supportedTransports) ? (rec.supportedTransports as string[]) : [];
    const lines = [
      `# Contract: \`${String(rec.id)}\` — ${String(rec.name)}`,
      '',
      `- **Cardinality:** \`${String(rec.cardinality)}\` | **Fail Mode:** \`${String(rec.failMode)}\``,
      `- **Transports:** ${supported.map((t) => `\`${t}\``).join(', ')}`,
      `- **Required Features:** ${(features?.required || []).map((f) => `\`${f}\``).join(', ') || 'none'}`,
      `- **Optional Features:** ${(features?.optional || []).map((f) => `\`${f}\``).join(', ') || 'none'}`,
      '',
      String(rec.summary || ''),
      '',
      '## Operations',
    ];
    for (const [opName, opRaw] of Object.entries(rec.operations as Record<string, { required?: boolean; summary?: string }>)) {
      lines.push(`- \`${opName}\` (${opRaw.required ? 'required' : 'optional'}): ${opRaw.summary || ''}`);
    }
    if (Array.isArray(rec.events) && rec.events.length > 0) {
      lines.push('', '## Events');
      for (const ev of rec.events as Array<{ type: string; summary?: string }>) {
        lines.push(`- \`${String(rec.id)}/${ev.type}\`: ${ev.summary || ''}`);
      }
    }
    const aiHints = rec.aiHints as { constructorRecipe?: string } | undefined;
    if (aiHints?.constructorRecipe) {
      lines.push('', '## AI Constructor Recipe', aiHints.constructorRecipe);
    }
    return `${lines.join('\n')}\n`;
  }

  if (urlPath.startsWith('/v0.1/base-objects/') && rec.implementations && typeof rec.implementations === 'object') {
    const lines = [`# Base Object: \`${String(rec.id)}\` — ${String(rec.name)}`, '', String(rec.summary || ''), ''];
    for (const [lang, impl] of Object.entries(rec.implementations as Record<string, BaseObjectImplementation>)) {
      const fence = lang === 'esm' ? 'js' : lang === 'mts' ? 'ts' : lang;
      lines.push(`## ${lang} (\`${impl.filename}\`)`, '', `\`\`\`${fence}`, impl.code.trimEnd(), '```', '');
    }
    return `${lines.join('\n')}\n`;
  }

  return `# ${String(rec.title || rec.name || rec.id || urlPath)}\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\`\n`;
}

export interface ConstructionBundleTemplateFile {
  readonly path: string;
  readonly purpose: string;
}

export interface ConstructionBundleTemplate {
  readonly id?: string;
  readonly name?: string;
  readonly summary?: string;
  readonly files?: readonly ConstructionBundleTemplateFile[];
  readonly [key: string]: unknown;
}

export interface ConstructionBundleRequest {
  readonly contract: string;
  readonly role: string;
  readonly lang: string;
  readonly transport: string;
}

export interface ConstructionBundleSchemas {
  readonly capabilities: Record<string, unknown> | null;
  readonly providerDescriptor: Record<string, unknown> | null;
  readonly wireEnvelope: Record<string, unknown> | null;
}

export interface ConstructionBundleTckSummary {
  readonly contract: string;
  readonly checks: number;
  readonly requiredFeatures?: readonly string[];
  readonly tckUrl: string;
}

export interface ConstructionBundleSuccess {
  readonly ok: true;
  readonly spiVersion: string;
  readonly bundleType: 'plugin-construction-bundle';
  readonly request: ConstructionBundleRequest;
  readonly contract: ContractSpecification;
  readonly template: ConstructionBundleTemplate | null;
  readonly baseObjects: Record<string, BaseObjectArtifact>;
  readonly schemas: ConstructionBundleSchemas;
  readonly tckSummary: ConstructionBundleTckSummary | null;
}

export interface ConstructionBundleFailure {
  readonly ok: false;
  readonly error: string;
  readonly code?: string;
  readonly resolvedUri?: string | null;
}

export type ConstructionBundleResult = ConstructionBundleSuccess | ConstructionBundleFailure;

export interface BuildConstructionBundleOptions {
  readonly contractId: string;
  readonly role?: string;
  readonly lang?: string;
  readonly transport?: string;
}

export function buildConstructionBundle(
  loadJson: (urlPath: string) => unknown,
  {
    contractId,
    role = 'provider',
    lang = 'esm',
    transport = 'exec',
  }: BuildConstructionBundleOptions,
): ConstructionBundleResult {
  const contract = loadJson(`/v0.1/contracts/${contractId}.json`) as ContractSpecification | null | undefined;
  if (!contract) return { ok: false, error: `Unknown contract "${contractId}"` };
  const tck = loadJson(`/v0.1/tck/${contractId}.tck.json`) as TckSuite | null | undefined;
  const template = (loadJson(`/v0.1/templates/${role}.json`) || loadJson('/v0.1/templates/provider.json') || null) as
    | ConstructionBundleTemplate
    | null;

  const baseObjectIds = new Set<string>();
  if (role === 'consumer') {
    baseObjectIds.add('spi-container-lite');
    baseObjectIds.add('spi-container-full');
    if (contract.cardinality === 'collection') baseObjectIds.add('collection-extension');
    else if (contract.cardinality === 'pipeline') baseObjectIds.add('pipeline-middleware');
    else baseObjectIds.add('singleton-consumer');
  } else if (role === 'extension-contributor') {
    baseObjectIds.add('collection-extension');
  } else if (role === 'pipeline-guard') {
    baseObjectIds.add('pipeline-middleware');
    baseObjectIds.add('singleton-provider');
  } else {
    baseObjectIds.add('singleton-provider');
    if (transport === 'ipc' || transport === 'hybrid') baseObjectIds.add('wire-codec');
  }
  if (Array.isArray(contract.events) && contract.events.length > 0) {
    baseObjectIds.add('event-pubsub');
  }

  const baseObjects: Record<string, BaseObjectArtifact> = {};
  for (const id of baseObjectIds) {
    const raw = loadJson(`/v0.1/base-objects/${id}.json`) as BaseObjectArtifact | null;
    if (!raw) continue;
    const filtered = filterBaseObjectLang(raw, lang);
    baseObjects[id] = Object.keys(filtered.implementations || {}).length > 0 ? filtered : raw;
  }

  const schemas: ConstructionBundleSchemas = {
    capabilities: (loadJson('/v0.1/schemas/capabilities.schema.json') as Record<string, unknown> | null) ?? null,
    providerDescriptor: (loadJson('/v0.1/schemas/provider-descriptor.schema.json') as Record<string, unknown> | null) ?? null,
    wireEnvelope: (loadJson('/v0.1/schemas/wire-envelope.schema.json') as Record<string, unknown> | null) ?? null,
  };

  return {
    ok: true,
    spiVersion: '0.1',
    bundleType: 'plugin-construction-bundle',
    request: { contract: contractId, role, lang, transport },
    contract,
    template,
    baseObjects,
    schemas,
    tckSummary: tck
      ? {
          contract: tck.contract,
          checks: tck.checks.length,
          requiredFeatures: tck.requiredFeatures,
          tckUrl: `/v0.1/tck/${contractId}.tck.json`,
        }
      : null,
  };
}
