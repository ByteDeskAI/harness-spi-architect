// Standalone module copied into the target workspace. The host owns caller
// authentication, provider wiring, schema validators and external isolation.
import { types } from 'node:util';

export interface KernelPolicy {
  readonly contract: string;
  readonly contractVersion?: string;
  readonly op: string;
  readonly provider: string;
  readonly callers: readonly string[];
  readonly boundary: 'internal' | 'external';
  readonly guards: readonly string[];
  readonly redactors: readonly string[];
  readonly timeoutMs: number;
}

export interface KernelRequest<I> {
  readonly caller: string;
  readonly contract: string;
  readonly op: string;
  readonly provider: string;
  readonly params: I;
}

export interface KernelContext extends Omit<KernelRequest<never>, 'params'> {
  readonly boundary: KernelPolicy['boundary'];
  readonly direction: 'request' | 'response';
  readonly signal: AbortSignal;
}

type MaybePromise<T> = T | Promise<T>;
type Validator<T> = (value: unknown) => value is T;
export interface GuardVerdict {
  readonly decision: 'allow' | 'ask' | 'deny';
  readonly failClosed?: boolean;
}
export type Redaction<T> =
  | { readonly clean: true; readonly redactedPayload: T }
  | { readonly clean: false };

export interface KernelGuard<T> {
  readonly id: string;
  evaluate(context: KernelContext, payload: T): MaybePromise<GuardVerdict>;
}

export interface KernelRedactor<T> {
  readonly id: string;
  redact(context: KernelContext, payload: T): MaybePromise<Redaction<T>>;
}

export interface InternalProvider<I, O> {
  readonly id: string;
  invoke(op: string, params: I, context: KernelContext): MaybePromise<O>;
}

/** Trusted host adapter. It must enforce the sandbox and cancel on signal. */
export interface IsolatedTransport<I, O> {
  readonly id: string;
  invokeIsolated(op: string, params: I, context: KernelContext): MaybePromise<O>;
}

export interface KernelPorts<I, O> {
  readonly input: Validator<I>;
  readonly output: Validator<O>;
  readonly guards: readonly KernelGuard<I | O>[];
  readonly redactors: readonly KernelRedactor<I | O>[];
  readonly internal?: InternalProvider<I, O>;
  readonly isolated?: IsolatedTransport<I, O>;
}

export type ConfigurationError = 'INVALID_POLICY' | 'MISSING_VALIDATOR' | 'MISSING_GUARD'
  | 'MISSING_REDACTOR' | 'PROVIDER_UNAVAILABLE' | 'ISOLATION_REQUIRED';
export type KernelErrorCode = ConfigurationError | 'PERMISSION_DENIED' | 'INVALID_INPUT'
  | 'INVALID_OUTPUT' | 'GUARD_DENIED' | 'REDACTION_DENIED' | 'PROVIDER_FAILED' | 'TIMEOUT';

export interface KernelError { readonly code: KernelErrorCode }
export type KernelHealth = { readonly ok: true } | { readonly ok: false; readonly error: KernelError };
export type KernelStage = 'authorize' | 'input' | 'request-guard' | 'request-redaction'
  | 'dispatch' | 'output' | 'response-guard' | 'response-redaction' | 'complete';

export interface KernelTrace {
  readonly stages: readonly KernelStage[];
  readonly durationMs: number;
}

export type KernelResult<O> =
  | { readonly ok: true; readonly result: O; readonly trace: KernelTrace }
  | { readonly ok: false; readonly error: KernelError; readonly trace: KernelTrace };

/** Structural adapter for Harness SPI DynamicInjectedProvider. All parameters
 * crossing this wire boundary undergo the same checks as direct invocations. */
export interface KernelInjectedProvider<O> {
  readonly id: string;
  readonly contractVersion?: string;
  invoke(op: string, params: unknown): Promise<O>;
}

export interface Kernel<I, O> {
  /** Validates local wiring only. Does not run providers or certify isolation. */
  health(): KernelHealth;
  invoke(request: KernelRequest<I>): Promise<KernelResult<O>>;
  /** Bind the authenticated identity once, outside the caller-controlled payload.
   * Inject under policy.contract and use fail-closed with no SPI fallback. */
  asProvider(caller: string): KernelInjectedProvider<O>;
}

const contractId = /^(?:(?:@[a-z0-9][a-z0-9-]{0,38}|local|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)\/)?[a-z][a-z0-9-]{1,62}@(?:[1-9][0-9]*|0\.(?:0|[1-9][0-9]*))$/;
const name = /^[A-Za-z0-9@][A-Za-z0-9_./:@-]{0,127}$/;

function uniqueNames(ids: readonly string[]): boolean {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= 1024 &&
    new Set(ids).size === ids.length &&
    Array.from(ids).every(id => typeof id === 'string' && name.test(id));
}

