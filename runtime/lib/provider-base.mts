// Generic Typed Provider Base Classes (`abstract class SpiProviderBase<TContract>`).
// Subclass ExecProviderBase<T>, StaticProviderBase<T>, or HybridProviderBase<T> — or call
// `defineProvider<T>({ ... })` — to author compile-time type-checked, TCK-compliant Harness SPI providers.
import fs from 'node:fs';
import { SessionBinding, requiresBoundSocket } from './invocation-policy.mts';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  registerProvider,
  unregisterProvider,
  type RegisterProviderResult,
  type UnregisterProviderResult,
} from './container.mts';
import {
  SPI_VERSION,
  ensurePrivateDir,
  expandTilde,
  spiRunDir,
  writeJsonAtomic,
} from './paths.mts';
import type {
  ExecTransportConfig,
  IpcTransportConfig,
  ProviderDescriptor,
  ProviderHealthConfig,
  SpiContractDef,
  SpiError,
  SpiErrorCode,
  StateTransportConfig,
  TransportKind,
  WireRequestContext,
  WireRequestEnvelope,
  WireResponseEnvelope,
} from './types.mts';

export type SpiOperationName<TContract extends SpiContractDef> = Extract<keyof TContract['operations'], string>;

export type SpiOperationHandler<TParams, TResult> = (
  params: TParams,
  context: WireRequestContext,
) => Promise<TResult> | TResult;

export type SpiOperationHandlers<TContract extends SpiContractDef> = {
  readonly [TOp in SpiOperationName<TContract>]: SpiOperationHandler<
    TContract['operations'][TOp]['params'],
    TContract['operations'][TOp]['result']
  >;
};

export interface RegisterProviderOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly overrides?: Partial<ProviderDescriptor>;
}

export interface UnregisterProviderOptions {
  readonly env?: NodeJS.ProcessEnv;
}

export interface ServeUnixSocketOptions {
  readonly env?: NodeJS.ProcessEnv;
}

export interface RunningUnixProviderServer {
  /** Register the base path. The caller derives the session-specific endpoint. */
  readonly baseSocketPath?: string;
  readonly socketPath: string;
  readonly providerId: string;
  close(): Promise<void>;
}

export interface RunProviderMainOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: NodeJS.WritableStream;
  readonly signal?: AbortSignal;
  readonly force?: boolean;
  readonly onListening?: (server: RunningUnixProviderServer) => void;
}

export type ProviderMainMode = 'imported' | 'descriptor' | 'register' | 'unregister' | 'serve-unix' | 'stdio';

export type ProviderMainOutcome =
  | {
      readonly executed: false;
      readonly mode: 'imported';
      readonly descriptor?: undefined;
      readonly registration?: undefined;
      readonly unregistration?: undefined;
      readonly socketPath?: undefined;
    }
  | {
      readonly executed: true;
      readonly mode: 'descriptor';
      readonly descriptor: ProviderDescriptor;
      readonly registration?: undefined;
      readonly unregistration?: undefined;
      readonly socketPath?: undefined;
    }
  | {
      readonly executed: true;
      readonly mode: 'register';
      readonly registration: RegisterProviderResult;
      readonly descriptor?: undefined;
      readonly unregistration?: undefined;
      readonly socketPath?: undefined;
    }
  | {
      readonly executed: true;
      readonly mode: 'unregister';
      readonly unregistration: UnregisterProviderResult;
      readonly descriptor?: undefined;
      readonly registration?: undefined;
      readonly socketPath?: undefined;
    }
  | {
      readonly executed: true;
      readonly mode: 'serve-unix';
      readonly socketPath: string;
      readonly registration?: RegisterProviderResult;
      readonly descriptor?: undefined;
      readonly unregistration?: undefined;
    }
  | {
      readonly executed: true;
      readonly mode: 'stdio';
      readonly descriptor?: undefined;
      readonly registration?: undefined;
      readonly unregistration?: undefined;
      readonly socketPath?: undefined;
    };

