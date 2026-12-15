// Generic Typed Consumer Port Base Classes (`abstract class SpiContractPort<TContract>`).
// Subclass SingletonPort<T>, CollectionPort<T>, or PipelinePort<T> to create strongly typed,
// constructor-injectable domain ports with zero concrete provider coupling.
import { SingletonBinding, type SingletonCallOptions, type SpiContractInvoker } from './container.mts';
import type {
  Cardinality,
  CollectionInvocationResult,
  ExplainReport,
  FailMode,
  PipelineInvocationResult,
  PipelinePolicy,
  SingletonInvocationResult,
  SpiContractDef,
  SpiError,
} from './types.mts';

export interface ContractPortOptions {
  readonly contractRange?: string | null;
  readonly requiredFeatures?: readonly string[];
  readonly includePrerelease?: boolean;
  readonly failMode?: FailMode;
}

export interface FallbackInfo {
  readonly reason: string;
  readonly error?: SpiError;
  readonly failedProvider?: string;
}

export abstract class SpiContractPort<TContract extends SpiContractDef> {
  readonly contract: TContract['id'];
  abstract readonly cardinality: Cardinality;
  readonly contractRange: string | null;
  readonly requiredFeatures: readonly string[];
  readonly includePrerelease: boolean;
  readonly failMode: FailMode;
  protected readonly container: SpiContractInvoker;

  constructor(contract: TContract['id'], container: SpiContractInvoker, options: ContractPortOptions = {}) {
    this.contract = contract;
    this.container = container;
    this.contractRange = options.contractRange ?? null;
    this.requiredFeatures = options.requiredFeatures ?? [];
    this.includePrerelease = Boolean(options.includePrerelease);
    this.failMode = options.failMode ?? 'fail-open';
  }

  explain(): ExplainReport {
    return this.container.explain(this.contract, {
      cardinality: this.cardinality,
      contractRange: this.contractRange,
      requiredFeatures: this.requiredFeatures,
      includePrerelease: this.includePrerelease,
    });
  }
}

export type FallbackFn<TContract extends SpiContractDef> = <
  TOp extends Extract<keyof TContract['operations'], string>,
>(
  op: TOp,
  params: TContract['operations'][TOp]['params'],
  info: FallbackInfo,
) => Promise<TContract['operations'][TOp]['result']> | TContract['operations'][TOp]['result'];

export interface SingletonPortOptions<TContract extends SpiContractDef> extends ContractPortOptions {
  readonly fallback?: FallbackFn<TContract>;
}

export class SingletonPort<TContract extends SpiContractDef> extends SpiContractPort<TContract> {
  override readonly cardinality = 'singleton' as const;
  #binding?: SingletonBinding;
  private fallbackFn?: FallbackFn<TContract>;

  constructor(
    contract: TContract['id'],
    container: SpiContractInvoker,
    options: SingletonPortOptions<TContract> = {},
  ) {
    super(contract, container, options);
    this.fallbackFn = options.fallback;
  }

  withFallback(fallback: FallbackFn<TContract>): this {
    this.fallbackFn = fallback;
    return this;
  }

  /** Pin the next selected provider for this port's lifetime, including calls from subclasses. */
  pinProvider(): this {
    this.#binding ??= new SingletonBinding();
    return this;
  }

  invoke<TOp extends Extract<keyof TContract['operations'], string>>(
    op: TOp,
    params: TContract['operations'][TOp]['params'],
    options: SingletonCallOptions = {},
  ): Promise<SingletonInvocationResult<TContract['operations'][TOp]['result']>> {
    return this.container.invokeSingleton<TContract['operations'][TOp]['result']>(
      this.contract,
      op,
      params as Record<string, unknown>,
      {
        binding: this.#binding ?? options.binding,
        contractRange: this.contractRange,
        requiredFeatures: this.requiredFeatures,
        includePrerelease: this.includePrerelease,
        failMode: this.failMode,
        fallback: this.fallbackFn
          ? (fbOp, fbParams, info) => this.fallbackFn!(fbOp as TOp, fbParams as TContract['operations'][TOp]['params'], info)
          : undefined,
      },
    );
  }
}

export class CollectionPort<TContract extends SpiContractDef> extends SpiContractPort<TContract> {
  override readonly cardinality = 'collection' as const;

  invoke<TOp extends Extract<keyof TContract['operations'], string>>(
    op: TOp,
    params: TContract['operations'][TOp]['params'],
  ): Promise<CollectionInvocationResult<TContract['operations'][TOp]['result']>> {
    return this.container.invokeCollection<TContract['operations'][TOp]['result']>(
      this.contract,
      op,
      params as Record<string, unknown>,
      {
        contractRange: this.contractRange,
        requiredFeatures: this.requiredFeatures,
        includePrerelease: this.includePrerelease,
      },
    );
  }
}

export interface PipelinePortOptions<TContract extends SpiContractDef> extends ContractPortOptions {
  readonly policy?: PipelinePolicy;
  readonly operationPolicies?: Partial<Record<Extract<keyof TContract['operations'], string>, PipelinePolicy>>;
  readonly fallback?: FallbackFn<TContract>;
}

export interface PipelineCallOptions {
  readonly policy?: PipelinePolicy;
}

export class PipelinePort<TContract extends SpiContractDef> extends SpiContractPort<TContract> {
  override readonly cardinality = 'pipeline' as const;
  readonly policy: PipelinePolicy;
  readonly operationPolicies?: Partial<Record<Extract<keyof TContract['operations'], string>, PipelinePolicy>>;
  private readonly opts: PipelinePortOptions<TContract>;
  private fallbackFn?: FallbackFn<TContract>;

  constructor(
    contract: TContract['id'],
    container: SpiContractInvoker,
    options: PipelinePortOptions<TContract> = {},
  ) {
    super(contract, container, { failMode: 'fail-closed', ...options });
    this.opts = options;
    this.policy = options.policy ?? 'fail-fast-deny';
    this.operationPolicies = options.operationPolicies;
    this.fallbackFn = options.fallback;
  }

  withFallback(fallback: FallbackFn<TContract>): this {
    this.fallbackFn = fallback;
    return this;
  }

  invoke<TOp extends Extract<keyof TContract['operations'], string>>(
    op: TOp,
    params: TContract['operations'][TOp]['params'],
    callOpts?: PipelineCallOptions,
  ): Promise<PipelineInvocationResult<TContract['operations'][TOp]['result']>> {
    const policy: PipelinePolicy =
      callOpts?.policy ??
      this.opts.operationPolicies?.[op] ??
      this.opts.policy ??
      (this.contract === 'dlp-sanitizer@0.1' && op === 'redact-payload'
        ? 'dlp-redact-chain'
        : this.policy);
    return this.container.invokePipeline<TContract['operations'][TOp]['result']>(
      this.contract,
      op,
      params as Record<string, unknown>,
      {
        policy,
        failMode: this.failMode,
        contractRange: this.contractRange,
        requiredFeatures: this.requiredFeatures,
        includePrerelease: this.includePrerelease,
        fallback: this.fallbackFn
          ? (fbOp, fbParams, info) => this.fallbackFn!(fbOp as TOp, fbParams as TContract['operations'][TOp]['params'], info)
          : undefined,
      },
    );
  }
}
