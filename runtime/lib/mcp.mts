// Ultra-Thin Harness SPI SDK MCP Server + SEP-1865 MCP Apps Visual Studio (ui://harness-spi/studio.html).
// STRICT ARCHITECTURE INVARIANT:
// Every MCP tool and data resource MUST execute scripts/harness-spi.mts via CLI subprocess (`MCP -> CLI -> Resolved Contract URI`).
// This module intentionally imports ZERO runtime, container, validator, or catalog modules directly.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import plugin from '../plugin.json' with { type: 'json' };

const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_ENTRY = path.join(PLUGIN_ROOT, 'scripts', 'harness-spi.mts');
const CLI_CORE_ENTRY = path.join(PLUGIN_ROOT, 'lib', 'cli-core.mts');
const WORKER_IDLE_TIMEOUT_MS = 15_000;
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

export const STUDIO_RESOURCE_URI = 'ui://harness-spi/studio.html';
export const MCP_APP_MIME = 'text/html;profile=mcp-app';

const INLINE_UI = { ui: { resourceUri: STUDIO_RESOURCE_URI } };
const STUDIO_PANE_UI = {
  ui: { resourceUri: STUDIO_RESOURCE_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Harness SPI Studio' },
      { type: 'global', title: 'Harness SPI Studio' },
    ],
  },
};
const APP_ONLY_META = { ui: { visibility: ['app'] } };

export type McpJsonObject = Record<string, unknown>;

export interface CliInvokeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export interface CliInvokeResult {
  readonly ok?: boolean;
  readonly error?: unknown;
  readonly exitCode?: number | null;
  readonly cliArgv?: readonly string[];
  readonly [key: string]: unknown;
}

interface McpToolDef {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly _meta?: McpJsonObject;
  readonly inputSchema: McpJsonObject;
  readonly handler: (args: McpJsonObject) => Promise<McpJsonObject>;
}

export interface JsonRpcError {
  readonly code: number;
  readonly message: string;
}

export interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: McpJsonObject;
}

export interface McpTextContent {
  readonly type: 'text';
  readonly text: string;
}

export interface McpResourceContent {
  readonly uri: string;
  readonly mimeType: string;
  readonly text: string;
  readonly _meta?: McpJsonObject;
}

export interface McpRpcResultPayload {
  readonly content?: readonly McpTextContent[];
  readonly structuredContent?: McpJsonObject;
  readonly isError?: boolean;
  readonly contents?: readonly McpResourceContent[];
  readonly [key: string]: unknown;
}

export interface JsonRpcResponse<TResult = McpRpcResultPayload> {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: TResult;
  readonly error?: JsonRpcError;
}

export interface HandleRpcOptions {
  readonly defaultCwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

function strArg(args: McpJsonObject, key: string): string {
  const v = args[key];
  return typeof v === 'string' ? v : String(v ?? '');
}

function optStrArg(args: McpJsonObject, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function strArrayArg(args: McpJsonObject, key: string): string[] | undefined {
  const v = args[key];
  return Array.isArray(v) ? v.map((item) => String(item)) : undefined;
}

function loadStudioHtml(env: NodeJS.ProcessEnv = process.env): string {
  const overridePath = env.HARNESS_SPI_STUDIO_HTML;
  const target = overridePath ? path.resolve(overridePath) : path.join(PLUGIN_ROOT, 'assets', 'studio.html');
  if (!fs.existsSync(target)) {
    return '<!doctype html><html><body><h2>Harness SPI Studio</h2><p>Run npm run build:studio to generate studio.html.</p></body></html>';
  }
  return fs.readFileSync(target, 'utf8');
}

function pushFlag(argv: string[], name: string, value: unknown): void {
  if (value === undefined || value === null || value === '') return;
  if (typeof value === 'boolean') {
    if (value) argv.push(`--${name}`);
    return;
  }
  argv.push(`--${name}=${String(value)}`);
}

interface RefableHandle {
  readonly ref?: () => unknown;
  readonly unref?: () => unknown;
}

function isRefableHandle(value: object): value is RefableHandle {
  return 'ref' in value || 'unref' in value;
}

function setHandleRef(handle: object | null | undefined, refed: boolean): void {
  if (!handle || !isRefableHandle(handle)) return;
  if (refed) {
    if (typeof handle.ref === 'function') handle.ref();
  } else if (typeof handle.unref === 'function') {
    handle.unref();
  }
}

interface TrackedCliMtimes {
  readonly cliMtimeMs: number;
  readonly coreMtimeMs: number;
}

function readTrackedMtimes(): TrackedCliMtimes {
  let cliMtimeMs = 0;
  let coreMtimeMs = 0;
  try {
    cliMtimeMs = fs.statSync(CLI_ENTRY).mtimeMs;
  } catch {
    cliMtimeMs = 0;
  }
  try {
    coreMtimeMs = fs.statSync(CLI_CORE_ENTRY).mtimeMs;
  } catch {
    coreMtimeMs = 0;
  }
  return { cliMtimeMs, coreMtimeMs };
}

interface ComputedEnvDiff {
  readonly envDelta?: Record<string, string>;
  readonly unsetEnv?: readonly string[];
}

function computeEnvDiff(baseEnv: NodeJS.ProcessEnv, targetEnv: NodeJS.ProcessEnv): ComputedEnvDiff {
  const delta: Record<string, string> = {};
  let hasDelta = false;
  const unset: string[] = [];
  const seenUnset = new Set<string>();

  for (const [key, val] of Object.entries(targetEnv)) {
    if (val === undefined) {
      if (baseEnv[key] !== undefined && !seenUnset.has(key)) {
        seenUnset.add(key);
        unset.push(key);
      }
    } else if (baseEnv[key] !== val) {
      delta[key] = String(val);
      hasDelta = true;
    }
  }

  for (const key of Object.keys(baseEnv)) {
    if (baseEnv[key] !== undefined && (!(key in targetEnv) || targetEnv[key] === undefined) && !seenUnset.has(key)) {
      seenUnset.add(key);
      unset.push(key);
    }
  }

  return {
    ...(hasDelta ? { envDelta: delta } : {}),
    ...(unset.length > 0 ? { unsetEnv: unset } : {}),
  };
}

interface WorkerWireRequest {
  readonly id: string;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly envDelta?: Record<string, string>;
  readonly unsetEnv?: readonly string[];
}

interface WorkerWireResponse {
  readonly id: string;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly result?: Record<string, unknown>;
  readonly error?: string;
}

interface PendingWorkerCall {
  readonly id: string;
  readonly argv: string[];
  readonly opts: Required<CliInvokeOptions>;
  readonly timer: NodeJS.Timeout;
  readonly resolve: (res: CliInvokeResult) => void;
}

// One-shot CLI subprocess fallback (used when HARNESS_SPI_MCP_WORKER=0 or on unexpected worker exit).
function invokeCliOneShot(
  argv: string[],
  { env = process.env, cwd = process.cwd(), timeoutMs = 30_000 }: CliInvokeOptions = {},
): Promise<CliInvokeResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (val: CliInvokeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const child = spawn(process.execPath, [CLI_ENTRY, ...argv], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish({ ok: false, error: `harness-spi CLI timed out after ${timeoutMs}ms`, cliArgv: argv });
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err: Error) => {
      finish({ ok: false, error: `Failed to execute harness-spi CLI: ${err.message}`, cliArgv: argv });
    });
    child.on('close', (code: number | null) => {
      const outTrim = stdout.trim();
      if (outTrim) {
        try {
          finish(JSON.parse(outTrim) as CliInvokeResult);
          return;
        } catch {
          // fall through to stderr / raw error
        }
      }
      const errTrim = stderr.trim();
      if (errTrim) {
        try {
          finish(JSON.parse(errTrim) as CliInvokeResult);
          return;
        } catch {
          finish({ ok: false, error: errTrim, exitCode: code, cliArgv: argv });
          return;
        }
      }
      finish({ ok: code === 0, exitCode: code, error: code === 0 ? undefined : `CLI exited with code ${code}`, cliArgv: argv });
    });
  });
}

// Once the CLI worker has accepted an invocation, the MCP layer cannot know
// whether a provider mutated state. Leave any retry to the caller.
function recoverCliRequest(argv: string[], opts: Required<CliInvokeOptions>): Promise<CliInvokeResult> {
  if ((argv[0] === 'invoke' || argv[0] === 'compare') && argv[1] === 'agent-messaging@1') {
    return Promise.resolve({ ok: false, error: 'Messaging worker exited with unknown outcome. Verify delivery before retrying.' });
  }
  return invokeCliOneShot(argv, opts);
}

