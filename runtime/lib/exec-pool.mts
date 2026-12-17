// Warm NDJSON Child-Process Object Pool for ExecTransport with Per-Worker Serialized Framing,
// Request-Reply Correlation, File-Mtime Eviction, 100% One-Shot Compatibility, and Unref Hygiene.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { childEnvironment, isMessagingWrite } from './invocation-policy.mts';
import { SPI_VERSION } from './paths.mts';
import type {
  ExecTransportConfig,
  ProviderDescriptor,
  SpiError,
  TransportInvokeResult,
  WireRequestEnvelope,
} from './types.mts';

export interface ExecPoolStats {
  readonly activeWorkers: number;
  readonly idleWorkers: number;
  readonly busyWorkers: number;
  readonly pendingRequests: number;
  readonly totalSpawned: number;
  readonly totalReused: number;
  readonly totalOneShotFallbacks: number;
  readonly totalEvicted: number;
}

export interface ExecInvokeOptions {
  readonly descriptor: ProviderDescriptor;
  readonly config: ExecTransportConfig;
  readonly envelope: WireRequestEnvelope;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly keepAliveMs: number;
}

type ExecStdinMode = 'streaming' | 'eof-oneshot' | 'unknown';

interface RefUnrefHandle {
  unref?: () => void;
  ref?: () => void;
  _handle?: {
    unref?: () => void;
    ref?: () => void;
  } | null;
}

type WorkerDispatchOutcome =
  | { readonly kind: 'result'; readonly result: TransportInvokeResult<unknown> }
  | { readonly kind: 'retry-oneshot' };

interface QueuedWorkerRequest {
  readonly opts: ExecInvokeOptions;
  readonly id: string;
  readonly enqueuedAt: number;
  readonly wasReused: boolean;
  readonly stdinMode: ExecStdinMode;
  readonly timer: ReturnType<typeof setTimeout>;
  eofProbeTimer: ReturnType<typeof setTimeout> | null;
  readonly resolve: (outcome: WorkerDispatchOutcome) => void;
}

