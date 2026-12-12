// Portable Web-Standard Fetch Handler for the Harness SPI HTTP Base Access Model.
// Runs identically in Node HTTP (`harness-spi serve`), Cloudflare Workers, Deno, Bun, or any Fetch edge runtime.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildConstructionBundle,
  filterBaseObjectLang,
  projectFields,
  renderArtifactAsMarkdown,
  searchCatalogIndex,
  type BaseObjectArtifact,
  type SearchIndex,
} from '../lib/search-engine.mts';
import type {
  DeprecateContractInput,
  PublishContractInput,
  RegisterProviderInput,
  StoreAuthResult,
  StoreAuthSuccess,
  WritableFsCatalogStore,
  YankContractInput,
} from './writable-store.mts';

export interface CatalogStore {
  readRaw(relPath: string): string | null;
  readJson<T = unknown>(relPath: string): T | null;
}

export interface HandleCatalogRequestOptions {
  readonly writable?: boolean;
  readonly adminToken?: string;
}

const READONLY_CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-headers': 'Accept, If-None-Match, Authorization',
};

const WRITABLE_CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
  'access-control-allow-headers': 'Accept, Content-Type, If-None-Match, Authorization',
};

function makeEtag(content: string): string {
  const hash = crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 24);
  return `"spi-${hash}"`;
}

function isWritableStore(store: CatalogStore | WritableFsCatalogStore): store is WritableFsCatalogStore {
  return 'writable' in store && (store as WritableFsCatalogStore).writable === true;
}

function constantTimeTokenMatch(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function authenticateWriteRequest(
  request: Request,
  store: WritableFsCatalogStore,
  opts?: HandleCatalogRequestOptions,
): StoreAuthResult {
  const authHeader = request.headers?.get?.('authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    return { ok: false, error: 'Missing Authorization: Bearer <token>' };
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return { ok: false, error: 'Empty bearer token' };
  }
  if (opts?.adminToken && constantTimeTokenMatch(token, opts.adminToken)) {
    return {
      ok: true,
      isAdmin: true,
      handle: 'admin',
      allowedPrefixes: ['*'],
      trust: 'official',
    };
  }
  return store.authenticate(token);
}

async function readJsonBody<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

export function createFsCatalogStore(catalogDir: string): CatalogStore {
  const absRoot = path.resolve(catalogDir);
  return {
    readRaw(relPath: string): string | null {
      const clean = String(relPath || '').replace(/^\/+/, '');
      if (!clean || clean.includes('..') || clean.includes('\0') || clean === 'publishers.json') return null;
      const target = path.resolve(absRoot, clean);
      if (!target.startsWith(absRoot + path.sep) && target !== absRoot) return null;
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return null;
      return fs.readFileSync(target, 'utf8');
    },
    readJson<T = unknown>(relPath: string): T | null {
      const raw = this.readRaw(relPath);
      if (raw === null) return null;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    },
  };
}

function sendWithEtag(
  request: Request,
  bodyStr: string,
  contentType: string,
  status = 200,
  extraHeaders: Record<string, string> = {},
  corsHeaders: Record<string, string> = READONLY_CORS_HEADERS,
): Response {
  const etag = makeEtag(bodyStr);
  const headers: Record<string, string> = {
    ...corsHeaders,
    'content-type': contentType,
    etag,
    'cache-control': status >= 400 ? 'no-store' : 'public, max-age=60, must-revalidate',
    vary: 'Accept',
    ...extraHeaders,
  };
  const inm = request.headers?.get?.('if-none-match');
  if (inm && inm.trim() === etag && status === 200) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === 'HEAD' ? null : bodyStr, { status, headers });
}

function jsonReply(
  request: Request,
  payload: unknown,
  status = 200,
  corsHeaders: Record<string, string> = READONLY_CORS_HEADERS,
  extraHeaders: Record<string, string> = {},
): Response {
  return sendWithEtag(
    request,
    `${JSON.stringify(payload, null, 2)}\n`,
    'application/json; charset=utf-8',
    status,
    extraHeaders,
    corsHeaders,
  );
}