class WarmCliWorker {
  readonly child: ChildProcessWithoutNullStreams;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly cliMtimeMs: number;
  readonly coreMtimeMs: number;
  readonly pending = new Map<string, PendingWorkerCall>();
  private readonly onEvict: (worker: WarmCliWorker) => void;
  private idleTimer: NodeJS.Timeout | null = null;
  private stdoutBuf = '';
  private closed = false;
  private draining = false;

  constructor(mtimes: TrackedCliMtimes, onEvict: (worker: WarmCliWorker) => void) {
    this.baseEnv = { ...process.env };
    this.cliMtimeMs = mtimes.cliMtimeMs;
    this.coreMtimeMs = mtimes.coreMtimeMs;
    this.onEvict = onEvict;

    this.child = spawn(process.execPath, [CLI_ENTRY, 'worker-stdio'], {
      cwd: PLUGIN_ROOT,
      env: this.baseEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });

    this.child.stdout.on('data', (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString('utf8');
      let nlIdx = this.stdoutBuf.indexOf('\n');
      while (nlIdx !== -1) {
        const line = this.stdoutBuf.slice(0, nlIdx).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
        if (line) this.handleStdoutLine(line);
        nlIdx = this.stdoutBuf.indexOf('\n');
      }
    });

    this.child.stderr.on('data', () => {
      // Drain stderr pipe so child never blocks on pipe buffer.
    });

    this.child.stdin.on('error', () => {
      this.handleUnexpectedExit();
    });

    this.child.on('error', () => {
      this.handleUnexpectedExit();
    });

    this.child.on('close', () => {
      this.handleUnexpectedExit();
    });

    this.syncLifecycleRefs();
  }

  isStale(mtimes: TrackedCliMtimes): boolean {
    return this.closed || this.cliMtimeMs !== mtimes.cliMtimeMs || this.coreMtimeMs !== mtimes.coreMtimeMs;
  }

  markDraining(): void {
    this.draining = true;
    if (this.pending.size === 0) {
      this.shutdown();
    }
  }

  dispatch(id: string, argv: string[], opts: Required<CliInvokeOptions>): Promise<CliInvokeResult> {
    if (this.closed) {
      return invokeCliOneShot(argv, opts);
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        this.onEvict(this);
        this.shutdown();
        resolve({ ok: false, error: `harness-spi CLI timed out after ${opts.timeoutMs}ms`, cliArgv: argv });
      }, opts.timeoutMs);

      this.pending.set(id, { id, argv, opts, timer, resolve });
      this.syncLifecycleRefs();

      const diff = computeEnvDiff(this.baseEnv, opts.env);
      const payload: WorkerWireRequest = {
        id,
        argv,
        cwd: opts.cwd,
        ...(diff.envDelta ? { envDelta: diff.envDelta } : {}),
        ...(diff.unsetEnv ? { unsetEnv: diff.unsetEnv } : {}),
      };

      try {
        this.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
      } catch {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
        }
        this.handleUnexpectedExit();
        void recoverCliRequest(argv, opts).then(resolve);
      }
    });
  }

  shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    setHandleRef(this.child, false);
    setHandleRef(this.child.stdin, false);
    setHandleRef(this.child.stdout, false);
    setHandleRef(this.child.stderr, false);

    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    try {
      this.child.kill('SIGTERM');
    } catch {
      // ignore
    }

    const remaining = [...this.pending.values()];
    this.pending.clear();
    for (const entry of remaining) {
      clearTimeout(entry.timer);
      void recoverCliRequest(entry.argv, entry.opts).then(entry.resolve);
    }
  }

  private handleStdoutLine(line: string): void {
    let parsed: WorkerWireResponse;
    try {
      parsed = JSON.parse(line) as WorkerWireResponse;
    } catch {
      return;
    }
    if (!parsed || typeof parsed.id !== 'string') return;
    const entry = this.pending.get(parsed.id);
    if (!entry) return;
    this.pending.delete(parsed.id);
    clearTimeout(entry.timer);
    this.syncLifecycleRefs();

    if (parsed.result && typeof parsed.result === 'object') {
      entry.resolve(parsed.result as CliInvokeResult);
    } else if (parsed.error) {
      entry.resolve({ ok: false, error: parsed.error, exitCode: parsed.exitCode, cliArgv: entry.argv });
    } else {
      entry.resolve({ ok: parsed.ok, exitCode: parsed.exitCode, cliArgv: entry.argv });
    }
  }

  private handleUnexpectedExit(): void {
    if (this.closed) return;
    this.closed = true;
    this.onEvict(this);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    setHandleRef(this.child, false);
    setHandleRef(this.child.stdin, false);
    setHandleRef(this.child.stdout, false);
    setHandleRef(this.child.stderr, false);

    const remaining = [...this.pending.values()];
    this.pending.clear();
    for (const entry of remaining) {
      clearTimeout(entry.timer);
      void recoverCliRequest(entry.argv, entry.opts).then(entry.resolve);
    }
  }

  private syncLifecycleRefs(): void {
    if (this.closed) {
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      return;
    }

    const hasPending = this.pending.size > 0;
    setHandleRef(this.child, hasPending);
    setHandleRef(this.child.stdin, hasPending);
    setHandleRef(this.child.stdout, hasPending);
    setHandleRef(this.child.stderr, hasPending);

    if (hasPending) {
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
    } else if (this.draining) {
      this.shutdown();
    } else {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => {
        this.onEvict(this);
        this.shutdown();
      }, WORKER_IDLE_TIMEOUT_MS);
      setHandleRef(this.idleTimer, false);
    }
  }
}

class McpCliWorkerPool {
  private activeWorker: WarmCliWorker | null = null;
  private seq = 0;

  execute(argv: string[], opts: Required<CliInvokeOptions>): Promise<CliInvokeResult> {
    const mtimes = readTrackedMtimes();
    if (this.activeWorker && this.activeWorker.isStale(mtimes)) {
      const old = this.activeWorker;
      this.activeWorker = null;
      old.markDraining();
    }
    if (!this.activeWorker) {
      this.activeWorker = new WarmCliWorker(mtimes, (evicted) => {
        if (this.activeWorker === evicted) {
          this.activeWorker = null;
        }
      });
    }
    this.seq += 1;
    const reqId = `w_${this.seq}`;
    return this.activeWorker.dispatch(reqId, argv, opts);
  }

  close(): void {
    if (this.activeWorker) {
      const current = this.activeWorker;
      this.activeWorker = null;
      current.shutdown();
    }
  }
}

const mcpCliWorkerPool = new McpCliWorkerPool();

export function closeMcpCliWorker(): void {
  mcpCliWorkerPool.close();
}

process.once('exit', () => {
  closeMcpCliWorker();
});

// Strict CLI subprocess executor backing 100% of MCP operations.
export function invokeCli(
  argv: string[],
  { env = process.env, cwd = process.cwd(), timeoutMs = 30_000 }: CliInvokeOptions = {},
): Promise<CliInvokeResult> {
  if (
    env.HARNESS_SPI_MCP_WORKER === '0' ||
    argv[0] === 'serve' ||
    argv[0] === 'mcp' ||
    argv[0] === 'worker-stdio'
  ) {
    return invokeCliOneShot(argv, { env, cwd, timeoutMs });
  }
  return mcpCliWorkerPool.execute(argv, { env, cwd, timeoutMs });
}