function validPolicy(policy: KernelPolicy): boolean {
  const { contract, contractVersion, op, provider, callers, boundary, timeoutMs } = policy;
  if (typeof contract !== 'string' || !contractId.test(contract) ||
      typeof op !== 'string' || !name.test(op) ||
      typeof provider !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(provider) || provider.includes('..') ||
      !uniqueNames(callers) || (boundary !== 'internal' && boundary !== 'external') ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) return false;
  if (contractVersion === undefined) return true;
  const epoch = contract.slice(contract.lastIndexOf('@') + 1);
  return typeof contractVersion === 'string' && contractVersion.startsWith(epoch + '.') &&
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(contractVersion);
}

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
interface SnapshotBudget { remaining: number }

// Snapshot *before* validation. Neither an accessor, a custom serializer nor a
// caller mutating its input while a guard awaits can change the dispatched data.
function snapshot(value: unknown, depth = 0, budget: SnapshotBudget = { remaining: 65_536 }): Json {
  // Count the expanded tree, including repeated references from in-process code.
  if (--budget.remaining < 0) throw new TypeError();
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object' || depth > 64 || types.isProxy(value)) throw new TypeError();
  const array = Array.isArray(value);
  const proto: unknown = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw new TypeError();
  const entries: [string, Json][] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === 'length') continue;
    if (typeof key !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(key) ||
        (array && key !== String(entries.length))) throw new TypeError();
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !Object.hasOwn(field, 'value')) throw new TypeError();
    entries.push([key, snapshot(field.value, depth + 1, budget)]);
  }
  if (array) {
    if (entries.length !== value.length) throw new TypeError();
    return Object.freeze(entries.map(([, item]) => item));
  }
  return Object.freeze(Object.fromEntries(entries));
}

function validated<T>(value: unknown, check: Validator<T>): T {
  const data = snapshot(value);
  if (check(data) !== true) throw new TypeError();
  return data;
}

interface Identified { readonly id: string }

// Resolve once at construction. An extra registered port must never stand in
// for a missing, duplicate or unavailable required stage.
function select<T extends Identified>(ids: readonly string[], available: readonly T[]): T[] | null {
  if (!uniqueNames(ids) || !Array.isArray(available)) return null;
  const byId = new Map<string, T>();
  for (const item of available) {
    if (!item || byId.has(item.id)) return null;
    byId.set(item.id, item);
  }
  const selected: T[] = [];
  for (const id of ids) {
    const item = byId.get(id);
    if (!item) return null;
    selected.push(item);
  }
  return selected;
}

interface Wiring<I, O> {
  readonly policy: KernelPolicy;
  readonly input: Validator<I>;
  readonly output: Validator<O>;
  readonly guards: readonly KernelGuard<I | O>['evaluate'][];
  readonly redactors: readonly KernelRedactor<I | O>['redact'][];
  readonly dispatch: InternalProvider<I, O>['invoke'];
}

function wire<I, O>(config: KernelPolicy, ports: KernelPorts<I, O>): Wiring<I, O> | ConfigurationError {
  const policy: KernelPolicy = {
    ...config,
    callers: Array.isArray(config.callers) ? Array.from(config.callers) : [],
    guards: Array.isArray(config.guards) ? Array.from(config.guards) : [],
    redactors: Array.isArray(config.redactors) ? Array.from(config.redactors) : [],
  };
  if (!validPolicy(policy)) return 'INVALID_POLICY';
  if (typeof ports?.input !== 'function' || typeof ports.output !== 'function') return 'MISSING_VALIDATOR';
  const guards = select(policy.guards, ports.guards);
  if (!guards || guards.some(g => typeof g.evaluate !== 'function')) return 'MISSING_GUARD';
  const redactors = select(policy.redactors, ports.redactors);
  if (!redactors || redactors.some(r => typeof r.redact !== 'function')) return 'MISSING_REDACTOR';
  let dispatch: InternalProvider<I, O>['invoke'];
  if (policy.boundary === 'external') {
    if (ports.isolated?.id !== policy.provider || typeof ports.isolated.invokeIsolated !== 'function') {
      return 'ISOLATION_REQUIRED';
    }
    dispatch = ports.isolated.invokeIsolated.bind(ports.isolated);
  } else {
    if (ports.internal?.id !== policy.provider || typeof ports.internal.invoke !== 'function') {
      return 'PROVIDER_UNAVAILABLE';
    }
    dispatch = ports.internal.invoke.bind(ports.internal);
  }
  return {
    policy, input: ports.input, output: ports.output, dispatch,
    guards: guards.map(g => g.evaluate.bind(g)),
    redactors: redactors.map(r => r.redact.bind(r)),
  };
}

function configure<I, O>(policy: KernelPolicy, ports: KernelPorts<I, O>): Wiring<I, O> | ConfigurationError {
  try {
    return wire(policy, ports);
  } catch {
    return 'INVALID_POLICY';
  }
}

/** Single end-to-end budget. The controller signals cancellation to cooperative
 * providers. Only the host's isolation adapter can interrupt untrusted work. */
