// Flagship Extensible TypeScript Client & Builder for Harness SPI v0.4.
// Unites IoC Container, Typed Contract Ports, Pluggable Transports, Pipeline Strategies,
// Middleware, Authoritative URI Scheme Handlers, Pluggable Validators, Catalog Client, TCK Runner, and Event Bus.

import { SpiCatalogClient } from './catalog-client.mts';
import {
  SpiContainer,
  SpiContainerBuilder,
  SingletonBinding,
  type SingletonCallOptions,
  clearContainerCache,
  type SpiContractInvoker,
} from './container.mts';
import { SpiEventBus } from './events.mts';
import {
  ExecWorkerPool,
  closeAllExecPools,
  defaultExecWorkerPool,
  getExecPoolStats,
  type ExecPoolStats,
} from './exec-pool.mts';
import { SpiPathResolver } from './paths.mts';
import {
  CollectionPort,
  PipelinePort,
  SingletonPort,
  type ContractPortOptions,
  type FallbackFn,
  type FallbackInfo,
  type PipelineCallOptions,
  type PipelinePortOptions,
  type SingletonPortOptions,
  type SpiContractPort,
} from './ports.mts';
import {
  DefinedExecProvider,
  ExecProviderBase,
  HybridProviderBase,
  SpiOperationError,
  SpiProviderBase,
  StaticProviderBase,
  defineProvider,
  isDirectEntrypoint,
  type DefineProviderSpec,
  type ProviderMainMode,
  type ProviderMainOutcome,
  type RefreshStateSnapshotFailure,
  type RefreshStateSnapshotResult,
  type RefreshStateSnapshotSuccess,
  type RegisterProviderOptions,
  type RunProviderMainOptions,
  type RunningUnixProviderServer,
  type ServeUnixSocketOptions,
  type SpiOperationHandler,
  type SpiOperationHandlers,
  type SpiOperationName,
  type UnregisterProviderOptions,
} from './provider-base.mts';
import { SemverRange, SemverVersion } from './semver.mts';
import {
  CircuitBreakerMiddleware,
  DlpRedactChainStrategy,
  FailFastDenyStrategy,
  FirstMatchStrategy,
  ParallelFailFastDenyStrategy,
  PipelineStrategyRegistry,
  SpiPipelineStrategy,
  TransformChainStrategy,
  type RegisteredPipelineStrategy,
  type SpiInvocationMiddleware,
} from './strategies.mts';
import { SpiTckRunner } from './tck.mts';
import {
  ExecTransport,
  IpcTransport,
  SpiTransport,
  StateTransport,
  StaticTransport,
  TransportRegistry,
  type RegisteredSpiTransport,
} from './transports.mts';
import type {
  AnyInjectedProviderEntry,
  ContractIdOf,
  ContractRegistryMap,
  DynamicInjectedProviderEntry,
  InjectedProviderEntry,
  SpiContractDef,
  SpiContractRegistry,
} from './types.mts';
import {
  ContractUriResolver,
  DirectHttpUriHandler,
  DomainUriHandler,
  FileUriHandler,
  LocalRegistryUriHandler,
  RegistryUriHandler,
  SpiUriSchemeHandler,
} from './uri-resolver.mts';
import {
  SpiValidationRule,
  SpiValidator,
  type CapabilitiesValidationSubject,
  type ContractValidationSubject,
  type DescriptorValidationSubject,
} from './validators.mts';

export { InboxReader, MessagingPort, type InboxPage, type InboxReaderOptions, type MessagingPortOptions } from './messaging.mts';
export {
  OperatorMentionListener, type OperatorMentionListenerOptions, type OperatorMentionMessage, type OperatorMentionNotice,
} from './operator-mentions.mts';

export {
  // Flagship & Core Runtime
  SpiContainer,
  SpiContainerBuilder,
  SingletonBinding,
  clearContainerCache,
  SpiPathResolver,
  SpiCatalogClient,
  SpiTckRunner,
  SpiEventBus,
  // Warm Exec Worker Pool
  ExecWorkerPool,
  defaultExecWorkerPool,
  closeAllExecPools,
  getExecPoolStats,
  // SemVer Value Objects
  SemverVersion,
  SemverRange,
  // Typed Ports (Consumer Base Classes)
  CollectionPort,
  PipelinePort,
  SingletonPort,
  // Provider Base Classes & Zero-Boilerplate Factory
  SpiProviderBase,
  ExecProviderBase,
  DefinedExecProvider,
  StaticProviderBase,
  HybridProviderBase,
  SpiOperationError,
  defineProvider,
  isDirectEntrypoint,
  // Pluggable Transports
  SpiTransport,
  StaticTransport,
  StateTransport,
  ExecTransport,
  IpcTransport,
  TransportRegistry,
  // Pluggable Pipeline Strategies & Middleware
  SpiPipelineStrategy,
  FailFastDenyStrategy,
  ParallelFailFastDenyStrategy,
  TransformChainStrategy,
  DlpRedactChainStrategy,
  FirstMatchStrategy,
  PipelineStrategyRegistry,
  CircuitBreakerMiddleware,
  // Pluggable URI Scheme Handlers
  ContractUriResolver,
  SpiUriSchemeHandler,
  FileUriHandler,
  DirectHttpUriHandler,
  LocalRegistryUriHandler,
  DomainUriHandler,
  RegistryUriHandler,
  // Pluggable Validation Rules
  SpiValidator,
  SpiValidationRule,
};