export interface DefineProviderSpec<TContract extends SpiContractDef> {
  readonly contract: TContract['id'];
  readonly contractVersion: string;
  readonly id: string;
  readonly name?: string;
  readonly version?: string;
  readonly priority?: number;
  readonly stage?: string;
  readonly contractUri?: string;
  readonly features?: readonly string[];
  readonly moduleUrl?: string;
  readonly execConfig?: ExecTransportConfig;
  readonly timeoutMs?: number;
  readonly keepAliveMs?: number;
  readonly pool?: boolean;
  readonly health?: ProviderHealthConfig;
  readonly metadata?: Record<string, unknown>;
  readonly handlers: Partial<SpiOperationHandlers<TContract>>;
}

export interface RefreshStateSnapshotSuccess {
  readonly ok: true;
  readonly file: string;
  readonly projectedOps: readonly string[];
  readonly updatedAt: string;
  readonly error?: undefined;
}

export interface RefreshStateSnapshotFailure {
  readonly ok: false;
  readonly file: null;
  readonly projectedOps: readonly string[];
  readonly updatedAt?: undefined;
  readonly error: string;
}

export type RefreshStateSnapshotResult = RefreshStateSnapshotSuccess | RefreshStateSnapshotFailure;

function normalizeScriptPath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function resolveModuleFilePath(moduleUrl: string): string {
  return moduleUrl.startsWith('file:') ? fileURLToPath(moduleUrl) : path.resolve(moduleUrl);
}

export function isDirectEntrypoint(moduleUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  let modulePath: string;
  try {
    modulePath = resolveModuleFilePath(moduleUrl);
  } catch {
    return false;
  }
  return normalizeScriptPath(argv1) === normalizeScriptPath(modulePath);
}

function waitForShutdownSignal(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', finish);
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      resolve();
    };
    signal?.addEventListener('abort', finish, { once: true });
    process.on('SIGINT', finish);
    process.on('SIGTERM', finish);
  });
}

export class SpiOperationError extends Error {
  readonly code: SpiErrorCode;
  readonly retryable: boolean;

  constructor(code: SpiErrorCode, message: string, retryable = false) {
    super(message);
    this.name = 'SpiOperationError';
    this.code = code;
    this.retryable = retryable;
  }
}

export abstract class SpiProviderBase<TContract extends SpiContractDef> {
  abstract readonly contract: TContract['id'];
  abstract readonly contractVersion: string;
  abstract readonly id: string;
  abstract readonly transport: TransportKind | (string & {});
  readonly name?: string;
  readonly version: string = '0.1.0';
  readonly priority: number = 100;
  readonly stage: string = 'default';
  readonly features: readonly string[] = [];
  readonly contractUri?: string;

  abstract buildTransportFields(): Partial<ProviderDescriptor>;

  /**
   * Override to provide a strongly-typed per-operation handler table with zero casts
   * and compile-time parameter & return-type inference for every contract operation.
   */
  protected getHandlers(): Partial<SpiOperationHandlers<TContract>> {
    return {};
  }

  /**
   * Dispatches an operation to the typed handler table returned by `getHandlers()`,
   * throwing a structured `UNSUPPORTED_OP` error when no handler is registered.
   */
  protected dispatchHandlers<TOp extends SpiOperationName<TContract>>(
    op: TOp,
    params: TContract['operations'][TOp]['params'],
    context: WireRequestContext = {},
  ): Promise<TContract['operations'][TOp]['result']> | TContract['operations'][TOp]['result'] {
    const handlers = this.getHandlers();
    const handler = handlers[op];
    if (typeof handler !== 'function') {
      this.unsupportedOp(op);
    }
    return handler(params, context);
  }

  handle<TOp extends SpiOperationName<TContract>>(
    op: TOp,
    params: TContract['operations'][TOp]['params'],
    context: WireRequestContext = {},
  ): Promise<TContract['operations'][TOp]['result']> | TContract['operations'][TOp]['result'] {
    return this.dispatchHandlers(op, params, context);
  }

  protected unsupportedOp(op: string): never {
    throw new SpiOperationError('UNSUPPORTED_OP', `Provider "${this.id}" does not support op "${op}"`);
  }