function buildTools(defaultCwd: string, env: NodeJS.ProcessEnv): McpToolDef[] {
  const run = (argv: string[]) => invokeCli(argv, { env, cwd: defaultCwd });

  return [
    // --- Studio & Discovery ---
    {
      name: 'spi_open_studio',
      title: 'Harness SPI Studio',
      description:
        'Open the interactive Harness SPI Visual Studio (Contract & Base-Object Explorer, Live IoC Graph Visualizer, Interactive Implementation-Swapping Playground, Visual Plugin Constructor, and TCK Runner). All arguments are optional.',
      _meta: STUDIO_PANE_UI,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tab: { type: 'string', enum: ['explorer', 'graph', 'playground', 'constructor', 'tck'], description: 'Initial Studio tab.' },
          contract: { type: 'string', description: 'Optional contract ID to focus.' },
          workspace: { type: 'string', description: 'Optional workspace path.' },
        },
      },
      handler: async (a) => {
        const provArgs = ['providers', 'list'];
        pushFlag(provArgs, 'workspace', a.workspace);
        const exArgs = ['explain'];
        const contractArg = optStrArg(a, 'contract');
        if (contractArg) exArgs.push(contractArg);
        pushFlag(exArgs, 'workspace', a.workspace);
        const [catalog, providers, explain] = await Promise.all([
          run(['catalog', 'discover']),
          run(provArgs),
          run(exArgs),
        ]);
        const catalogContracts = Array.isArray(catalog.contracts)
          ? (catalog.contracts as ReadonlyArray<{ readonly id?: string }>)
          : [];
        return {
          view: optStrArg(a, 'tab') || 'explorer',
          focusContract: contractArg || catalogContracts[0]?.id || 'harness-discovery@1',
          catalog,
          providers,
          explain,
        };
      },
    },
    {
      name: 'spi_catalog_discover',
      title: 'Discover Harness SPI Catalog',
      description:
        'Discover configured HTTP and/or local Harness SPI framework catalogs (/.well-known/harness-spi.json), listing available contracts, base objects, design patterns, and SHA-256 integrity status.',
      _meta: INLINE_UI,
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => ({
        view: 'explorer',
        catalog: await run(['catalog', 'discover']),
      }),
    },
    {
      name: 'spi_search',
      title: 'Search Harness SPI Framework',
      description:
        'AI-optimized hybrid semantic + faceted BM25 search across contracts, polyglot base objects, design patterns, schemas, templates, and TCK suites.',
      _meta: INLINE_UI,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          q: { type: 'string', description: 'Search query (e.g. "harness discovery", "policy guard pipeline", "python exec provider").' },
          kind: { type: 'string', enum: ['contract', 'base-object', 'pattern', 'schema', 'tck', 'template'] },
          cardinality: { type: 'string', enum: ['singleton', 'collection', 'pipeline', 'pubsub'] },
          transport: { type: 'string', enum: ['static', 'state', 'exec', 'ipc', 'hybrid', 'injected'] },
          lang: { type: 'string', enum: ['esm', 'ts', 'python', 'go', 'bash', 'json'] },
          feature: { type: 'string' },
          tag: { type: 'string' },
          trust: { type: 'string', enum: ['official', 'verified', 'community', 'local'] },
          status: { type: 'string', enum: ['stable', 'experimental', 'deprecated'] },
          namespace: { type: 'string', enum: ['core', 'org', 'domain', 'local'] },
          source_domain: { type: 'string' },
          offset: { type: 'integer' },
          max_tokens: { type: 'integer' },
          limit: { type: 'integer' },
        },
      },
      handler: async (a) => {
        const argv = ['search'];
        pushFlag(argv, 'q', a.q || '');
        pushFlag(argv, 'kind', a.kind);
        pushFlag(argv, 'cardinality', a.cardinality);
        pushFlag(argv, 'transport', a.transport);
        pushFlag(argv, 'lang', a.lang);
        pushFlag(argv, 'feature', a.feature);
        pushFlag(argv, 'tag', a.tag);
        pushFlag(argv, 'trust', a.trust);
        pushFlag(argv, 'status', a.status);
        pushFlag(argv, 'namespace', a.namespace);
        pushFlag(argv, 'source-domain', a.source_domain);
        pushFlag(argv, 'offset', a.offset);
        pushFlag(argv, 'max-tokens', a.max_tokens);
        pushFlag(argv, 'limit', a.limit);
        return { view: 'explorer', search: await run(argv) };
      },
    },

    // --- URI-Driven Contract Retrieval & Inspection ---
    {
      name: 'spi_contract_resolve',
      title: 'Resolve Contract URI',
      description:
        'Resolve any contract ID or URI (core, @org, reverse-DNS domain, local/*, spi://, https://, file://) to its authoritative local or remote contract, TCK, and versions URIs.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract'],
        properties: {
          contract: { type: 'string', description: 'Contract ID or URI (e.g. "harness-discovery@1", "acme.com/ticket@1", "local/draft@0.1", "https://...", "file://...").' },
          version: { type: 'string' },
          range: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['contract', 'resolve', strArg(a, 'contract')];
        pushFlag(argv, 'version', a.version);
        pushFlag(argv, 'range', a.range);
        return run(argv);
      },
    },
    {
      name: 'spi_contract_get',
      title: 'Get Harness SPI Contract',
      description:
        'Fetch a normative Harness SPI contract strictly from the authoritative local or remote location resolved by its contract URI. Supports channel IDs, domain/local namespaces, direct https:///file:// URIs, exact SemVer, or SemVer ranges.',
      _meta: INLINE_UI,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract'],
        properties: {
          contract: { type: 'string', description: 'Contract ID, versioned ref, or direct URI (https://, file://, spi://).' },
          version: { type: 'string', description: 'Optional exact immutable SemVer revision (e.g. "1.0.0").' },
          range: { type: 'string', description: 'Optional SemVer range to resolve highest compatible revision (e.g. "^1.0.0").' },
          fields: { type: 'string', description: 'Optional comma-separated field projection.' },
        },
      },
      handler: async (a) => {
        const contract = strArg(a, 'contract');
        const argv = ['contract', 'get', contract];
        pushFlag(argv, 'version', a.version);
        pushFlag(argv, 'range', a.range);
        pushFlag(argv, 'fields', a.fields);
        return { view: 'explorer', focusContract: contract, ...(await run(argv)) };
      },
    },
    {
      name: 'spi_contract_versions',
      title: 'List Contract SemVer Revisions',
      description:
        'List all published immutable SemVer revisions from the authoritative local or remote versions URI of a contract channel.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract'],
        properties: {
          contract: { type: 'string', description: 'Contract channel ID or URI.' },
        },
      },
      handler: async (a) => run(['contract', 'versions', strArg(a, 'contract')]),
    },

    // --- Framework Schemas, Patterns, Templates & Base Objects ---
    {
      name: 'spi_schemas_list',
      title: 'List SPI JSON Schemas',
      description: 'List all canonical Harness SPI JSON Schemas available in the framework catalog.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => run(['schemas', 'list']),
    },
    {
      name: 'spi_schemas_get',
      title: 'Get SPI JSON Schema',
      description: 'Fetch a canonical Harness SPI JSON Schema (provider-descriptor, bindings, workspace-bindings, capabilities, wire-envelope, event-envelope, subscription, suppression).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: { id: { type: 'string' } },
      },
      handler: async (a) => run(['schemas', 'get', strArg(a, 'id')]),
    },
    {
      name: 'spi_patterns_list',
      title: 'List SPI Pluggability Patterns',
      description: 'List all standard Harness SPI architectural pluggability patterns.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => run(['patterns', 'list']),
    },
    {
      name: 'spi_patterns_get',
      title: 'Get SPI Pluggability Pattern',
      description: 'Fetch detailed guidance for a Harness SPI pluggability pattern (singleton-di, collection-extension, pipeline-middleware, contract-pubsub, polyglot-ipc).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: { id: { type: 'string' } },
      },
      handler: async (a) => run(['patterns', 'get', strArg(a, 'id')]),
    },
    {
      name: 'spi_templates_list',
      title: 'List SPI Plugin Templates',
      description: 'List available plugin construction templates (provider, consumer, extension-contributor, pipeline-guard).',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => run(['templates', 'list']),
    },
    {
      name: 'spi_templates_get',
      title: 'Get SPI Plugin Template',
      description: 'Fetch a specific plugin construction template from the framework catalog.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: { id: { type: 'string' } },
      },
      handler: async (a) => run(['templates', 'get', strArg(a, 'id')]),
    },
    {
      name: 'spi_base_objects_list',
      title: 'List SPI Base Objects',
      description: 'List all canonical reusable polyglot base objects in the Harness SPI catalog.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => run(['base-objects', 'list']),
    },
    {
      name: 'spi_base_objects',
      title: 'Get Harness SPI Base Objects',
      description:
        'Fetch canonical reusable base objects (spi-container-lite, spi-container-full, singleton-consumer, singleton-provider, collection-extension, pipeline-middleware, event-pubsub, wire-codec) filtered by language.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', description: 'Base object ID.' },
          lang: { type: 'string', description: 'Optional language filter (esm, ts, python, go, bash, json).' },
          fields: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['base-objects', 'get', strArg(a, 'id')];
        pushFlag(argv, 'lang', a.lang);
        pushFlag(argv, 'fields', a.fields);
        return run(argv);
      },
    },
    {
      name: 'spi_construct_plan',
      title: 'Construct Plugin From Contract',
      description:
        'Synthesize a complete, contract-grounded plugin construction blueprint hydrated strictly from the contract URI + framework base objects.',
      _meta: INLINE_UI,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract'],
        properties: {
          contract: { type: 'string', description: 'Target contract channel, versioned ref, or URI.' },
          version: { type: 'string', description: 'Optional exact SemVer revision to pin.' },
          role: { type: 'string', enum: ['provider', 'consumer', 'extension-contributor', 'pipeline-guard'], description: 'Default "provider".' },
          plugin_name: { type: 'string' },
          provider_id: { type: 'string' },
          lang: { type: 'string', enum: ['esm', 'ts', 'python', 'go', 'bash', 'json'], description: 'Default "esm".' },
          transport: { type: 'string', enum: ['static', 'state', 'exec', 'ipc', 'hybrid'], description: 'Default "exec".' },
          features: { type: 'array', items: { type: 'string' } },
        },
      },
      handler: async (a) => {
        const argv = ['construct', 'plan', `--contract=${strArg(a, 'contract')}`];
        pushFlag(argv, 'version', a.version);
        pushFlag(argv, 'role', a.role);
        pushFlag(argv, 'plugin-name', a.plugin_name);
        pushFlag(argv, 'provider-id', a.provider_id);
        pushFlag(argv, 'lang', a.lang);
        pushFlag(argv, 'transport', a.transport);
        const features = strArrayArg(a, 'features');
        if (features && features.length > 0) pushFlag(argv, 'features', features.join(','));
        return { view: 'constructor', ...(await run(argv)) };
      },
    },
    {
      name: 'spi_codegen',
      title: 'Generate Polyglot Contract SDK & TCK',
      description:
        'Resolve any contract + TCK from its authoritative URI and generate strict zero-dep SDKs, validators, consumer ports, provider bases, mocks, and native TCK suites (TypeScript, Python 3.11+, Go 1.22+, or Tier-A CLI Bridge).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract', 'out'],
        properties: {
          contract: { type: 'string', description: 'Contract ID, versioned ref, local path, or URI.' },
          lang: { type: 'string', enum: ['ts', 'py', 'go', 'bridge'], description: 'Target language (default "ts").' },
          out: { type: 'string', description: 'Output directory path for generated SDK + TCK artifacts.' },
          version: { type: 'string', description: 'Optional exact SemVer revision.' },
          range: { type: 'string', description: 'Optional SemVer range.' },
          package_name: { type: 'string', description: 'Optional target package/module name.' },
          provider_id: { type: 'string', description: 'Optional SPI provider id for descriptor/capabilities fragments.' },
          plugin_name: { type: 'string', description: 'Optional plugin name for capabilities fragment.' },
          transport: { type: 'string', enum: ['exec', 'static', 'state', 'ipc', 'hybrid'] },
          spi: { type: 'boolean', description: 'Include SPI binding/descriptor/capabilities files (default true).' },
        },
      },
      handler: async (a) => {
        const argv = ['codegen', strArg(a, 'contract')];
        pushFlag(argv, 'lang', a.lang || 'ts');
        pushFlag(argv, 'out', a.out);
        pushFlag(argv, 'version', a.version);
        pushFlag(argv, 'range', a.range);
        pushFlag(argv, 'package-name', a.package_name);
        pushFlag(argv, 'provider-id', a.provider_id);
        pushFlag(argv, 'plugin-name', a.plugin_name);
        pushFlag(argv, 'transport', a.transport);
        if (a.spi === false) argv.push('--no-spi');
        return run(argv);
      },
    },

    // --- Comprehensive Validation Tools ---
    {
      name: 'spi_contract_validate',
      title: 'Validate SPI Contract & TCK',
      description:
        'Deep-validate any local or remote contract + companion TCK (resolved from its URI or path) for Option C channel/SemVer rules, JSON Schemas, feature consistency, security failMode, and TCK assertions.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['target'],
        properties: {
          target: { type: 'string', description: 'Local path, file:// URI, https:// URI, or contract channel ID.' },
          version: { type: 'string', description: 'Optional exact SemVer revision.' },
        },
      },
      handler: async (a) => {
        const argv = ['contract', 'validate', strArg(a, 'target')];
        pushFlag(argv, 'version', a.version);
        return run(argv);
      },
    },
    {
      name: 'spi_validate_descriptor',
      title: 'Validate Provider Descriptor',
      description:
        'Validate a provider descriptor (file or JSON object) against provider-descriptor.schema.json, security permissions, health, and the target contract fetched from its authoritative URI.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file: { type: 'string', description: 'Path to descriptor JSON file.' },
          descriptor: { type: 'object', description: 'Inline provider descriptor JSON object.' },
          check_contract: { type: 'boolean', description: 'Cross-check against resolved contract spec (default true).' },
        },
      },
      handler: async (a) => {
        const argv = ['validate', 'descriptor'];
        const file = optStrArg(a, 'file');
        if (file) argv.push(file);
        if (a.descriptor) pushFlag(argv, 'json-input', JSON.stringify(a.descriptor));
        if (a.check_contract === false) argv.push('--no-contract-check');
        return run(argv);
      },
    },
    {
      name: 'spi_validate_capabilities',
      title: 'Validate Plugin capabilities.json',
      description:
        'Validate a plugin capabilities.json manifest (or plugin directory) and cross-check every provides/consumes/subscribes entry against its authoritative URI-resolved contract.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Path to plugin directory or capabilities.json.' },
          check_contracts: { type: 'boolean', description: 'Cross-check all referenced contracts via URI resolution (default true).' },
        },
      },
      handler: async (a) => {
        const argv = ['validate', 'capabilities', strArg(a, 'path')];
        if (a.check_contracts === false) argv.push('--no-contract-check');
        return run(argv);
      },
    },
    {
      name: 'spi_validate_envelope',
      title: 'Validate Wire or Event Envelope',
      description:
        'Validate a Harness SPI wire request, wire response, or CloudEvents envelope against canonical schemas and the target contract operation/event schema resolved from its URI.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file: { type: 'string' },
          envelope: { type: 'object' },
          kind: { type: 'string', enum: ['auto', 'request', 'response', 'event'] },
          contract: { type: 'string', description: 'Optional contract ID or URI for response/payload schema validation.' },
          op: { type: 'string', description: 'Optional operation name when validating a response envelope.' },
        },
      },
      handler: async (a) => {
        const argv = ['validate', 'envelope'];
        const file = optStrArg(a, 'file');
        if (file) argv.push(file);
        if (a.envelope) pushFlag(argv, 'json-input', JSON.stringify(a.envelope));
        pushFlag(argv, 'kind', a.kind);
        pushFlag(argv, 'contract', a.contract);
        pushFlag(argv, 'op', a.op);
        return run(argv);
      },
    },
    {
      name: 'spi_validate_bindings',
      title: 'Validate SPI Bindings File',
      description:
        'Validate user ~/.config/harness-spi/bindings.json or workspace .harness-spi.json (enforcing untrusted-repo ID-only security and SemVer contractRange validity).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file: { type: 'string' },
          scope: { type: 'string', enum: ['auto', 'user', 'workspace'] },
          workspace: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['validate', 'bindings'];
        const file = optStrArg(a, 'file');
        if (file) argv.push(file);
        pushFlag(argv, 'scope', a.scope);
        pushFlag(argv, 'workspace', a.workspace);
        return run(argv);
      },
    },
    {
      name: 'spi_validate_plugin',
      title: 'Validate Whole Plugin Repository',
      description:
        'Run end-to-end Harness SPI framework validation on a plugin directory: capabilities.json, resolved contracts, .harness-spi.json, registered descriptors, and optional live pinned TCK.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dir'],
        properties: {
          dir: { type: 'string', description: 'Plugin repository directory path.' },
          run_tck: { type: 'boolean', description: 'Also execute live pinned TCK suites for registered providers.' },
        },
      },
      handler: async (a) => {
        const argv = ['validate', 'plugin', strArg(a, 'dir')];
        if (a.run_tck) argv.push('--run-tck');
        return run(argv);
      },
    },
    {
      name: 'spi_semver_check',
      title: 'Check Option C SemVer Compatibility',
      description:
        'Evaluate SemVer 2.0.0 validity, compatibility epoch (@<major> / @0.<minor>), range satisfaction (with prerelease safety), channel match, and version comparison.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['version'],
        properties: {
          version: { type: 'string' },
          range: { type: 'string' },
          channel: { type: 'string' },
          compare_to: { type: 'string' },
          ref: { type: 'string' },
          include_prerelease: { type: 'boolean' },
        },
      },
      handler: async (a) => {
        const argv = ['semver', 'check', strArg(a, 'version')];
        const range = optStrArg(a, 'range');
        if (range) argv.push(range);
        pushFlag(argv, 'channel', a.channel);
        pushFlag(argv, 'compare-to', a.compare_to);
        pushFlag(argv, 'ref', a.ref);
        if (a.include_prerelease) argv.push('--include-prerelease');
        return run(argv);
      },
    },

    // --- Local IoC Registry, Bindings, TCK & Config ---
    {
      name: 'spi_providers_list',
      title: 'List Live SPI Providers',
      description: 'Inspect all registered providers, contractVersion, transports, features, health, permissions, and bindings in ~/.config/harness-spi/.',
      _meta: INLINE_UI,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          contract: { type: 'string' },
          workspace: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['providers', 'list'];
        pushFlag(argv, 'contract', a.contract);
        pushFlag(argv, 'workspace', a.workspace);
        return { view: 'graph', providers: await run(argv) };
      },
    },
    {
      name: 'spi_plugin_sync',
      title: 'Sync Plugin Providers from capabilities.json',
      description:
        'Declaratively synchronize all runnable providers declared in a plugin directory capabilities.json into ~/.config/harness-spi/, skipping informational-only entries and optionally pruning removed providers.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dir: { type: 'string', description: 'Optional plugin directory path containing capabilities.json (defaults to current workspace).' },
          prune: { type: 'boolean', description: 'Unregister previously synced providers for this plugin that are no longer in capabilities.json.' },
          dry_run: { type: 'boolean', description: 'Preview descriptors to sync and prune without mutating ~/.config/harness-spi/.' },
        },
      },
      handler: async (a) => {
        const argv = ['providers', 'sync-plugin'];
        const dir = optStrArg(a, 'dir');
        if (dir) argv.push(dir);
        if (a.prune) argv.push('--prune');
        if (a.dry_run) argv.push('--dry-run');
        return run(argv);
      },
    },
    {
      name: 'spi_explain',
      title: 'Explain IoC Resolution',
      description: 'Show and visualize the 6-tier Harness SPI IoC resolution trace explaining which provider won and why every candidate was selected or skipped.',
      _meta: INLINE_UI,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          contract: { type: 'string' },
          contract_range: { type: 'string', description: 'Optional SemVer range constraint (e.g. "^1.1.0", "~0.2.1").' },
          include_prerelease: { type: 'boolean' },
          cardinality: { type: 'string', enum: ['singleton', 'collection', 'pipeline'] },
          lockfile_mode: { type: 'string', enum: ['off', 'warn', 'strict'] },
          lockfile_path: { type: 'string' },
          workspace: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['explain'];
        const contract = optStrArg(a, 'contract');
        if (contract) argv.push(contract);
        pushFlag(argv, 'range', a.contract_range);
        if (a.include_prerelease) argv.push('--include-prerelease');
        pushFlag(argv, 'cardinality', a.cardinality);
        pushFlag(argv, 'lockfile-mode', a.lockfile_mode);
        pushFlag(argv, 'lockfile', a.lockfile_path);
        pushFlag(argv, 'workspace', a.workspace);
        return { view: 'graph', explain: await run(argv) };
      },
    },
    {
      name: 'spi_bind',
      title: 'Bind SPI Contract Provider',
      description: 'Pin, constrain by SemVer range, reorder, or disable providers in user bindings (~/.config/harness-spi/bindings.json) or ID-only workspace bindings (.harness-spi.json).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract'],
        properties: {
          contract: { type: 'string' },
          provider: { type: 'string', description: 'Provider ID, "builtin", "disabled", or "auto" to unpin.' },
          contract_range: { type: 'string', description: 'Optional SemVer range constraint (e.g. "^1.1.0") or "auto" to clear.' },
          order: { type: 'array', items: { type: 'string' } },
          disabled: { type: 'array', items: { type: 'string' } },
          scope: { type: 'string', enum: ['user', 'workspace'] },
          workspace: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['bind', strArg(a, 'contract')];
        const provider = optStrArg(a, 'provider');
        if (provider) argv.push(provider);
        pushFlag(argv, 'range', a.contract_range);
        const order = strArrayArg(a, 'order');
        if (order) pushFlag(argv, 'order', order.join(','));
        const disabled = strArrayArg(a, 'disabled');
        if (disabled) pushFlag(argv, 'disabled', disabled.join(','));
        pushFlag(argv, 'scope', a.scope);
        pushFlag(argv, 'workspace', a.workspace);
        return run(argv);
      },
    },
    {
      name: 'spi_invoke',
      title: 'Invoke SPI Contract Operation',
      description:
        'Execute a contract operation with JSON input against any swapped provider implementation (specific provider ID, "auto" 6-tier DI winner, or "inline-mock") without mutating bindings, returning live output, latency, and authoritative Contract URI schema validation.',
      _meta: INLINE_UI,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract', 'op'],
        properties: {
          contract: { type: 'string', description: 'Contract ID, versioned ref, or URI.' },
          op: { type: 'string', description: 'Contract operation name (e.g. "detect", "evaluate-command").' },
          provider: { type: 'string', description: 'Target provider ID to swap to, "auto" (6-tier DI), or "inline-mock".' },
          params: { type: 'object', description: 'JSON input params object passed to the operation.' },
          mock_result: { description: 'Optional inline static JSON output when provider is "inline-mock".' },
          cardinality: { type: 'string', enum: ['singleton', 'collection', 'pipeline'] },
          contract_range: { type: 'string' },
          policy: { type: 'string' },
          fail_mode: { type: 'string', enum: ['fail-open', 'fail-closed'] },
          validate_output: { type: 'boolean', description: 'Validate input/output against resolved contract schemas (default true).' },
          lockfile_mode: { type: 'string', enum: ['off', 'warn', 'strict'] },
          lockfile_path: { type: 'string' },
          workspace: { type: 'string' },
        },
      },
      handler: async (a) => {
        const contract = strArg(a, 'contract');
        const argv = ['invoke', contract, strArg(a, 'op')];
        pushFlag(argv, 'provider', a.provider);
        if (a.params !== undefined) pushFlag(argv, 'params', JSON.stringify(a.params));
        if (a.mock_result !== undefined) pushFlag(argv, 'mock-json', JSON.stringify(a.mock_result));
        pushFlag(argv, 'cardinality', a.cardinality);
        pushFlag(argv, 'range', a.contract_range);
        pushFlag(argv, 'policy', a.policy);
        pushFlag(argv, 'fail-mode', a.fail_mode);
        if (a.validate_output === false) argv.push('--no-validate-output');
        pushFlag(argv, 'lockfile-mode', a.lockfile_mode);
        pushFlag(argv, 'lockfile', a.lockfile_path);
        pushFlag(argv, 'workspace', a.workspace);
        const res = await run(argv);
        return { view: 'playground', focusContract: (typeof res.contract === 'string' && res.contract) || contract, invocation: res, ok: res.ok };
      },
    },
    {
      name: 'spi_compare_providers',
      title: 'Compare Swapped SPI Implementations',
      description:
        'Execute the exact same contract operation and JSON input across multiple swapped provider implementations side-by-side, reporting outputs, latency, output schema validation, and key-by-key diffs against the baseline.',
      _meta: INLINE_UI,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract', 'op'],
        properties: {
          contract: { type: 'string', description: 'Contract ID, versioned ref, or URI.' },
          op: { type: 'string', description: 'Contract operation name.' },
          providers: { type: 'array', items: { type: 'string' }, description: 'Optional provider IDs to compare (defaults to all registered providers for the contract).' },
          params: { type: 'object', description: 'JSON input params object passed identically to every swapped implementation.' },
          mock_result: { description: 'Optional inline static JSON mock included as an additional swapped candidate ("inline-mock").' },
          contract_range: { type: 'string' },
          validate_output: { type: 'boolean' },
          workspace: { type: 'string' },
        },
      },
      handler: async (a) => {
        const contract = strArg(a, 'contract');
        const argv = ['compare', contract, strArg(a, 'op')];
        const providers = strArrayArg(a, 'providers');
        if (providers && providers.length > 0) pushFlag(argv, 'providers', providers.join(','));
        if (a.params !== undefined) pushFlag(argv, 'params', JSON.stringify(a.params));
        if (a.mock_result !== undefined) pushFlag(argv, 'mock-json', JSON.stringify(a.mock_result));
        pushFlag(argv, 'range', a.contract_range);
        if (a.validate_output === false) argv.push('--no-validate-output');
        pushFlag(argv, 'workspace', a.workspace);
        const res = await run(argv);
        return { view: 'playground', focusContract: (typeof res.contract === 'string' && res.contract) || contract, comparison: res, ok: res.ok };
      },
    },
    {
      name: 'spi_tck_verify',
      title: 'Verify Provider Against TCK',
      description: 'Fetch the exact version-pinned conformance suite (tck.json) from the contract URI and execute all assertions against a registered provider or descriptor file.',
      _meta: INLINE_UI,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract'],
        properties: {
          contract: { type: 'string' },
          provider: { type: 'string' },
          contract_version: { type: 'string', description: 'Optional exact SemVer TCK revision override.' },
          descriptor_path: { type: 'string' },
          strict_negative: { type: 'boolean', description: 'Fail on optional negative checks when not satisfied.' },
          run_composition: { type: 'boolean', description: 'Execute compositionChecks (default true).' },
          workspace: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['verify', strArg(a, 'contract')];
        const provider = optStrArg(a, 'provider');
        if (provider) argv.push(provider);
        pushFlag(argv, 'contract-version', a.contract_version);
        pushFlag(argv, 'descriptor', a.descriptor_path);
        if (a.strict_negative) argv.push('--strict-negative');
        if (a.run_composition === false) argv.push('--no-composition');
        pushFlag(argv, 'workspace', a.workspace);
        return { view: 'tck', tck: await run(argv) };
      },
    },
    {
      name: 'spi_doctor',
      title: 'Harness SPI Registry Doctor',
      description: 'Audit permissions (0700/0600), stale provider descriptors, IPC sockets, and URI/catalog cache health.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { prune: { type: 'boolean' } },
      },
      handler: async (a) => {
        const argv = ['doctor'];
        if (a.prune) argv.push('--prune');
        return run(argv);
      },
    },
    {
      name: 'spi_config_get',
      title: 'Get Harness SPI Config',
      description: 'Read ~/.config/harness-spi/config.json (configured catalogs, domain resolvers, catalogMode, timeouts).',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => run(['config', 'get']),
    },
    {
      name: 'spi_config_catalog_add',
      title: 'Add Custom Catalog or Domain Mirror',
      description: 'Register an HTTPS or local file:// catalog or domain-specific mirror in ~/.config/harness-spi/config.json.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'source'],
        properties: {
          id: { type: 'string' },
          source: { type: 'string', description: 'HTTPS /.well-known/harness-spi.json URL or file:// mirror URI.' },
          priority: { type: 'integer' },
          domains: { type: 'array', items: { type: 'string' } },
          scopes: { type: 'array', items: { type: 'string' }, description: 'Optional contract scope prefixes (e.g. ["@acme/*"]).' },
          auth_token_env: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['config', 'catalog-add', `--id=${strArg(a, 'id')}`, `--source=${strArg(a, 'source')}`];
        pushFlag(argv, 'priority', a.priority);
        const domains = strArrayArg(a, 'domains');
        if (domains && domains.length > 0) pushFlag(argv, 'domains', domains.join(','));
        const scopes = strArrayArg(a, 'scopes');
        if (scopes && scopes.length > 0) pushFlag(argv, 'scopes', scopes.join(','));
        pushFlag(argv, 'auth-token-env', a.auth_token_env);
        return run(argv);
      },
    },
    {
      name: 'spi_config_cache_clear',
      title: 'Clear SPI Catalog & URI Cache',
      description: 'Clear cached catalog and contract URI artifacts under ~/.config/harness-spi/cache/.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => run(['config', 'cache-clear']),
    },

    // --- Contract Authoring, Local Draft Install, Publishing & Federation ---
    {
      name: 'spi_contract_init',
      title: 'Scaffold Custom SPI Contract',
      description: 'Initialize a new custom Harness SPI contract (core, @org/name@1, domain/name@0.1, or local/name@0.1) with contract.json, companion tck.json, and README.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract'],
        properties: {
          contract: { type: 'string', description: 'Contract channel ID (e.g. "@acme/ticket-context@1", "acme.com/memory@0.1", "local/draft@0.1").' },
          version: { type: 'string', description: 'Optional explicit SemVer version matching the channel epoch.' },
          name: { type: 'string' },
          cardinality: { type: 'string', enum: ['singleton', 'collection', 'pipeline'] },
          fail_mode: { type: 'string', enum: ['fail-open', 'fail-closed'] },
          summary: { type: 'string' },
          dir: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['contract', 'init', strArg(a, 'contract')];
        pushFlag(argv, 'version', a.version);
        pushFlag(argv, 'name', a.name);
        pushFlag(argv, 'cardinality', a.cardinality);
        pushFlag(argv, 'fail-mode', a.fail_mode);
        pushFlag(argv, 'summary', a.summary);
        pushFlag(argv, 'dir', a.dir);
        return run(argv);
      },
    },
    {
      name: 'spi_contract_lint',
      title: 'Lint Custom SPI Contract',
      description: 'Lint a contract directory, file, or URI against Harness SPI namespace, SemVer, schema, security fail-mode, and TCK coverage rules.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: { path: { type: 'string' } },
      },
      handler: async (a) => run(['contract', 'lint', strArg(a, 'path')]),
    },
    {
      name: 'spi_contract_install_local',
      title: 'Install Local Draft Contract',
      description: 'Install a local/* draft contract and companion TCK into ~/.config/harness-spi/local-contracts/ (or workspace .harness-spi/contracts/) for local URI resolution.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dir'],
        properties: {
          dir: { type: 'string' },
          scope: { type: 'string', enum: ['user', 'workspace'] },
          workspace: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['contract', 'install-local', strArg(a, 'dir')];
        pushFlag(argv, 'scope', a.scope);
        pushFlag(argv, 'workspace', a.workspace);
        return run(argv);
      },
    },
    {
      name: 'spi_contract_diff',
      title: 'SemVer Compatibility Diff',
      description: 'Run automated breaking-change detection between an existing contract (local file, contract ID, or remote URI) and a new draft contract.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['old_path', 'new_path'],
        properties: {
          old_path: { type: 'string', description: 'Path, contract ID, or URI of the baseline contract.' },
          new_path: { type: 'string', description: 'Path, contract ID, or URI of the candidate contract.' },
        },
      },
      handler: async (a) => run(['contract', 'diff', strArg(a, 'old_path'), strArg(a, 'new_path')]),
    },
    {
      name: 'spi_contract_publish',
      title: 'Publish Contract to Registry',
      description: 'Lint, SemVer-verify, and publish a community/org/domain contract revision to the Harness SPI Registry (defaults to https://harness-spi.helms.ai).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dir'],
        properties: {
          dir: { type: 'string' },
          registry: { type: 'string' },
          token_env: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['contract', 'publish', strArg(a, 'dir')];
        pushFlag(argv, 'registry', a.registry);
        pushFlag(argv, 'token-env', a.token_env);
        return run(argv);
      },
    },
    {
      name: 'spi_federate_register',
      title: 'Register Federated Catalog Domain',
      description: 'Register and verify a self-hosted /.well-known/harness-spi.json domain with the central Harness SPI federated search index.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['url'],
        properties: {
          url: { type: 'string', description: 'HTTPS URL to /.well-known/harness-spi.json.' },
          registry: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['federate', 'register', strArg(a, 'url')];
        pushFlag(argv, 'registry', a.registry);
        return run(argv);
      },
    },
    {
      name: 'spi_feed',
      title: 'Harness SPI Registry Feed',
      description: 'Fetch the live What’s New changelog feed (/v0.1/feed.json) of newly added and updated Core, Community, and Federated contracts.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { registry: { type: 'string' } },
      },
      handler: async (a) => {
        const argv = ['feed'];
        pushFlag(argv, 'registry', a.registry);
        return run(argv);
      },
    },
    {
      name: 'spi_registry_init',
      title: 'Initialize Self-Hosted Registry',
      description: 'Scaffold a self-hosted Harness SPI registry directory (registry.json, sample domain contract/TCK, providers, README).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['domain'],
        properties: {
          domain: { type: 'string' },
          dir: { type: 'string' },
          registry_id: { type: 'string' },
          name: { type: 'string' },
          base_url: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['registry', 'init', '--domain', strArg(a, 'domain')];
        pushFlag(argv, 'dir', a.dir);
        pushFlag(argv, 'registry-id', a.registry_id);
        pushFlag(argv, 'name', a.name);
        pushFlag(argv, 'base-url', a.base_url);
        return run(argv);
      },
    },
    {
      name: 'spi_registry_build',
      title: 'Build Static Self-Hosted Registry',
      description: 'Compile contracts/** and providers/** into a spec-compliant static registry with versions.json, BM25 search-index.json, integrity.json, and optional Ed25519 signature.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dir: { type: 'string' },
          out: { type: 'string' },
          domain: { type: 'string' },
          sign: { type: 'boolean' },
          sign_key: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['registry', 'build'];
        if (optStrArg(a, 'dir')) argv.push(strArg(a, 'dir'));
        pushFlag(argv, 'out', a.out);
        pushFlag(argv, 'domain', a.domain);
        if (a.sign) argv.push('--sign');
        pushFlag(argv, 'sign-key', a.sign_key);
        return run(argv);
      },
    },
    {
      name: 'spi_registry_validate',
      title: 'Validate Static Registry Output',
      description: 'Verify /.well-known/harness-spi.json, contract/TCK/versions artifacts, SHA-256 integrity.json, and Ed25519 signature if present.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dir'],
        properties: { dir: { type: 'string' } },
      },
      handler: async (a) => run(['registry', 'validate', strArg(a, 'dir')]),
    },
    {
      name: 'spi_registry_export_worker',
      title: 'Export Cloudflare Worker Registry Template',
      description: 'Scaffold a standalone Cloudflare Worker + D1 + R2 self-hosted Harness SPI registry template ready for wrangler deploy.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['out'],
        properties: {
          out: { type: 'string' },
          domain: { type: 'string' },
          registry_id: { type: 'string' },
          name: { type: 'string' },
          base_url: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['registry', 'export-worker', '--out', strArg(a, 'out')];
        pushFlag(argv, 'domain', a.domain);
        pushFlag(argv, 'registry-id', a.registry_id);
        pushFlag(argv, 'name', a.name);
        pushFlag(argv, 'base-url', a.base_url);
        return run(argv);
      },
    },
    {
      name: 'spi_contract_deprecate',
      title: 'Deprecate Published Contract',
      description: 'Mark a published contract deprecated on the registry with a reason and optional replacement contract ID.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract', 'reason'],
        properties: {
          contract: { type: 'string' },
          reason: { type: 'string' },
          replacement: { type: 'string' },
          registry: { type: 'string' },
          token_env: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['contract', 'deprecate', strArg(a, 'contract'), '--reason', strArg(a, 'reason')];
        pushFlag(argv, 'replacement', a.replacement);
        pushFlag(argv, 'registry', a.registry);
        pushFlag(argv, 'token-env', a.token_env);
        return run(argv);
      },
    },
    {
      name: 'spi_contract_yank',
      title: 'Yank Contract SemVer Revision',
      description: 'Yank an immutable contract SemVer revision on the registry and recompute the floating latest alias.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract', 'version'],
        properties: {
          contract: { type: 'string' },
          version: { type: 'string' },
          reason: { type: 'string' },
          registry: { type: 'string' },
          token_env: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['contract', 'yank', strArg(a, 'contract'), strArg(a, 'version')];
        pushFlag(argv, 'reason', a.reason);
        pushFlag(argv, 'registry', a.registry);
        pushFlag(argv, 'token-env', a.token_env);
        return run(argv);
      },
    },
    {
      name: 'spi_federate_unregister',
      title: 'Unregister Federated Domain',
      description: 'Remove a federated domain from the central index and prune all its cached contracts, TCKs, revisions, and search vectors.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['domain'],
        properties: {
          domain: { type: 'string' },
          registry: { type: 'string' },
          token_env: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['federate', 'unregister', strArg(a, 'domain')];
        pushFlag(argv, 'registry', a.registry);
        pushFlag(argv, 'token-env', a.token_env);
        return run(argv);
      },
    },
    {
      name: 'spi_federate_sync',
      title: 'Trigger Federated Domain Sync',
      description: 'Trigger an immediate on-demand re-sync of a registered federated domain.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['domain'],
        properties: {
          domain: { type: 'string' },
          registry: { type: 'string' },
          token_env: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['federate', 'sync', strArg(a, 'domain')];
        pushFlag(argv, 'registry', a.registry);
        pushFlag(argv, 'token-env', a.token_env);
        return run(argv);
      },
    },
    {
      name: 'spi_auth_register',
      title: 'Register Registry Publisher',
      description: 'Register a publisher handle via GitHub token or GitHub Actions OIDC JWT and store the issued token securely.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['handle'],
        properties: {
          handle: { type: 'string' },
          github_token_env: { type: 'string' },
          oidc_jwt: { type: 'string' },
          registry: { type: 'string' },
          no_save: { type: 'boolean' },
        },
      },
      handler: async (a) => {
        const argv = ['auth', 'register', strArg(a, 'handle')];
        pushFlag(argv, 'github-token-env', a.github_token_env);
        pushFlag(argv, 'oidc-jwt', a.oidc_jwt);
        pushFlag(argv, 'registry', a.registry);
        if (a.no_save) argv.push('--no-save');
        return run(argv);
      },
    },
    {
      name: 'spi_auth_domain_challenge',
      title: 'Request Domain Ownership Challenge',
      description: 'Request a .well-known or DNS TXT verification challenge to claim a domain namespace on the registry.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['domain'],
        properties: {
          domain: { type: 'string' },
          method: { type: 'string', enum: ['well-known', 'dns-txt'] },
          registry: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['auth', 'domain-challenge', strArg(a, 'domain')];
        pushFlag(argv, 'method', a.method);
        pushFlag(argv, 'registry', a.registry);
        return run(argv);
      },
    },
    {
      name: 'spi_auth_domain_verify',
      title: 'Verify Domain Ownership Challenge',
      description: 'Verify a pending domain ownership challenge via HTTPS .well-known or Cloudflare DoH DNS TXT lookup.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['domain'],
        properties: {
          domain: { type: 'string' },
          challenge_id: { type: 'string' },
          method: { type: 'string', enum: ['well-known', 'dns-txt'] },
          registry: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['auth', 'domain-verify', strArg(a, 'domain')];
        pushFlag(argv, 'challenge-id', a.challenge_id);
        pushFlag(argv, 'method', a.method);
        pushFlag(argv, 'registry', a.registry);
        return run(argv);
      },
    },
    {
      name: 'spi_auth_tokens',
      title: 'Manage Publisher API Tokens',
      description: 'List, create, or revoke scoped publisher API tokens on the registry.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['list', 'create', 'revoke'] },
          label: { type: 'string' },
          scopes: { type: 'array', items: { type: 'string' } },
          expires_in_days: { type: 'integer' },
          token_id: { type: 'string' },
          registry: { type: 'string' },
        },
      },
      handler: async (a) => {
        const action = strArg(a, 'action');
        if (action === 'create') {
          const argv = ['auth', 'token-create'];
          pushFlag(argv, 'label', a.label);
          const scopes = strArrayArg(a, 'scopes');
          if (scopes && scopes.length > 0) pushFlag(argv, 'scopes', scopes.join(','));
          pushFlag(argv, 'expires-in-days', a.expires_in_days);
          pushFlag(argv, 'registry', a.registry);
          return run(argv);
        }
        if (action === 'revoke') {
          const argv = ['auth', 'token-revoke', strArg(a, 'token_id')];
          pushFlag(argv, 'registry', a.registry);
          return run(argv);
        }
        const argv = ['auth', 'token-list'];
        pushFlag(argv, 'registry', a.registry);
        return run(argv);
      },
    },
    {
      name: 'spi_providers_directory',
      title: 'Browse Registry Provider Directory',
      description: 'Query published provider implementations and TCK conformance attestations from configured catalogs or registry.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          contract: { type: 'string' },
          trust: { type: 'string' },
          provider_id: { type: 'string' },
          tck_passed: { type: 'boolean' },
          registry: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['providers', 'directory'];
        pushFlag(argv, 'contract', a.contract);
        pushFlag(argv, 'trust', a.trust);
        pushFlag(argv, 'provider-id', a.provider_id);
        if (a.tck_passed) argv.push('--tck-passed');
        pushFlag(argv, 'registry', a.registry);
        return run(argv);
      },
    },
    {
      name: 'spi_providers_attest',
      title: 'Publish Provider TCK Attestation',
      description: 'Submit a signed/authenticated provider TCK conformance attestation record to the registry directory.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['provider_id', 'contract_id', 'contract_version'],
        properties: {
          provider_id: { type: 'string' },
          contract_id: { type: 'string' },
          contract_version: { type: 'string' },
          plugin_name: { type: 'string' },
          plugin_version: { type: 'string' },
          repository_url: { type: 'string' },
          marketplace: { type: 'string' },
          tck_passed: { type: 'boolean' },
          checks_passed: { type: 'integer' },
          checks_total: { type: 'integer' },
          tck_sha256: { type: 'string' },
          summary: { type: 'string' },
          registry: { type: 'string' },
          token_env: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = [
          'providers',
          'attest',
          '--provider-id',
          strArg(a, 'provider_id'),
          '--contract-id',
          strArg(a, 'contract_id'),
          '--contract-version',
          strArg(a, 'contract_version'),
        ];
        pushFlag(argv, 'plugin-name', a.plugin_name);
        pushFlag(argv, 'plugin-version', a.plugin_version);
        pushFlag(argv, 'repository-url', a.repository_url);
        pushFlag(argv, 'marketplace', a.marketplace);
        if (a.tck_passed !== false) argv.push('--tck-passed');
        pushFlag(argv, 'checks-passed', a.checks_passed);
        pushFlag(argv, 'checks-total', a.checks_total);
        pushFlag(argv, 'tck-sha256', a.tck_sha256);
        pushFlag(argv, 'summary', a.summary);
        pushFlag(argv, 'registry', a.registry);
        pushFlag(argv, 'token-env', a.token_env);
        return run(argv);
      },
    },
    {
      name: 'spi_lock_generate',
      title: 'Generate Workspace Contract Lockfile',
      description: 'Resolve workspace contract dependencies and write deterministic SHA-256 pinned harness-spi.lock.json.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          contracts: { type: 'array', items: { type: 'string' } },
          include_providers: { type: 'boolean', description: 'Record registered provider contract versions and local entrypoint SHA-256 digests.' },
          workspace: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['lock', 'generate'];
        const contracts = strArrayArg(a, 'contracts');
        if (contracts && contracts.length > 0) pushFlag(argv, 'contracts', contracts.join(','));
        if (a.include_providers) argv.push('--include-providers');
        pushFlag(argv, 'workspace', a.workspace);
        return run(argv);
      },
    },
    {
      name: 'spi_lock_verify',
      title: 'Verify Workspace Contract Lockfile',
      description: 'Verify SHA-256 digests in harness-spi.lock.json against resolved/cached contract and TCK artifacts.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { workspace: { type: 'string' } },
      },
      handler: async (a) => {
        const argv = ['lock', 'verify'];
        pushFlag(argv, 'workspace', a.workspace);
        return run(argv);
      },
    },

    // --- App-Only Tools (visibility: ["app"]) ---
    {
      name: 'spi_app_state',
      description: 'App-only state hydration for Harness SPI Studio.',
      _meta: APP_ONLY_META,
      inputSchema: { type: 'object', additionalProperties: false, properties: { contract: { type: 'string' } } },
      handler: async (a) => {
        const exArgs = ['explain'];
        const contract = optStrArg(a, 'contract');
        if (contract) exArgs.push(contract);
        const [catalog, providers, explain] = await Promise.all([
          run(['catalog', 'discover']),
          run(['providers', 'list']),
          run(exArgs),
        ]);
        return { ok: true, catalog, providers, explain };
      },
    },
    {
      name: 'spi_app_save_binding',
      description: 'App-only eager persistence for DI bindings from Harness SPI Studio.',
      _meta: APP_ONLY_META,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract'],
        properties: {
          contract: { type: 'string' },
          provider: { type: 'string' },
          contract_range: { type: 'string' },
          order: { type: 'array', items: { type: 'string' } },
          disabled: { type: 'array', items: { type: 'string' } },
          scope: { type: 'string', enum: ['user', 'workspace'] },
        },
      },
      handler: async (a) => {
        const argv = ['bind', strArg(a, 'contract')];
        const provider = optStrArg(a, 'provider');
        if (provider) argv.push(provider);
        pushFlag(argv, 'range', a.contract_range);
        const order = strArrayArg(a, 'order');
        if (order) pushFlag(argv, 'order', order.join(','));
        const disabled = strArrayArg(a, 'disabled');
        if (disabled) pushFlag(argv, 'disabled', disabled.join(','));
        pushFlag(argv, 'scope', a.scope);
        return run(argv);
      },
    },
    {
      name: 'spi_app_event_test',
      description: 'App-only synthetic contract event dispatch test.',
      _meta: APP_ONLY_META,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['contract'],
        properties: {
          contract: { type: 'string' },
          type: { type: 'string' },
          subject: { type: 'string' },
        },
      },
      handler: async (a) => {
        const argv = ['events', 'test', strArg(a, 'contract')];
        pushFlag(argv, 'type', a.type);
        pushFlag(argv, 'subject', a.subject);
        return run(argv);
      },
    },
  ];
}