export type {
  ContractPortOptions,
  DefineProviderSpec,
  ExecPoolStats,
  FallbackFn,
  FallbackInfo,
  PipelineCallOptions,
  PipelinePortOptions,
  ProviderMainMode,
  ProviderMainOutcome,
  RefreshStateSnapshotFailure,
  RefreshStateSnapshotResult,
  RefreshStateSnapshotSuccess,
  RegisterProviderOptions,
  RegisteredPipelineStrategy,
  RegisteredSpiTransport,
  RunProviderMainOptions,
  RunningUnixProviderServer,
  ServeUnixSocketOptions,
  SingletonCallOptions,
  SingletonPortOptions,
  SpiContractInvoker,
  SpiContractPort,
  SpiInvocationMiddleware,
  SpiOperationHandler,
  SpiOperationHandlers,
  SpiOperationName,
  UnregisterProviderOptions,
};

export interface HarnessSpiClientOptions<TRegistry extends ContractRegistryMap<TRegistry> = SpiContractRegistry> {
  readonly env?: NodeJS.ProcessEnv;
  readonly workspaceRoot?: string | null;
  readonly caller?: string;
  readonly container?: SpiContainer<TRegistry>;
  readonly uris?: ContractUriResolver;
  readonly catalog?: SpiCatalogClient;
  readonly validator?: SpiValidator;
  readonly tck?: SpiTckRunner;
  readonly events?: SpiEventBus<TRegistry>;
}

/**
 * Fluent Builder for `HarnessSpiClient<TRegistry>`.
 * Plug in custom transports, pipeline strategies, middleware, URI scheme handlers,
 * validation rules, or in-memory test doubles cleanly via IoC.
 */
export class HarnessSpiClientBuilder<TRegistry extends ContractRegistryMap<TRegistry> = SpiContractRegistry> {
  private env: NodeJS.ProcessEnv = process.env;
  private workspaceRoot: string | null = process.cwd();
  private caller = 'harness-spi-client';
  private readonly containerBuilder = new SpiContainerBuilder<TRegistry>();
  private readonly customUriHandlers: SpiUriSchemeHandler[] = [];
  private readonly contractRules: SpiValidationRule<ContractValidationSubject>[] = [];
  private readonly descriptorRules: SpiValidationRule<DescriptorValidationSubject>[] = [];
  private readonly capabilitiesRules: SpiValidationRule<CapabilitiesValidationSubject>[] = [];

  withEnv(env: NodeJS.ProcessEnv): this {
    this.env = env;
    this.containerBuilder.withEnv(env);
    return this;
  }

  withWorkspace(workspaceRoot: string | null): this {
    this.workspaceRoot = workspaceRoot;
    this.containerBuilder.withWorkspace(workspaceRoot);
    return this;
  }

  withCaller(caller: string): this {
    this.caller = caller;
    this.containerBuilder.withCaller(caller);
    return this;
  }

  withTransport<TConfig>(transport: SpiTransport<TConfig>): this {
    this.containerBuilder.withTransport(transport);
    return this;
  }

  withPipelineStrategy<TResult>(strategy: SpiPipelineStrategy<TResult>): this {
    this.containerBuilder.withPipelineStrategy(strategy);
    return this;
  }

  withMiddleware(middleware: SpiInvocationMiddleware): this {
    this.containerBuilder.withMiddleware(middleware);
    return this;
  }

  withInjectedProvider<TContract extends ContractIdOf<TRegistry>>(
    contractId: TContract,
    provider: InjectedProviderEntry<TRegistry[TContract]>,
  ): this;
  withInjectedProvider<TContract extends SpiContractDef = SpiContractDef>(
    contractId: string,
    provider: InjectedProviderEntry<TContract> | DynamicInjectedProviderEntry,
  ): this;
  withInjectedProvider(
    contractId: string,
    provider: DynamicInjectedProviderEntry | AnyInjectedProviderEntry,
  ): this {
    this.containerBuilder.inject(contractId, provider);
    return this;
  }

  withUriHandler(handler: SpiUriSchemeHandler): this {
    this.customUriHandlers.push(handler);
    return this;
  }

  withContractValidationRule(rule: SpiValidationRule<ContractValidationSubject>): this {
    this.contractRules.push(rule);
    return this;
  }

  withDescriptorValidationRule(rule: SpiValidationRule<DescriptorValidationSubject>): this {
    this.descriptorRules.push(rule);
    return this;
  }

  withCapabilitiesValidationRule(rule: SpiValidationRule<CapabilitiesValidationSubject>): this {
    this.capabilitiesRules.push(rule);
    return this;
  }