  buildDescriptor(overrides: Partial<ProviderDescriptor> = {}): ProviderDescriptor {
    return {
      spiVersion: SPI_VERSION,
      contract: this.contract,
      contractVersion: this.contractVersion,
      ...(this.contractUri ? { contractUri: this.contractUri } : {}),
      id: this.id,
      name: this.name ?? this.id,
      version: this.version,
      enabled: true,
      priority: this.priority,
      stage: this.stage,
      features: [...this.features],
      transport: this.transport,
      ...this.buildTransportFields(),
      ...overrides,
    };
  }

  buildHybridUnixDescriptor(
    socketPath: string,
    execFallback?: ExecTransportConfig,
    overrides: Partial<ProviderDescriptor> = {},
  ): ProviderDescriptor {
    const base = this.buildDescriptor();
    const ipc: IpcTransportConfig = {
      protocol: 'unix', socketPath,
      ...(requiresBoundSocket(this.contract, { protocol: 'unix' }) ? { sessionBound: true } : {}),
    };
    const featuresList = base.features ?? this.features;
    const common: ProviderDescriptor = {
      spiVersion: base.spiVersion ?? SPI_VERSION,
      contract: base.contract,
      contractVersion: base.contractVersion,
      ...(base.contractUri ? { contractUri: base.contractUri } : {}),
      id: base.id,
      name: base.name ?? base.id,
      version: base.version,
      enabled: base.enabled ?? true,
      priority: base.priority,
      stage: base.stage,
      features: [...featuresList],
      ...(base.health ? { health: base.health } : {}),
      ...(base.metadata ? { metadata: base.metadata } : {}),
      transport: execFallback ? 'hybrid' : 'ipc',
    };
    if (execFallback) {
      const opRouting: Record<string, readonly string[]> = {};
      for (const opName of featuresList) {
        opRouting[opName] = ['ipc', 'exec'];
      }
      return {
        ...common,
        transports: { ipc, exec: execFallback },
        opRouting,
        ...overrides,
      };
    }
    return {
      ...common,
      ipc,
      ...overrides,
    };
  }

  register(opts?: RegisterProviderOptions): RegisterProviderResult {
    return registerProvider(this.buildDescriptor(opts?.overrides), { env: opts?.env });
  }

  unregister(opts?: UnregisterProviderOptions): UnregisterProviderResult {
    return unregisterProvider(this.contract, this.id, { env: opts?.env });
  }

  async handleEnvelope(raw: WireRequestEnvelope): Promise<WireResponseEnvelope> {
    const reqId = raw?.id || 'unknown';
    if (!raw || typeof raw !== 'object' || typeof raw.op !== 'string') {
      return {
        spi: SPI_VERSION,
        id: reqId,
        ok: false,
        provider: this.id,
        error: { code: 'INVALID_REQUEST', message: 'Missing required wire envelope field "op"' },
      };
    }
    if (raw.op === 'spi.ping') {
      return { spi: SPI_VERSION, id: reqId, ok: true, provider: this.id, result: { pong: true } };
    }
    try {
      const result = await this.handle(
        raw.op as Extract<keyof TContract['operations'], string>,
        (raw.params ?? {}) as TContract['operations'][Extract<keyof TContract['operations'], string>]['params'],
        raw.context ?? {},
      );
      return { spi: SPI_VERSION, id: reqId, ok: true, provider: this.id, result };
    } catch (err) {
      const spiErr: SpiError =
        err instanceof SpiOperationError
          ? { code: err.code, message: err.message, retryable: err.retryable }
          : { code: 'INTERNAL', message: err instanceof Error ? err.message : String(err) };
      return { spi: SPI_VERSION, id: reqId, ok: false, provider: this.id, error: spiErr };
    }
  }