export async function handleRpc(
  request: JsonRpcRequest | null | undefined,
  { defaultCwd = process.cwd(), env = process.env }: HandleRpcOptions = {},
): Promise<JsonRpcResponse | null> {
  const { method, id, params = {} } = request ?? {};
  if (id === undefined) return null;

  const ok = (result: McpRpcResultPayload): JsonRpcResponse => ({ jsonrpc: '2.0', id, result });
  const err = (code: number, message: string): JsonRpcResponse => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (request?.jsonrpc !== '2.0') return err(-32600, 'Invalid JSON-RPC request');

  if (method === 'initialize') {
    const reqProto = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    const version = (PROTOCOL_VERSIONS as readonly string[]).includes(reqProto) ? reqProto : PROTOCOL_VERSIONS[0];
    return ok({
      protocolVersion: version,
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: plugin.name, version: plugin.version },
    });
  }

  if (method === 'ping') return ok({});

  if (method === 'resources/list') {
    return ok({
      resources: [
        {
          uri: STUDIO_RESOURCE_URI,
          name: 'Harness SPI Studio',
          description:
            'Interactive SEP-1865 MCP App for exploring contracts & base objects, visualizing IoC graphs, constructing plugins, and running TCK verification.',
          mimeType: MCP_APP_MIME,
          _meta: { ui: { prefersBorder: false } },
        },
        {
          uri: 'spi://catalog/discovery',
          name: 'Harness SPI Framework Catalog Summary',
          description: 'Live HTTP/local Harness SPI catalog contracts, base objects, and design patterns (fetched via CLI).',
          mimeType: 'application/json',
        },
        {
          uri: 'spi://registry/providers',
          name: 'Local Harness SPI Provider Registry',
          description: 'Live providers and DI bindings registered under ~/.config/harness-spi/ (fetched via CLI).',
          mimeType: 'application/json',
        },
      ],
    });
  }

  if (method === 'resources/templates/list') {
    return ok({
      resourceTemplates: [
        { uriTemplate: 'spi://catalog/contracts/{id}', name: 'Contract Specification', mimeType: 'application/json' },
        { uriTemplate: 'spi://catalog/base-objects/{id}', name: 'Base Object', mimeType: 'application/json' },
        { uriTemplate: 'spi://catalog/schemas/{id}', name: 'JSON Schema', mimeType: 'application/json' },
      ],
    });
  }

  if (method === 'resources/read') {
    const uri = String(params.uri || '');
    if (uri === STUDIO_RESOURCE_URI) {
      return ok({
        contents: [
          {
            uri: STUDIO_RESOURCE_URI,
            mimeType: MCP_APP_MIME,
            text: loadStudioHtml(env),
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
    }
    if (uri === 'spi://catalog/discovery') {
      const data = await invokeCli(['catalog', 'discover'], { env, cwd: defaultCwd });
      return ok({ contents: [{ uri, mimeType: 'application/json', text: `${JSON.stringify(data, null, 2)}\n` }] });
    }
    if (uri === 'spi://registry/providers') {
      const data = await invokeCli(['providers', 'list'], { env, cwd: defaultCwd });
      return ok({ contents: [{ uri, mimeType: 'application/json', text: `${JSON.stringify(data, null, 2)}\n` }] });
    }
    if (uri.startsWith('spi://catalog/contracts/')) {
      const cid = uri.slice('spi://catalog/contracts/'.length);
      const data = await invokeCli(['contract', 'get', cid], { env, cwd: defaultCwd });
      return ok({ contents: [{ uri, mimeType: 'application/json', text: `${JSON.stringify(data, null, 2)}\n` }] });
    }
    if (uri.startsWith('spi://catalog/base-objects/')) {
      const bid = uri.slice('spi://catalog/base-objects/'.length);
      const data = await invokeCli(['base-objects', 'get', bid], { env, cwd: defaultCwd });
      return ok({ contents: [{ uri, mimeType: 'application/json', text: `${JSON.stringify(data, null, 2)}\n` }] });
    }
    if (uri.startsWith('spi://catalog/schemas/')) {
      const sid = uri.slice('spi://catalog/schemas/'.length);
      const data = await invokeCli(['schemas', 'get', sid], { env, cwd: defaultCwd });
      return ok({ contents: [{ uri, mimeType: 'application/json', text: `${JSON.stringify(data, null, 2)}\n` }] });
    }
    return err(-32002, `Unknown resource URI: ${uri}`);
  }

  const tools = buildTools(defaultCwd, env);

  if (method === 'tools/list') {
    return ok({
      tools: tools.map(({ name, title, description, inputSchema, _meta }) => ({
        name,
        ...(title ? { title } : {}),
        description,
        inputSchema,
        ...(_meta ? { _meta } : {}),
      })),
    });
  }

  if (method !== 'tools/call') return err(-32601, `Unknown MCP method: ${method}`);

  const toolName = typeof params.name === 'string' ? params.name : '';
  const tool = tools.find((t) => t.name === toolName);
  if (!tool) return err(-32602, `Unknown tool: ${String(params.name)}`);

  try {
    const toolArgs =
      params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as McpJsonObject)
        : {};
    const structured = await tool.handler(toolArgs);
    const isErr = structured?.ok === false;
    return ok({
      content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
      structuredContent: structured,
      ...(isErr ? { isError: true } : {}),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return ok({
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: msg }, null, 2) }],
      structuredContent: { ok: false, error: msg },
      isError: true,
    });
  }
}

export function startMcpStdioServer({
  defaultCwd = process.cwd(),
  env = process.env,
}: { readonly defaultCwd?: string; readonly env?: NodeJS.ProcessEnv } = {}): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    const resp = await handleRpc(req, { defaultCwd, env });
    if (resp !== null) {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
  });
}