  build(): HarnessSpiClient<TRegistry> {
    const cwd = this.workspaceRoot ?? process.cwd();
    const container = this.containerBuilder.withEnv(this.env).withWorkspace(this.workspaceRoot).withCaller(this.caller).build();

    const uris = new ContractUriResolver({ env: this.env, cwd });
    for (const h of this.customUriHandlers) uris.registerHandler(h);

    const catalog = new SpiCatalogClient({ env: this.env, uriResolver: uris });
    const tck = new SpiTckRunner({ env: this.env, workspaceRoot: cwd, catalogClient: catalog, container, uriResolver: uris });
    const validator = new SpiValidator({ env: this.env, cwd, uriResolver: uris, tckRunner: tck });
    for (const r of this.contractRules) validator.addContractRule(r);
    for (const r of this.descriptorRules) validator.addDescriptorRule(r);
    for (const r of this.capabilitiesRules) validator.addCapabilitiesRule(r);

    const events = new SpiEventBus<TRegistry>({ env: this.env, source: this.caller });

    return new HarnessSpiClient<TRegistry>({
      env: this.env,
      workspaceRoot: this.workspaceRoot,
      caller: this.caller,
      container,
      uris,
      catalog,
      validator,
      tck,
      events,
    });
  }
}

/**
 * Flagship Strongly-Typed, Pluggable TypeScript Client for Harness SPI.
 *
 * Example:
 * ```ts
 * const spi = HarnessSpiClient.builder()
 *   .withWorkspace(process.cwd())
 *   .withTransport(new MyCustomTransport())
 *   .build();
 *
 * const discovery = spi.singleton('harness-discovery@1', { contractRange: '^1.0.0' });
 * const res = await discovery.invoke('detect', { scope: 'global' });
 * // res.result is strictly typed as { detectedIds: string[]; harnesses: Record<string, HarnessInfo>; updatedAt: string | null }!
 * ```
 */
export class HarnessSpiClient<TRegistry extends ContractRegistryMap<TRegistry> = SpiContractRegistry> {
  readonly env: NodeJS.ProcessEnv;
  readonly workspaceRoot: string | null;
  readonly caller: string;
  readonly container: SpiContainer<TRegistry>;
  readonly uris: ContractUriResolver;
  readonly catalog: SpiCatalogClient;
  readonly validator: SpiValidator;
  readonly tck: SpiTckRunner;
  readonly events: SpiEventBus<TRegistry>;

  constructor(opts: HarnessSpiClientOptions<TRegistry> = {}) {
    this.env = opts.env ?? process.env;
    this.workspaceRoot = opts.workspaceRoot === undefined ? process.cwd() : opts.workspaceRoot;
    this.caller = opts.caller ?? 'harness-spi-client';
    const cwd = this.workspaceRoot ?? process.cwd();
    this.container = opts.container ?? new SpiContainer<TRegistry>({ env: this.env, workspaceRoot: this.workspaceRoot, caller: this.caller });
    this.uris = opts.uris ?? new ContractUriResolver({ env: this.env, cwd });
    this.catalog = opts.catalog ?? new SpiCatalogClient({ env: this.env, uriResolver: this.uris });
    this.tck =
      opts.tck ??
      new SpiTckRunner({
        env: this.env,
        workspaceRoot: cwd,
        catalogClient: this.catalog,
        container: this.container,
        uriResolver: this.uris,
      });
    this.validator = opts.validator ?? new SpiValidator({ env: this.env, cwd, uriResolver: this.uris, tckRunner: this.tck });
    this.events = opts.events ?? new SpiEventBus<TRegistry>({ env: this.env, source: this.caller });
  }

  static builder<TRegistry extends ContractRegistryMap<TRegistry> = SpiContractRegistry>(): HarnessSpiClientBuilder<TRegistry> {
    return new HarnessSpiClientBuilder<TRegistry>();
  }

  /** Create a strongly-typed Singleton contract port bound to this client's IoC container. */
  singleton<TContract extends ContractIdOf<TRegistry>>(
    contractId: TContract,
    opts: SingletonPortOptions<TRegistry[TContract]> = {},
  ): SingletonPort<TRegistry[TContract]> {
    return new SingletonPort<TRegistry[TContract]>(contractId, this.container, opts);
  }

  /** Create a strongly-typed Collection (fan-out) contract port bound to this client's IoC container. */
  collection<TContract extends ContractIdOf<TRegistry>>(
    contractId: TContract,
    opts: ContractPortOptions = {},
  ): CollectionPort<TRegistry[TContract]> {
    return new CollectionPort<TRegistry[TContract]>(contractId, this.container, opts);
  }

  /** Create a strongly-typed Pipeline (middleware chain) contract port bound to this client's IoC container. */
  pipeline<TContract extends ContractIdOf<TRegistry>>(
    contractId: TContract,
    opts: PipelinePortOptions<TRegistry[TContract]> = {},
  ): PipelinePort<TRegistry[TContract]> {
    return new PipelinePort<TRegistry[TContract]>(contractId, this.container, opts);
  }
}