  // Standard NDJSON exec stdio loop: reads 1..N wire requests and writes structured responses in strict FIFO order.
  serveStdio(
    input: NodeJS.ReadableStream = process.stdin,
    output: NodeJS.WritableStream = process.stdout,
  ): Promise<void> {
    return new Promise((resolve) => {
      const rl = readline.createInterface({ input, crlfDelay: Infinity });
      let queue: Promise<void> = Promise.resolve();
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        queue = queue.then(async () => {
          try {
            const req = JSON.parse(trimmed) as WireRequestEnvelope;
            const resp = await this.handleEnvelope(req);
            output.write(`${JSON.stringify(resp)}\n`);
          } catch (err) {
            const resp: WireResponseEnvelope = {
              spi: SPI_VERSION,
              id: 'parse-error',
              ok: false,
              provider: this.id,
              error: { code: 'INVALID_REQUEST', message: err instanceof Error ? err.message : String(err) },
            };
            output.write(`${JSON.stringify(resp)}\n`);
          }
        });
      });
      rl.on('close', () => {
        void queue.then(() => resolve());
      });
    });
  }

  // Sub-millisecond persistent Unix domain socket NDJSON daemon with 0700 dir and 0600 socket permissions.
  serveUnixSocket(
    socketPath?: string,
    opts?: ServeUnixSocketOptions,
  ): Promise<RunningUnixProviderServer> {
    const env = opts?.env ?? process.env;
    const baseSocketPath = socketPath
      ? path.resolve(expandTilde(socketPath, env))
      : path.join(spiRunDir(env), `${this.id}.sock`);
    const required = requiresBoundSocket(this.contract, { protocol: 'unix' });
    const binding = required ? SessionBinding.from(env) : null;
    if (required && !binding) {
      throw new Error('Messaging Unix IPC requires HARNESS_SPI_SESSION_BINDING. Use exec when unbound.');
    }
    const resolvedSocketPath = binding?.socketPath(baseSocketPath) ?? baseSocketPath;
    ensurePrivateDir(path.dirname(resolvedSocketPath));
    try {
      fs.unlinkSync(resolvedSocketPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }

    return new Promise<RunningUnixProviderServer>((resolve, reject) => {
      const connections = new Set<net.Socket>();
      const server = net.createServer((conn) => {
        connections.add(conn);
        conn.on('close', () => {
          connections.delete(conn);
        });
        conn.on('error', () => {
          // Ignore client socket teardown after reading response line
        });
        const rl = readline.createInterface({ input: conn, crlfDelay: Infinity });
        rl.on('error', () => {
          // Ignore stream teardown errors
        });
        let queue: Promise<void> = Promise.resolve();
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          queue = queue.then(async () => {
            let resp: WireResponseEnvelope;
            try {
              const req = JSON.parse(trimmed) as WireRequestEnvelope;
              const failure = binding?.verify(req, this.contract);
              resp = failure
                ? { spi: SPI_VERSION, id: req.id, ok: false, provider: this.id, error: failure }
                : await this.handleEnvelope(req);
            } catch (err) {
              resp = {
                spi: SPI_VERSION,
                id: 'parse-error',
                ok: false,
                provider: this.id,
                error: { code: 'INVALID_REQUEST', message: err instanceof Error ? err.message : String(err) },
              };
            }
            if (!conn.destroyed && conn.writable) {
              conn.write(`${JSON.stringify(resp)}\n`);
            }
          });
        });
      });

      const onStartupError = (err: Error): void => {
        reject(err);
      };
      server.once('error', onStartupError);

      let closePromise: Promise<void> | null = null;
      const closeServer = (): Promise<void> => {
        if (closePromise) return closePromise;
        closePromise = new Promise<void>((resClose) => {
          for (const c of connections) {
            try {
              c.destroy();
            } catch {
              // ignore
            }
          }
          connections.clear();
          server.close(() => {
            try {
              fs.unlinkSync(resolvedSocketPath);
            } catch {
              // ignore ENOENT
            }
            resClose();
          });
        });
        return closePromise;
      };

      server.listen(resolvedSocketPath, () => {
        server.off('error', onStartupError);
        if (process.platform !== 'win32') {
          fs.chmodSync(resolvedSocketPath, 0o600);
        }
        resolve({
          baseSocketPath,
          socketPath: resolvedSocketPath,
          providerId: this.id,
          close: closeServer,
        });
      });
    });
  }

  async runMain(
    moduleUrl?: string,
    argv?: readonly string[],
    opts?: RunProviderMainOptions,
  ): Promise<ProviderMainOutcome> {
    if (moduleUrl && opts?.force !== true && !isDirectEntrypoint(moduleUrl)) {
      return { executed: false, mode: 'imported' };
    }

    const env = opts?.env ?? process.env;
    const effectiveArgv = argv ?? process.argv.slice(2);

    if (effectiveArgv.includes('--descriptor')) {
      const output = opts?.stdout ?? process.stdout;
      const descriptor = this.buildDescriptor();
      output.write(`${JSON.stringify(descriptor, null, 2)}\n`);
      return { executed: true, mode: 'descriptor', descriptor };
    }

    if (effectiveArgv.includes('--unregister')) {
      const output = opts?.stdout ?? process.stdout;
      const unregistration = this.unregister({ env });
      output.write(`${JSON.stringify(unregistration, null, 2)}\n`);
      return { executed: true, mode: 'unregister', unregistration };
    }

    if (effectiveArgv.includes('--serve-unix')) {
      let socketFlag: string | undefined;
      for (let i = 0; i < effectiveArgv.length; i += 1) {
        const arg = effectiveArgv[i];
        if (arg === '--socket' && typeof effectiveArgv[i + 1] === 'string') {
          socketFlag = effectiveArgv[i + 1];
          i += 1;
        } else if (typeof arg === 'string' && arg.startsWith('--socket=')) {
          socketFlag = arg.slice('--socket='.length);
        }
      }

      const srv = await this.serveUnixSocket(socketFlag, { env });
      let registration: RegisterProviderResult | undefined;
      if (effectiveArgv.includes('--register')) {
        const baseDesc = this.buildDescriptor();
        const execFallback = baseDesc.exec ?? baseDesc.transports?.exec;
        const hybridDesc = this.buildHybridUnixDescriptor(srv.baseSocketPath ?? srv.socketPath, execFallback);
        registration = registerProvider(hybridDesc, { env });
      }
      opts?.onListening?.(srv);

      await waitForShutdownSignal(opts?.signal);
      await srv.close();
      return {
        executed: true,
        mode: 'serve-unix',
        socketPath: srv.socketPath,
        ...(registration ? { registration } : {}),
      };
    }

    if (effectiveArgv.includes('--register')) {
      const output = opts?.stdout ?? process.stdout;
      const registration = this.register({ env });
      output.write(`${JSON.stringify(registration, null, 2)}\n`);
      return { executed: true, mode: 'register', registration };
    }

    await this.serveStdio(opts?.stdin ?? process.stdin, opts?.stdout ?? process.stdout);
    return { executed: true, mode: 'stdio' };
  }
}