interface WarmExecWorker {
  readonly poolKey: string;
  readonly baseGroupKey: string;
  readonly mtimeSignature: string;
  readonly providerId: string;
  readonly child: ChildProcessWithoutNullStreams;
  activeRequest: QueuedWorkerRequest | null;
  readonly writeQueue: QueuedWorkerRequest[];
  keepAliveMs: number;
  completedCount: number;
  sawStdoutBytes: boolean;
  stdoutBuffer: string;
  stderrTail: string;
  closed: boolean;
  draining: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const MAX_STDERR_TAIL = 2048;
const MAX_MODE_CACHE_ENTRIES = 512;
const stdinModeCache = new Map<string, ExecStdinMode>();
const eofLearnedGroups = new Set<string>();
const registeredPools = new Set<ExecWorkerPool>();

function unrefTarget(target: unknown): void {
  if (!target || typeof target !== 'object') return;
  const handle = target as RefUnrefHandle;
  if (typeof handle.unref === 'function') {
    handle.unref();
  }
  if (handle._handle && typeof handle._handle.unref === 'function') {
    handle._handle.unref();
  }
}

function refTarget(target: unknown): void {
  if (!target || typeof target !== 'object') return;
  const handle = target as RefUnrefHandle;
  if (typeof handle.ref === 'function') {
    handle.ref();
  }
  if (handle._handle && typeof handle._handle.ref === 'function') {
    handle._handle.ref();
  }
}

function unrefWorkerHandles(child: ChildProcessWithoutNullStreams): void {
  unrefTarget(child);
  unrefTarget(child.stdin);
  unrefTarget(child.stdout);
  unrefTarget(child.stderr);
}

function refWorkerHandles(child: ChildProcessWithoutNullStreams): void {
  refTarget(child);
  refTarget(child.stdout);
  refTarget(child.stderr);
}

function workerPendingCount(worker: WarmExecWorker): number {
  return (worker.activeRequest ? 1 : 0) + worker.writeQueue.length;
}

function clearRequestTimers(req: QueuedWorkerRequest): void {
  clearTimeout(req.timer);
  if (req.eofProbeTimer !== null) {
    clearTimeout(req.eofProbeTimer);
    req.eofProbeTimer = null;
  }
}

function buildSpawnEnv(baseEnv: NodeJS.ProcessEnv, configEnv?: Record<string, string>): NodeJS.ProcessEnv {
  return childEnvironment({
    PYTHONUNBUFFERED: '1',
    ...baseEnv,
    ...(configEnv || {}),
    HARNESS_SPI_VERSION: SPI_VERSION,
  });
}

function mayResubmit(request: QueuedWorkerRequest): boolean {
  const { contract, op } = request.opts.envelope;
  return request.wasReused && !isMessagingWrite(contract, op);
}

function computeEnvFingerprint(spawnEnv: NodeJS.ProcessEnv, opts: ExecInvokeOptions): string {
  const hash = crypto.createHash('sha256');
  // Partition by host context, including the binding stripped from child env.
  // Exclude per-invocation fields such as deadlines and trace IDs.
  hash.update(JSON.stringify([
    opts.env.HARNESS_SPI_SESSION_BINDING,
    opts.envelope.context?.workspace,
    opts.envelope.context?.caller,
  ]));
  hash.update('\0');
  const keys = Object.keys(spawnEnv).sort();
  for (const key of keys) {
    const val = spawnEnv[key];
    if (val === undefined) continue;
    hash.update(key);
    hash.update('=');
    hash.update(val);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function computeFileMtimeSignature(command: string, args: readonly string[]): string {
  const targets: string[] = [];
  if (command && path.isAbsolute(command)) {
    targets.push(command);
  }
  for (const arg of args) {
    if (arg && path.isAbsolute(arg)) {
      targets.push(arg);
    }
  }
  if (targets.length === 0) {
    return 'no-abs-files';
  }
  const parts: string[] = [];
  for (const target of targets) {
    try {
      const st = fs.statSync(target);
      parts.push(`${target}:${st.ino}:${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push(`${target}:missing`);
    }
  }
  return parts.join('|');
}

function readScriptSample(filePath: string, maxBytes = 65_536): string | null {
  let fd: number | null = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return null;
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, len, 0);
    const slice = buf.subarray(0, bytesRead);
    const probeLen = Math.min(bytesRead, 512);
    for (let i = 0; i < probeLen; i += 1) {
      if (slice[i] === 0) return null;
    }
    return slice.toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function classifyInlineCode(code: string): ExecStdinMode {
  if (
    /readFileSync\s*\(\s*(?:0|['"]\/dev\/stdin['"])/.test(code) ||
    /stdin\.read\s*\(\s*\)/.test(code) ||
    /\$\(\s*cat\s*\)|`\s*cat\s*`/.test(code)
  ) {
    return 'eof-oneshot';
  }
  if (/readline|stdin\.on\s*\(|stdin\.readline|for\s+\w+\s+in\s+sys\.stdin|\bread\b/.test(code)) {
    return 'streaming';
  }
  if (!/stdin/.test(code)) {
    return 'eof-oneshot';
  }
  return 'unknown';
}

function classifyExecStdinMode(command: string, args: readonly string[], mtimeSig: string): ExecStdinMode {
  const cacheKey = `${command}\0${JSON.stringify(args)}\0${mtimeSig}`;
  const cached = stdinModeCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const remember = (mode: ExecStdinMode): ExecStdinMode => {
    if (stdinModeCache.size >= MAX_MODE_CACHE_ENTRIES) {
      const oldest = stdinModeCache.keys().next().value;
      if (oldest !== undefined) stdinModeCache.delete(oldest);
    }
    stdinModeCache.set(cacheKey, mode);
    return mode;
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-e' || arg === '--eval' || arg === '-c') {
      const inline = args[i + 1];
      if (typeof inline === 'string') {
        return remember(classifyInlineCode(inline));
      }
    }
  }

  let scriptPath: string | null = null;
  for (const arg of args) {
    if (!arg || arg.startsWith('-')) continue;
    if (path.isAbsolute(arg)) {
      scriptPath = arg;
      break;
    }
  }
  if (!scriptPath && path.isAbsolute(command)) {
    scriptPath = command;
  }
  if (!scriptPath) {
    return remember('unknown');
  }

  const sample = readScriptSample(scriptPath);
  if (sample === null) {
    return remember('unknown');
  }

  const cmdBase = path.basename(command).toLowerCase();
  const ext = path.extname(scriptPath).toLowerCase();
  const firstLine = sample.split('\n', 1)[0] ?? '';

  const isShell =
    ext === '.sh' ||
    ext === '.bash' ||
    ext === '.zsh' ||
    cmdBase === 'sh' ||
    cmdBase === 'bash' ||
    cmdBase === 'zsh' ||
    /^#!.*\b(?:ba|z)?sh\b/.test(firstLine);
  if (isShell) {
    if (/\bread\b/.test(sample) && !/\$\(\s*cat\s*\)|`\s*cat\s*`/.test(sample)) {
      return remember('streaming');
    }
    return remember('eof-oneshot');
  }

  const isPython =
    ext === '.py' ||
    cmdBase.startsWith('python') ||
    /^#!.*\bpython/.test(firstLine);
  if (isPython) {
    if (/stdin\.read\s*\(\s*\)/.test(sample)) {
      return remember('eof-oneshot');
    }
    if (/\.run_stdio\s*\(|run_exec_provider\s*\(/.test(sample)) {
      const siblingKernel = readScriptSample(path.join(path.dirname(scriptPath), 'spi_kernel.py'));
      if (siblingKernel && /stdin\.read\s*\(\s*\)/.test(siblingKernel)) {
        return remember('eof-oneshot');
      }
    }
    if (/stdin\.readline|for\s+\w+\s+in\s+sys\.stdin/.test(sample)) {
      return remember('streaming');
    }
    if (!/stdin/.test(sample)) {
      return remember('eof-oneshot');
    }
    return remember('unknown');
  }

  const isJsTs =
    ext === '.js' ||
    ext === '.mjs' ||
    ext === '.cjs' ||
    ext === '.ts' ||
    ext === '.mts' ||
    cmdBase === 'node' ||
    cmdBase === 'bun' ||
    cmdBase === 'deno' ||
    /^#!.*\b(?:node|bun|deno|tsx)\b/.test(firstLine);
  if (isJsTs) {
    if (/readFileSync\s*\(\s*(?:0|['"]\/dev\/stdin['"])/.test(sample)) {
      return remember('eof-oneshot');
    }
    if (
      /serveStdio|defineProvider|runMain|ExecProviderBase|HybridProviderBase|SpiProviderBase|readline|stdin\.on\s*\(|for\s+await\s*\(/.test(
        sample,
      )
    ) {
      return remember('streaming');
    }
    return remember('unknown');
  }

  return remember('unknown');
}

function parseEnvelopeResponse<TResult = unknown>(
  parsed: Record<string, unknown>,
  durationMs: number,
  request: WireRequestEnvelope,
): TransportInvokeResult<TResult> {
  if (request.contract === 'agent-messaging@1' && (parsed?.id !== request.id || parsed.spi !== request.spi)) {
    return {
      ok: false, transport: 'exec',
      error: { code: 'SCHEMA_MISMATCH', message: 'Uncorrelated messaging response' },
    };
  }
  if (parsed.ok === false) {
    const errObj = parsed.error as SpiError | undefined;
    return {
      ok: false,
      transport: 'exec',
      error: errObj || { code: 'INTERNAL', message: 'Provider returned ok:false' },
      meta: { durationMs },
    };
  }
  if (parsed.ok !== true) {
    return {
      ok: false,
      transport: 'exec',
      error: { code: 'SCHEMA_MISMATCH', message: 'Response envelope missing boolean "ok"' },
    };
  }
  const parsedMeta =
    parsed.meta && typeof parsed.meta === 'object' && !Array.isArray(parsed.meta)
      ? (parsed.meta as Record<string, unknown>)
      : {};
  return {
    ok: true,
    transport: 'exec',
    result: parsed.result as TResult,
    meta: { ...parsedMeta, durationMs },
  };
}

export function invokeExecOneShot<TResult = unknown>(
  opts: ExecInvokeOptions,
): Promise<TransportInvokeResult<TResult>> {
  const started = Date.now();
  const args = Array.isArray(opts.config.args) ? [...opts.config.args] : [];
  const spawnEnv = buildSpawnEnv(opts.env, opts.config.env);

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (val: TransportInvokeResult<TResult>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const child = spawn(opts.config.command, args, {
      env: spawnEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });

    child.stdin.on('error', () => {
      // Suppress EPIPE when one-shot scripts exit before reading stdin.
    });

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore kill error
      }
      finish({
        ok: false,
        transport: 'exec',
        error: {
          code: 'TIMEOUT',
          message: `Provider "${opts.descriptor.id}" timed out after ${opts.timeoutMs}ms`,
          retryable: true,
        },
      });
    }, opts.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err: Error) => {
      finish({
        ok: false,
        transport: 'exec',
        error: { code: 'UNAVAILABLE', message: err.message, retryable: true },
      });
    });
    child.on('close', (code: number | null) => {
      const durationMs = Date.now() - started;
      const trimmed = stdout.trim();
      if (!trimmed) {
        finish({
          ok: false,
          transport: 'exec',
          error: {
            code: 'INTERNAL',
            message: `Provider "${opts.descriptor.id}" exited (${String(code)}) with empty stdout${stderr ? `: ${stderr.trim()}` : ''}`,
          },
        });
        return;
      }
      let parsed: Record<string, unknown>;
      try {
        const lines = trimmed.split('\n').filter(Boolean);
        parsed = JSON.parse(lines[lines.length - 1] ?? '') as Record<string, unknown>;
      } catch (err) {
        finish({
          ok: false,
          transport: 'exec',
          error: {
            code: 'SCHEMA_MISMATCH',
            message: `Invalid JSON response from "${opts.descriptor.id}": ${err instanceof Error ? err.message : String(err)}`,
          },
        });
        return;
      }
      finish(parseEnvelopeResponse<TResult>(parsed, durationMs, opts.envelope));
    });

    child.stdin.end(`${JSON.stringify(opts.envelope)}\n`);
  });
}

export class ExecWorkerPool {
  private readonly workers = new Map<string, WarmExecWorker>();
  private readonly workersByGroup = new Map<string, WarmExecWorker>();
  private totalSpawned = 0;
  private totalReused = 0;
  private totalOneShotFallbacks = 0;
  private totalEvicted = 0;

  constructor() {
    registeredPools.add(this);
  }

  async invoke<TResult = unknown>(opts: ExecInvokeOptions): Promise<TransportInvokeResult<TResult>> {
    if (opts.config.pool === false || opts.env.HARNESS_SPI_EXEC_POOL === '0') {
      this.totalOneShotFallbacks += 1;
      return invokeExecOneShot<TResult>(opts);
    }

    const args = Array.isArray(opts.config.args) ? [...opts.config.args] : [];
    const argsJson = JSON.stringify(args);
    const spawnEnv = buildSpawnEnv(opts.env, opts.config.env);
    const envFingerprint = computeEnvFingerprint(spawnEnv, opts);
    const mtimeSignature = computeFileMtimeSignature(opts.config.command, args);
    const baseGroupKey = `${opts.descriptor.contract}\0${opts.descriptor.id}\0${opts.config.command}\0${argsJson}\0${envFingerprint}`;
    const stdinMode = classifyExecStdinMode(opts.config.command, args, mtimeSignature);

    if (opts.config.pool !== true && (stdinMode === 'eof-oneshot' || eofLearnedGroups.has(baseGroupKey))) {
      this.totalOneShotFallbacks += 1;
      return invokeExecOneShot<TResult>(opts);
    }

    const poolKey = `${baseGroupKey}\0${mtimeSignature}`;
    const outcome = await this.dispatchToPool(opts, args, spawnEnv, baseGroupKey, mtimeSignature, poolKey, stdinMode);
    if (outcome.kind === 'retry-oneshot') {
      this.totalOneShotFallbacks += 1;
      return invokeExecOneShot<TResult>(opts);
    }
    return outcome.result as TransportInvokeResult<TResult>;
  }

  getStats(): ExecPoolStats {
    let idleWorkers = 0;
    let busyWorkers = 0;
    let pendingRequests = 0;
    for (const worker of this.workers.values()) {
      if (worker.closed) continue;
      const pending = workerPendingCount(worker);
      if (pending === 0) {
        idleWorkers += 1;
      } else {
        busyWorkers += 1;
        pendingRequests += pending;
      }
    }
    return {
      activeWorkers: idleWorkers + busyWorkers,
      idleWorkers,
      busyWorkers,
      pendingRequests,
      totalSpawned: this.totalSpawned,
      totalReused: this.totalReused,
      totalOneShotFallbacks: this.totalOneShotFallbacks,
      totalEvicted: this.totalEvicted,
    };
  }

  closeAll(): void {
    for (const worker of [...this.workers.values()]) {
      this.evictWorker(worker, 'shutdown');
    }
    this.workers.clear();
    this.workersByGroup.clear();
  }

  private dispatchToPool(
    opts: ExecInvokeOptions,
    args: readonly string[],
    spawnEnv: NodeJS.ProcessEnv,
    baseGroupKey: string,
    mtimeSignature: string,
    poolKey: string,
    stdinMode: ExecStdinMode,
  ): Promise<WorkerDispatchOutcome> {
    const prevGroupWorker = this.workersByGroup.get(baseGroupKey);
    if (prevGroupWorker && prevGroupWorker.mtimeSignature !== mtimeSignature) {
      this.workers.delete(prevGroupWorker.poolKey);
      this.workersByGroup.delete(baseGroupKey);
      if (workerPendingCount(prevGroupWorker) === 0) {
        this.evictWorker(prevGroupWorker, 'mtime-changed');
      } else {
        prevGroupWorker.draining = true;
      }
    }

    let worker = this.workers.get(poolKey);
    if (
      worker &&
      (worker.closed ||
        worker.draining ||
        worker.child.exitCode !== null ||
        worker.child.signalCode !== null ||
        !worker.child.stdin.writable)
    ) {
      this.evictWorker(worker, 'dead-handle');
      worker = undefined;
    }

    const wasReused = worker !== undefined;
    if (!worker) {
      worker = this.spawnWorker(opts, args, spawnEnv, baseGroupKey, mtimeSignature, poolKey);
      this.workers.set(poolKey, worker);
      this.workersByGroup.set(baseGroupKey, worker);
      this.totalSpawned += 1;
    } else {
      worker.keepAliveMs = opts.keepAliveMs;
      this.totalReused += 1;
    }

    const activeWorker = worker;
    this.clearIdleTimer(activeWorker);
    refWorkerHandles(activeWorker.child);

    const reqId = opts.envelope.id;
    const enqueuedAt = Date.now();

    return new Promise((resolve) => {
      const timeoutTimer = setTimeout(() => {
        if (activeWorker.activeRequest?.id === reqId) {
          const current = activeWorker.activeRequest;
          activeWorker.activeRequest = null;
          clearRequestTimers(current);
          this.evictWorker(activeWorker, 'timeout');
          resolve({
            kind: 'result',
            result: {
              ok: false,
              transport: 'exec',
              error: {
                code: 'TIMEOUT',
                message: `Provider "${opts.descriptor.id}" timed out after ${opts.timeoutMs}ms`,
                retryable: true,
              },
            },
          });
          return;
        }
        const qIdx = activeWorker.writeQueue.findIndex((item) => item.id === reqId);
        if (qIdx !== -1) {
          const [queued] = activeWorker.writeQueue.splice(qIdx, 1);
          if (queued) clearRequestTimers(queued);
          resolve({
            kind: 'result',
            result: {
              ok: false,
              transport: 'exec',
              error: {
                code: 'TIMEOUT',
                message: `Provider "${opts.descriptor.id}" timed out after ${opts.timeoutMs}ms`,
                retryable: true,
              },
            },
          });
        }
      }, opts.timeoutMs);

      const queuedReq: QueuedWorkerRequest = {
        opts,
        id: reqId,
        enqueuedAt,
        wasReused,
        stdinMode,
        timer: timeoutTimer,
        eofProbeTimer: null,
        resolve,
      };
      activeWorker.writeQueue.push(queuedReq);
      this.pumpWorkerQueue(activeWorker);
    });
  }

  private pumpWorkerQueue(worker: WarmExecWorker): void {
    if (worker.activeRequest !== null) return;

    const next = worker.writeQueue.shift();
    if (!next) {
      if (!worker.closed) {
        if (worker.draining) {
          this.evictWorker(worker, 'drained');
        } else {
          this.transitionWorkerToIdle(worker);
        }
      }
      return;
    }

    if (
      worker.closed ||
      worker.child.exitCode !== null ||
      worker.child.signalCode !== null ||
      !worker.child.stdin.writable
    ) {
      clearRequestTimers(next);
      next.resolve({ kind: 'retry-oneshot' });
      while (worker.writeQueue.length > 0) {
        const rest = worker.writeQueue.shift();
        if (rest) {
          clearRequestTimers(rest);
          rest.resolve({ kind: 'retry-oneshot' });
        }
      }
      return;
    }

    this.clearIdleTimer(worker);
    refWorkerHandles(worker.child);

    if (
      next.opts.config.pool !== true &&
      next.stdinMode === 'unknown' &&
      !next.wasReused &&
      worker.completedCount === 0
    ) {
      const probeMs = Math.min(600, Math.max(120, Math.floor(next.opts.timeoutMs * 0.5)));
      next.eofProbeTimer = setTimeout(() => {
        if (
          !worker.closed &&
          !worker.sawStdoutBytes &&
          worker.completedCount === 0 &&
          worker.activeRequest?.id === next.id
        ) {
          eofLearnedGroups.add(worker.baseGroupKey);
          worker.draining = true;
          this.removeWorkerFromMaps(worker);
          try {
            worker.child.stdin.end();
          } catch {
            // ignore stdin end errors
          }
        }
      }, probeMs);
    }

    worker.activeRequest = next;
    const payload = `${JSON.stringify(next.opts.envelope)}\n`;

    try {
      worker.child.stdin.write(payload, 'utf8', (writeErr?: Error | null) => {
        if (!writeErr) return;
        if (worker.activeRequest?.id !== next.id) return;
        worker.activeRequest = null;
        clearRequestTimers(next);
        this.evictWorker(worker, 'write-error');
        if (mayResubmit(next)) {
          next.resolve({ kind: 'retry-oneshot' });
        } else {
          next.resolve({
            kind: 'result',
            result: {
              ok: false,
              transport: 'exec',
              error: { code: 'UNAVAILABLE', message: writeErr.message, retryable: true },
            },
          });
        }
      });
    } catch (err) {
      if (worker.activeRequest?.id === next.id) {
        worker.activeRequest = null;
      }
      clearRequestTimers(next);
      this.evictWorker(worker, 'write-throw');
      if (mayResubmit(next)) {
        next.resolve({ kind: 'retry-oneshot' });
      } else {
        next.resolve({
          kind: 'result',
          result: {
            ok: false,
            transport: 'exec',
            error: {
              code: 'UNAVAILABLE',
              message: err instanceof Error ? err.message : String(err),
              retryable: true,
            },
          },
        });
      }
    }
  }

  private spawnWorker(
    opts: ExecInvokeOptions,
    args: readonly string[],
    spawnEnv: NodeJS.ProcessEnv,
    baseGroupKey: string,
    mtimeSignature: string,
    poolKey: string,
  ): WarmExecWorker {
    const child = spawn(opts.config.command, [...args], {
      env: spawnEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });

    const worker: WarmExecWorker = {
      poolKey,
      baseGroupKey,
      mtimeSignature,
      providerId: opts.descriptor.id,
      child,
      activeRequest: null,
      writeQueue: [],
      keepAliveMs: opts.keepAliveMs,
      completedCount: 0,
      sawStdoutBytes: false,
      stdoutBuffer: '',
      stderrTail: '',
      closed: false,
      draining: false,
      idleTimer: null,
    };

    child.stdin.on('error', () => {
      // Handled via stdin.write callback and child close/error events.
    });

    child.stdout.on('data', (chunk: Buffer) => {
      worker.sawStdoutBytes = true;
      worker.stdoutBuffer += chunk.toString('utf8');
      let nlIdx = worker.stdoutBuffer.indexOf('\n');
      while (nlIdx !== -1) {
        const line = worker.stdoutBuffer.slice(0, nlIdx).trim();
        worker.stdoutBuffer = worker.stdoutBuffer.slice(nlIdx + 1);
        if (line.length > 0) {
          this.handleWorkerLine(worker, line);
        }
        nlIdx = worker.stdoutBuffer.indexOf('\n');
      }
      if (!worker.closed) {
        this.pumpWorkerQueue(worker);
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      worker.stderrTail += chunk.toString('utf8');
      if (worker.stderrTail.length > MAX_STDERR_TAIL) {
        worker.stderrTail = worker.stderrTail.slice(-MAX_STDERR_TAIL);
      }
    });

    child.on('error', (err: Error) => {
      this.removeWorkerFromMaps(worker);
      worker.closed = true;
      this.clearIdleTimer(worker);
      if (worker.activeRequest) {
        const active = worker.activeRequest;
        worker.activeRequest = null;
        clearRequestTimers(active);
        if (mayResubmit(active)) {
          active.resolve({ kind: 'retry-oneshot' });
        } else {
          active.resolve({
            kind: 'result',
            result: {
              ok: false,
              transport: 'exec',
              error: { code: 'UNAVAILABLE', message: err.message, retryable: true },
            },
          });
        }
      }
      while (worker.writeQueue.length > 0) {
        const queued = worker.writeQueue.shift();
        if (queued) {
          clearRequestTimers(queued);
          queued.resolve({ kind: 'retry-oneshot' });
        }
      }
    });

    child.on('close', (code: number | null) => {
      if (worker.stdoutBuffer.trim().length > 0 && worker.activeRequest !== null) {
        const trailingLines = worker.stdoutBuffer.trim().split('\n');
        worker.stdoutBuffer = '';
        for (const rawLine of trailingLines) {
          const line = rawLine.trim();
          if (line.length > 0) {
            this.handleWorkerLine(worker, line);
          }
        }
      }

      const wasTracked = this.removeWorkerFromMaps(worker);
      if (wasTracked) {
        this.totalEvicted += 1;
      }
      worker.closed = true;
      this.clearIdleTimer(worker);
      unrefWorkerHandles(worker.child);

      if (worker.activeRequest) {
        const active = worker.activeRequest;
        worker.activeRequest = null;
        clearRequestTimers(active);
        if (mayResubmit(active)) {
          active.resolve({ kind: 'retry-oneshot' });
        } else {
          const errSuffix = worker.stderrTail.trim() ? `: ${worker.stderrTail.trim()}` : '';
          active.resolve({
            kind: 'result',
            result: {
              ok: false,
              transport: 'exec',
              error: {
                code: 'INTERNAL',
                message: `Provider "${worker.providerId}" exited (${String(code)}) with empty stdout${errSuffix}`,
              },
            },
          });
        }
      }

      while (worker.writeQueue.length > 0) {
        const queued = worker.writeQueue.shift();
        if (queued) {
          clearRequestTimers(queued);
          queued.resolve({ kind: 'retry-oneshot' });
        }
      }
    });

    return worker;
  }

  private handleWorkerLine(worker: WarmExecWorker, line: string): void {
    const active = worker.activeRequest;
    if (!active) return;

    let parsed: Record<string, unknown>;
    try {
      const val: unknown = JSON.parse(line);
      if (!val || typeof val !== 'object' || Array.isArray(val)) {
        throw new Error('Response JSON must be an envelope object');
      }
      parsed = val as Record<string, unknown>;
    } catch (err) {
      worker.activeRequest = null;
      clearRequestTimers(active);
      active.resolve({
        kind: 'result',
        result: {
          ok: false,
          transport: 'exec',
          error: {
            code: 'SCHEMA_MISMATCH',
            message: `Invalid JSON response from "${worker.providerId}": ${err instanceof Error ? err.message : String(err)}`,
          },
        },
      });
      this.evictWorker(worker, 'invalid-json');
      return;
    }

    const respId = typeof parsed.id === 'string' ? parsed.id : null;
    if (active.opts.envelope.contract !== 'agent-messaging@1'
      && respId !== null && respId !== active.id && respId !== 'req' && respId !== 'parse-error') {
      // Ignore stale out-of-band line that does not match active correlation ID.
      return;
    }

    worker.activeRequest = null;
    clearRequestTimers(active);
    worker.completedCount += 1;

    const durationMs = Date.now() - active.enqueuedAt;
    active.resolve({
      kind: 'result',
      result: parseEnvelopeResponse(parsed, durationMs, active.opts.envelope),
    });
  }

  private transitionWorkerToIdle(worker: WarmExecWorker): void {
    this.clearIdleTimer(worker);
    unrefWorkerHandles(worker.child);
    const timer = setTimeout(() => {
      if (workerPendingCount(worker) === 0) {
        this.evictWorker(worker, 'idle-expired');
      }
    }, worker.keepAliveMs);
    unrefTarget(timer);
    worker.idleTimer = timer;
  }

  private clearIdleTimer(worker: WarmExecWorker): void {
    if (worker.idleTimer !== null) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
  }

  private removeWorkerFromMaps(worker: WarmExecWorker): boolean {
    // A late close/error from an evicted process must not untrack its replacement.
    const deleted = this.workers.get(worker.poolKey) === worker && this.workers.delete(worker.poolKey);
    if (this.workersByGroup.get(worker.baseGroupKey) === worker) {
      this.workersByGroup.delete(worker.baseGroupKey);
    }
    return deleted;
  }

  private evictWorker(worker: WarmExecWorker, reason: string): void {
    const wasTracked = this.removeWorkerFromMaps(worker);
    if (wasTracked) {
      this.totalEvicted += 1;
    }
    this.clearIdleTimer(worker);
    const alreadyClosed = worker.closed;
    worker.closed = true;

    if (worker.activeRequest) {
      const active = worker.activeRequest;
      worker.activeRequest = null;
      clearRequestTimers(active);
      if (mayResubmit(active) && reason !== 'shutdown') {
        active.resolve({ kind: 'retry-oneshot' });
      } else {
        active.resolve({
          kind: 'result',
          result: {
            ok: false,
            transport: 'exec',
            error: {
              code: 'UNAVAILABLE',
              message: `Worker "${worker.providerId}" evicted (${reason})`,
              retryable: true,
            },
          },
        });
      }
    }

    while (worker.writeQueue.length > 0) {
      const queued = worker.writeQueue.shift();
      if (!queued) continue;
      clearRequestTimers(queued);
      if (reason !== 'shutdown') {
        queued.resolve({ kind: 'retry-oneshot' });
      } else {
        queued.resolve({
          kind: 'result',
          result: {
            ok: false,
            transport: 'exec',
            error: {
              code: 'UNAVAILABLE',
              message: `Worker "${worker.providerId}" evicted (${reason})`,
              retryable: true,
            },
          },
        });
      }
    }

    unrefWorkerHandles(worker.child);
    if (!alreadyClosed && worker.child.exitCode === null && worker.child.signalCode === null) {
      try {
        worker.child.kill('SIGKILL');
      } catch {
        // ignore kill error
      }
    }
  }
}

export const defaultExecWorkerPool = new ExecWorkerPool();

export function closeAllExecPools(): void {
  for (const pool of registeredPools) {
    pool.closeAll();
  }
}

export function getExecPoolStats(): ExecPoolStats {
  return defaultExecWorkerPool.getStats();
}

process.once('exit', () => {
  closeAllExecPools();
});