export async function handleCatalogRequest(
  request: Request,
  store: CatalogStore | WritableFsCatalogStore,
  opts?: HandleCatalogRequestOptions,
): Promise<Response> {
  const writableEnabled = opts?.writable !== false && isWritableStore(store);
  const corsHeaders = writableEnabled ? WRITABLE_CORS_HEADERS : READONLY_CORS_HEADERS;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const url = new URL(request.url);
  const pathname = decodeURIComponent(url.pathname);

  if (request.method === 'POST') {
    if (!writableEnabled || !isWritableStore(store)) {
      return jsonReply(request, { ok: false, error: 'Method Not Allowed (read-only registry)' }, 405, corsHeaders);
    }

    const auth = authenticateWriteRequest(request, store, opts);
    if (!auth.ok) {
      return jsonReply(request, { ok: false, error: auth.error }, 401, corsHeaders);
    }
    const authCtx: StoreAuthSuccess = auth;

    if (pathname === '/api/v0.1/publish') {
      const body = await readJsonBody<PublishContractInput>(request);
      if (!body || typeof body !== 'object') {
        return jsonReply(request, { ok: false, error: 'Invalid JSON request body' }, 400, corsHeaders);
      }
      const res = store.publishContract(body, authCtx);
      return jsonReply(request, res, res.status, corsHeaders);
    }

    const deprecateMatch = pathname.match(/^\/api\/v0\.1\/contracts\/([^/]+)\/deprecate$/);
    if (deprecateMatch) {
      const slug = deprecateMatch[1]!;
      const body = (await readJsonBody<DeprecateContractInput>(request)) ?? {};
      const res = store.deprecateContract(slug, body, authCtx);
      return jsonReply(request, res, res.status, corsHeaders);
    }

    const yankMatch = pathname.match(/^\/api\/v0\.1\/contracts\/([^/]+)\/([^/]+)\/yank$/);
    if (yankMatch) {
      const slug = yankMatch[1]!;
      const version = yankMatch[2]!;
      const body = (await readJsonBody<YankContractInput>(request)) ?? {};
      const res = store.yankContractVersion(slug, version, body, authCtx);
      return jsonReply(request, res, res.status, corsHeaders);
    }

    if (pathname === '/api/v0.1/providers') {
      const body = await readJsonBody<RegisterProviderInput>(request);
      if (!body || typeof body !== 'object') {
        return jsonReply(request, { ok: false, error: 'Invalid JSON request body' }, 400, corsHeaders);
      }
      const res = store.registerProvider(body, authCtx);
      return jsonReply(request, res, res.status, corsHeaders);
    }

    return jsonReply(request, { ok: false, error: `Unknown write endpoint: ${pathname}` }, 404, corsHeaders);
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonReply(request, { ok: false, error: 'Method Not Allowed' }, 405, corsHeaders);
  }

  const accept = (request.headers?.get?.('accept') || '').toLowerCase();
  const wantsMarkdown = accept.includes('text/markdown') && !accept.includes('application/json');

  if (pathname === '/api/v0.1/providers') {
    const contract = url.searchParams.get('contract');
    const trust = url.searchParams.get('trust');
    const providerId = url.searchParams.get('providerId');
    const tckPassedRaw = url.searchParams.get('tckPassed');
    const tckPassed = tckPassedRaw === 'true' ? true : tckPassedRaw === 'false' ? false : null;

    if (isWritableStore(store)) {
      const res = store.listProviders({ contract, trust, providerId, tckPassed });
      return jsonReply(request, res, 200, corsHeaders);
    }
    const rawIdx = store.readJson<{ spiVersion?: string; items?: Array<Record<string, unknown>> }>('/v0.1/providers/index.json');
    let items = Array.isArray(rawIdx?.items) ? rawIdx.items : [];
    if (contract) items = items.filter((p) => p.contractId === contract);
    if (trust) items = items.filter((p) => p.trust === trust);
    if (providerId) items = items.filter((p) => p.providerId === providerId);
    if (tckPassed !== null) items = items.filter((p) => p.tckPassed === tckPassed);
    return jsonReply(
      request,
      { ok: true, spiVersion: rawIdx?.spiVersion ?? '0.2', count: items.length, items },
      200,
      corsHeaders,
    );
  }

  if (pathname === '/v0.1/search') {
    const idx = store.readJson<SearchIndex>('/v0.1/search-index.json');
    if (!idx) {
      return sendWithEtag(
        request,
        JSON.stringify({ ok: false, error: 'Search index not built' }),
        'application/json; charset=utf-8',
        503,
        {},
        corsHeaders,
      );
    }
    const res = searchCatalogIndex(idx, {
      q: url.searchParams.get('q') || '',
      kind: url.searchParams.get('kind') || null,
      cardinality: url.searchParams.get('cardinality') || null,
      transport: url.searchParams.get('transport') || null,
      lang: url.searchParams.get('lang') || null,
      feature: url.searchParams.get('feature') || null,
      tag: url.searchParams.get('tag') || null,
      maxTokens: url.searchParams.get('maxTokens') ? Number(url.searchParams.get('maxTokens')) : null,
      limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 10,
    });
    const trustFilter = url.searchParams.get('trust');
    const statusFilter = url.searchParams.get('status');
    const namespaceFilter = url.searchParams.get('namespace');
    const sourceDomainFilter = url.searchParams.get('sourceDomain');
    if (res.ok && (trustFilter || statusFilter || namespaceFilter || sourceDomainFilter)) {
      const filtered = res.results.filter((hit) => {
        const f = hit.facets || {};
        if (trustFilter && f.trust !== trustFilter) return false;
        if (statusFilter && f.status !== statusFilter) return false;
        if (namespaceFilter && f.namespace !== namespaceFilter) return false;
        if (sourceDomainFilter && f.sourceDomain !== sourceDomainFilter) return false;
        return true;
      });
      const finalOut = {
        ...res,
        totalMatches: filtered.length,
        returned: filtered.length,
        estimatedTokensTotal: filtered.reduce((s, r) => s + (r.estimatedTokens || 0), 0),
        results: filtered,
      };
      if (wantsMarkdown) {
        return sendWithEtag(request, renderArtifactAsMarkdown(pathname, finalOut), 'text/markdown; charset=utf-8', 200, {}, corsHeaders);
      }
      return jsonReply(request, finalOut, 200, corsHeaders);
    }
    if (wantsMarkdown) {
      return sendWithEtag(request, renderArtifactAsMarkdown(pathname, res), 'text/markdown; charset=utf-8', 200, {}, corsHeaders);
    }
    return jsonReply(request, res, 200, corsHeaders);
  }

  if (pathname === '/v0.1/bundle') {
    const contractId = url.searchParams.get('contract');
    if (!contractId) {
      return jsonReply(request, { ok: false, error: 'Missing required query param "contract"' }, 400, corsHeaders);
    }
    const version = url.searchParams.get('version');
    const slug = contractId.replace(/\//g, '__');
    const bundle = buildConstructionBundle(
      (p) => {
        if (version && p === `/v0.1/contracts/${contractId}.json`) {
          return store.readJson(`/v0.1/contracts/${slug}/${version}/contract.json`) || store.readJson(p);
        }
        if (version && p === `/v0.1/tck/${contractId}.tck.json`) {
          return store.readJson(`/v0.1/contracts/${slug}/${version}/tck.json`) || store.readJson(p);
        }
        return store.readJson(p);
      },
      {
        contractId,
        role: url.searchParams.get('role') || 'provider',
        lang: url.searchParams.get('lang') || 'esm',
        transport: url.searchParams.get('transport') || 'exec',
      },
    );
    if (!bundle.ok) {
      return jsonReply(request, bundle, 404, corsHeaders);
    }
    if (wantsMarkdown) {
      return sendWithEtag(request, renderArtifactAsMarkdown(pathname, bundle), 'text/markdown; charset=utf-8', 200, {}, corsHeaders);
    }
    return jsonReply(request, bundle, 200, corsHeaders);
  }

  const targetPath = pathname === '/' ? '/.well-known/harness-spi.json' : pathname;
  let raw = store.readRaw(targetPath);
  let resolvedPath = targetPath;
  if (raw === null && !targetPath.endsWith('.json') && !targetPath.endsWith('.txt') && !targetPath.endsWith('.md')) {
    const candidate = `${targetPath}.json`;
    raw = store.readRaw(candidate);
    if (raw !== null) resolvedPath = candidate;
  }

  if (raw === null) {
    return jsonReply(request, { ok: false, error: `Not found: ${pathname}` }, 404, corsHeaders);
  }

  if (resolvedPath.endsWith('.txt') || resolvedPath.endsWith('.md')) {
    const ct = resolvedPath.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8';
    return sendWithEtag(request, raw, ct, 200, {}, corsHeaders);
  }

  const immMatch = resolvedPath.match(/^\/v0\.1\/contracts\/[^/]+\/([^/]+)\/(?:contract|tck)\.json$/);
  const immHeaders: Record<string, string> = immMatch
    ? { 'cache-control': 'public, max-age=31536000, immutable', 'x-contract-version': immMatch[1]! }
    : {};

  const fields = url.searchParams.get('fields');
  const lang = url.searchParams.get('lang');
  if (!fields && !lang && !wantsMarkdown) {
    return sendWithEtag(request, raw, 'application/json; charset=utf-8', 200, immHeaders, corsHeaders);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return sendWithEtag(request, raw, 'application/json; charset=utf-8', 200, {}, corsHeaders);
  }
  if (lang && resolvedPath.startsWith('/v0.1/base-objects/')) {
    parsed = filterBaseObjectLang(parsed as BaseObjectArtifact, lang);
  }
  if (fields) {
    parsed = projectFields(parsed, fields);
  }
  if (wantsMarkdown) {
    return sendWithEtag(request, renderArtifactAsMarkdown(resolvedPath, parsed), 'text/markdown; charset=utf-8', 200, {}, corsHeaders);
  }
  return jsonReply(request, parsed, 200, corsHeaders);
}