export abstract class ExecProviderBase<TContract extends SpiContractDef> extends SpiProviderBase<TContract> {
  override readonly transport = 'exec' as const;
  abstract readonly execConfig: ExecTransportConfig;

  override buildTransportFields(): Partial<ProviderDescriptor> {
    return { exec: this.execConfig };
  }
}

export class DefinedExecProvider<TContract extends SpiContractDef> extends ExecProviderBase<TContract> {
  override readonly contract: TContract['id'];
  override readonly contractVersion: string;
  override readonly id: string;
  override readonly name: string | undefined;
  override readonly version: string;
  override readonly priority: number;
  override readonly stage: string;
  override readonly contractUri: string | undefined;
  override readonly features: readonly string[];
  override readonly execConfig: ExecTransportConfig;
  readonly moduleUrl: string | undefined;
  readonly health: ProviderHealthConfig | undefined;
  readonly metadata: Record<string, unknown> | undefined;
  private readonly handlersTable: Partial<SpiOperationHandlers<TContract>>;

  constructor(spec: DefineProviderSpec<TContract>) {
    super();
    this.contract = spec.contract;
    this.contractVersion = spec.contractVersion;
    this.id = spec.id;
    this.name = spec.name;
    this.version = spec.version ?? '0.1.0';
    this.priority = spec.priority ?? 100;
    this.stage = spec.stage ?? 'default';
    this.contractUri = spec.contractUri;
    this.handlersTable = { ...spec.handlers };
    this.features = spec.features
      ? [...spec.features]
      : Object.entries(spec.handlers)
          .filter(([, fn]) => typeof fn === 'function')
          .map(([opName]) => opName);
    this.moduleUrl = spec.moduleUrl;
    const scriptPath = spec.moduleUrl ? resolveModuleFilePath(spec.moduleUrl) : undefined;
    this.execConfig =
      spec.execConfig ?? {
        command: process.execPath,
        ...(scriptPath ? { args: [scriptPath] } : process.argv[1] ? { args: [process.argv[1]] } : {}),
        ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
        ...(spec.keepAliveMs !== undefined ? { keepAliveMs: spec.keepAliveMs } : {}),
        ...(spec.pool !== undefined ? { pool: spec.pool } : {}),
      };
    this.health = spec.health ?? (scriptPath ? { mode: 'file-exists', path: scriptPath } : undefined);
    this.metadata = spec.metadata !== undefined ? { ...spec.metadata } : undefined;
  }