class Deadline {
  readonly controller = new AbortController();
  readonly #limit: number;
  readonly #timer: ReturnType<typeof setTimeout>;
  readonly #timeout: Promise<never>;

  constructor(start: number, timeoutMs: number) {
    this.#limit = start + timeoutMs;
    this.#timeout = new Promise<never>((_, reject) => {
      this.controller.signal.addEventListener('abort', () => reject(new Error('TIMEOUT')), { once: true });
    });
    this.#timer = setTimeout(() => this.controller.abort(), timeoutMs);
  }

  expired(): boolean {
    return this.controller.signal.aborted || performance.now() >= this.#limit;
  }

  async run<T>(action: () => MaybePromise<T>): Promise<T> {
    if (this.expired()) throw new Error('TIMEOUT');
    const result = await Promise.race([action(), this.#timeout]);
    if (this.expired()) throw new Error('TIMEOUT');
    return result;
  }

  close(): void { clearTimeout(this.#timer); }
}

async function execute<I, O>(
  wiring: Wiring<I, O> | ConfigurationError, request: KernelRequest<unknown>,
): Promise<KernelResult<O>> {
  const start = performance.now();
  const stages: KernelStage[] = ['authorize'];
  const trace = (): KernelTrace => ({ stages, durationMs: Math.round(performance.now() - start) });
  const denied = (code: KernelErrorCode): KernelResult<O> => ({ ok: false, error: { code }, trace: trace() });
  if (typeof wiring === 'string') return denied(wiring);

  const { policy, input, output, guards, redactors, dispatch } = wiring;
  const { contract, provider, op, boundary, timeoutMs } = policy;
  let code: KernelErrorCode = 'PERMISSION_DENIED';
  const deadline = new Deadline(start, timeoutMs);
  try {
    const caller = request.caller;
    if (request.contract !== contract || request.provider !== provider || request.op !== op ||
        !policy.callers.includes(caller)) return denied(code);
    const context = (direction: KernelContext['direction']): KernelContext =>
      Object.freeze({ caller, contract, provider, op, boundary, direction, signal: deadline.controller.signal });

    async function protect<T extends I | O>(raw: unknown, check: Validator<T>, ctx: KernelContext): Promise<T> {
      const outgoing = ctx.direction === 'request';
      code = outgoing ? 'INVALID_INPUT' : 'INVALID_OUTPUT';
      stages.push(outgoing ? 'input' : 'output');
      let payload = validated(raw, check);
      stages.push(outgoing ? 'request-guard' : 'response-guard');
      code = 'GUARD_DENIED';
      for (const evaluate of guards) {
        const verdict = await deadline.run(() => evaluate(ctx, payload));
        if (!Object.hasOwn(verdict, 'decision') || verdict.decision !== 'allow' || verdict.failClosed) throw new Error();
      }
      stages.push(outgoing ? 'request-redaction' : 'response-redaction');
      code = 'REDACTION_DENIED';
      for (const redact of redactors) {
        const result = await deadline.run(() => redact(ctx, payload));
        if (!Object.hasOwn(result, 'clean') || result.clean !== true ||
            !Object.hasOwn(result, 'redactedPayload')) throw new Error();
        payload = validated(result.redactedPayload, check);
      }
      return payload;
    }

    const outbound = context('request');
    const params = await protect(request.params, input, outbound);
    stages.push('dispatch');
    code = 'PROVIDER_FAILED';
    const response = await deadline.run(() => dispatch(op, params, outbound));
    const result = await protect(response, output, context('response'));
    if (deadline.expired()) return denied('TIMEOUT');
    stages.push('complete');
    return { ok: true, result, trace: trace() };
  } catch {
    return denied(deadline.expired() ? 'TIMEOUT' : code);
  } finally {
    deadline.close();
  }
}

/** One pinned contract operation per instance. There is no auto-resolution,
 * fallback provider, environment override, or implicit command execution. */
export function createKernel<I, O>(policy: KernelPolicy, ports: KernelPorts<I, O>): Kernel<I, O> {
  const wiring = configure(policy, ports);
  const invoke = (request: KernelRequest<I>): Promise<KernelResult<O>> => execute(wiring, request);
  function health(): KernelHealth {
    return typeof wiring === 'string' ? { ok: false, error: { code: wiring } } : { ok: true };
  }
  function asProvider(caller: string): KernelInjectedProvider<O> {
    if (typeof wiring === 'string') throw new Error(wiring);
    const { contract, provider, contractVersion } = wiring.policy;
    async function invoke(op: string, params: unknown): Promise<O> {
      const outcome = await execute(wiring, { caller, contract, op, provider, params });
      if (!outcome.ok) throw new Error(outcome.error.code);
      return outcome.result;
    }
    return Object.freeze({ id: provider, ...(contractVersion ? { contractVersion } : {}), invoke });
  }
  return Object.freeze({ health, invoke, asProvider });
}