  protected override getHandlers(): Partial<SpiOperationHandlers<TContract>> {
    return this.handlersTable;
  }

  override buildDescriptor(overrides: Partial<ProviderDescriptor> = {}): ProviderDescriptor {
    return super.buildDescriptor({
      ...(this.health ? { health: this.health } : {}),
      ...(this.metadata ? { metadata: this.metadata } : {}),
      ...overrides,
    });
  }
}

export function defineProvider<TContract extends SpiContractDef>(
  spec: DefineProviderSpec<TContract>,
): DefinedExecProvider<TContract> {
  return new DefinedExecProvider<TContract>(spec);
}

export abstract class StaticProviderBase<TContract extends SpiContractDef> extends SpiProviderBase<TContract> {
  override readonly transport = 'static' as const;
  abstract readonly staticData: Record<string, unknown>;

  override buildTransportFields(): Partial<ProviderDescriptor> {
    return { static: this.staticData };
  }

  override handle<TOp extends SpiOperationName<TContract>>(
    op: TOp,
  ): TContract['operations'][TOp]['result'] {
    if (Object.prototype.hasOwnProperty.call(this.staticData, op)) {
      return this.staticData[op] as TContract['operations'][TOp]['result'];
    }
    this.unsupportedOp(op);
  }
}

export abstract class HybridProviderBase<TContract extends SpiContractDef> extends SpiProviderBase<TContract> {
  override readonly transport = 'hybrid' as const;
  abstract readonly stateConfig: StateTransportConfig;
  abstract readonly execConfig: ExecTransportConfig;
  abstract readonly opRouting: Record<string, readonly string[]>;
  readonly projectedOps: readonly SpiOperationName<TContract>[] = [];
  readonly mutatingOps: readonly SpiOperationName<TContract>[] = [];

  override buildTransportFields(): Partial<ProviderDescriptor> {
    return {
      transports: { state: this.stateConfig, exec: this.execConfig },
      opRouting: this.opRouting,
    };
  }

  protected async buildStateSnapshot(context: WireRequestContext = {}): Promise<Record<string, unknown>> {
    const byOp: Record<string, unknown> = {};
    for (const op of this.projectedOps) {
      const emptyParams = {} as TContract['operations'][typeof op]['params'];
      byOp[op] = await this.handle(op, emptyParams, context);
    }
    return {
      updatedAt: new Date().toISOString(),
      ...byOp,
    };
  }

  public async refreshStateSnapshot(
    context: WireRequestContext = {},
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<RefreshStateSnapshotResult> {
    if (!this.stateConfig.registryFile) {
      return {
        ok: false,
        file: null,
        projectedOps: [],
        error: 'stateConfig.registryFile is not configured',
      };
    }
    const resolvedFile = expandTilde(this.stateConfig.registryFile, env);
    const snapshot = await this.buildStateSnapshot(context);
    writeJsonAtomic(resolvedFile, snapshot);
    return {
      ok: true,
      file: resolvedFile,
      projectedOps: [...this.projectedOps],
      updatedAt: String(snapshot.updatedAt),
    };
  }

  override async handleEnvelope(raw: WireRequestEnvelope): Promise<WireResponseEnvelope> {
    const resp = await super.handleEnvelope(raw);
    if (resp.ok && typeof raw?.op === 'string' && (this.mutatingOps as readonly string[]).includes(raw.op)) {
      await this.refreshStateSnapshot(raw.context ?? {});
    }
    return resp;
  }
}
