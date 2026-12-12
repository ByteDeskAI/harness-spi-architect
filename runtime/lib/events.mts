// Contract-scoped CloudEvents pub/sub, typed SpiEventBus<TRegistry>, subscriptions, echo-loop suppressions, and audit logging.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { childEnvironment } from './invocation-policy.mts';
import fs from 'node:fs';
import path from 'node:path';
import {
  SPI_VERSION,
  assertValidContractId,
  assertValidProviderId,
  checkDescriptorPermissions,
  contractSubscriptionsDir,
  contractSuppressionsDir,
  ensurePrivateDir,
  readJsonSafe,
  spiLogsDir,
  writeJsonAtomic,
} from './paths.mts';
import type {
  ContractIdOf,
  ContractRegistryMap,
  EchoSuppression,
  EventDataOf,
  EventSubscription,
  EventTypeOf,
  SpiContractRegistry,
  SpiEventEnvelope,
} from './types.mts';

const lastDispatchByKey = new Map<string, number>();

export interface CreateSpiEventInput<TData = Record<string, unknown>> {
  readonly contract: string;
  readonly type: string;
  readonly source?: string;
  readonly subject?: string | null;
  readonly data?: TData;
  readonly correlationId?: string | null;
  readonly id?: string | null;
  readonly time?: string | null;
}

export interface RegisterSubscriptionInput {
  readonly id: string;
  readonly description?: string;
  readonly events?: readonly string[];
  readonly filter?: { readonly scopes?: readonly string[]; readonly harnesses?: readonly string[]; readonly [k: string]: unknown };
  readonly delivery: {
    readonly transport: 'exec';
    readonly command: string;
    readonly args?: readonly string[];
    readonly timeoutMs?: number;
  };
  readonly debounceMs?: number;
  readonly cooldownMs?: number;
  readonly enabled?: boolean;
}

export interface SubscriptionRecord {
  readonly subscription: EventSubscription;
  readonly file: string;
}

export interface DispatchedDelivery {
  readonly id: string;
  readonly ok: boolean;
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: string | null;
}

export interface EventDispatchResult {
  readonly ok: true;
  readonly suppressed: boolean;
  readonly dispatched: DispatchedDelivery[];
}

export interface RegisterSubscriptionResult {
  readonly ok: true;
  readonly file: string;
  readonly subscription: EventSubscription;
}

export interface UnregisterSubscriptionSuccess {
  readonly ok: true;
  readonly id: string;
  readonly contract: string;
  readonly removed: string;
}

export interface UnregisterSubscriptionFailure {
  readonly ok: false;
  readonly error: string;
}

export type UnregisterSubscriptionResult = UnregisterSubscriptionSuccess | UnregisterSubscriptionFailure;

export interface WriteSuppressionInput {
  readonly owner: string;
  readonly subjects?: readonly string[];
  readonly eventTypes?: readonly string[];
  readonly ttlMs?: number;
}

export interface WriteSuppressionResult {
  readonly ok: true;
  readonly file: string;
  readonly suppression: EchoSuppression;
}

export interface PublishedEventResult<TData = Record<string, unknown>> extends EventDispatchResult {
  readonly event: SpiEventEnvelope<TData>;
}

export interface CreateEventOptions {
  readonly source?: string;
  readonly subject?: string | null;
  readonly correlationId?: string | null;
}

export interface PublishEventOptions extends CreateEventOptions {
  readonly sync?: boolean;
  readonly ignoreCooldown?: boolean;
}

export function createSpiEvent<TData = Record<string, unknown>>({
  contract,
  type,
  source,
  subject = null,
  data,
  correlationId = null,
  id = null,
  time = null,
}: CreateSpiEventInput<TData>): SpiEventEnvelope<TData> {
  assertValidContractId(contract);
  if (typeof type !== 'string' || !type.trim()) {
    throw new Error('SPI event "type" must be a non-empty string');
  }
  return {
    spi: SPI_VERSION,
    id: id || `evt_${crypto.randomBytes(8).toString('hex')}`,
    contract,
    type: type.trim(),
    source: String(source || 'unknown'),
    time: time || new Date().toISOString(),
    subject: subject ? String(subject) : null,
    correlationId: correlationId || null,
    data: (data && typeof data === 'object' ? data : {}) as TData,
  };
}

export function listSubscriptions(
  contractId: string,
  { env = process.env }: { readonly env?: NodeJS.ProcessEnv } = {},
): SubscriptionRecord[] {
  const dir = contractSubscriptionsDir(contractId, env);
  if (!fs.existsSync(dir)) return [];
  const subs: SubscriptionRecord[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const file = path.join(dir, ent.name);
    const data = readJsonSafe<EventSubscription | null>(file, null);
    if (data && typeof data === 'object' && data.id && data.contract === contractId) {
      subs.push({ subscription: data, file });
    }
  }
  return subs;
}

export function registerSubscription(
  contractId: string,
  {
    id,
    description = '',
    events = ['*'],
    filter = {},
    delivery,
    debounceMs = 500,
    cooldownMs = 1500,
    enabled = true,
  }: RegisterSubscriptionInput,
  { env = process.env }: { readonly env?: NodeJS.ProcessEnv } = {},
): RegisterSubscriptionResult {
  assertValidContractId(contractId);
  assertValidProviderId(id);
  if (!delivery || delivery.transport !== 'exec' || typeof delivery.command !== 'string' || !delivery.command.trim()) {
    throw new Error('Subscription requires delivery: { transport: "exec", command, args[] }');
  }
  const record: EventSubscription = {
    spiVersion: SPI_VERSION,
    id,
    contract: contractId,
    enabled: Boolean(enabled),
    description: String(description || ''),
    events: Array.isArray(events) && events.length > 0 ? events.map(String) : ['*'],
    filter: filter && typeof filter === 'object' ? filter : {},
    delivery: {
      transport: 'exec',
      command: delivery.command.trim(),
      args: Array.isArray(delivery.args) ? delivery.args.map(String) : [],
      timeoutMs: Math.max(250, Number(delivery.timeoutMs) || 15000),
    },
    debounceMs: Math.max(50, Number(debounceMs) || 500),
    cooldownMs: Math.max(100, Number(cooldownMs) || 1500),
    registeredAt: new Date().toISOString(),
  };
  const file = path.join(contractSubscriptionsDir(contractId, env), `${id}.json`);
  writeJsonAtomic(file, record);
  return { ok: true, file, subscription: record };
}

export function unregisterSubscription(
  contractId: string,
  id: string,
  { env = process.env }: { readonly env?: NodeJS.ProcessEnv } = {},
): UnregisterSubscriptionResult {
  assertValidContractId(contractId);
  assertValidProviderId(id);
  const file = path.join(contractSubscriptionsDir(contractId, env), `${id}.json`);
  if (!fs.existsSync(file)) return { ok: false, error: `Subscription "${id}" not found for ${contractId}` };
  fs.unlinkSync(file);
  return { ok: true, id, contract: contractId, removed: file };
}

export function writeSuppression(
  contractId: string,
  {
    owner,
    subjects = [],
    eventTypes = ['*'],
    ttlMs = 3500,
  }: WriteSuppressionInput,
  { env = process.env }: { readonly env?: NodeJS.ProcessEnv } = {},
): WriteSuppressionResult {
  assertValidContractId(contractId);
  assertValidProviderId(owner);
  const now = Date.now();
  const payload: EchoSuppression = {
    spiVersion: SPI_VERSION,
    contract: contractId,
    owner,
    createdAt: now,
    expiresAt: now + Math.max(250, Number(ttlMs) || 3500),
    eventTypes: Array.isArray(eventTypes) && eventTypes.length > 0 ? eventTypes.map(String) : ['*'],
    subjects: subjects.map((s) => (s && typeof s === 'string' && path.isAbsolute(s) ? path.resolve(s) : String(s))),
  };
  const file = path.join(contractSuppressionsDir(contractId, env), `${owner}.json`);
  writeJsonAtomic(file, payload);
  return { ok: true, file, suppression: payload };
}

export function isEventSuppressed<TData = Record<string, unknown>>(
  event: SpiEventEnvelope<TData>,
  { env = process.env, now = Date.now() }: { readonly env?: NodeJS.ProcessEnv; readonly now?: number } = {},
): boolean {
  if (!event || !event.contract) return false;
  const dir = contractSuppressionsDir(event.contract, env);
  if (!fs.existsSync(dir)) return false;
  const subjectNorm =
    event.subject && path.isAbsolute(event.subject) ? path.resolve(event.subject) : event.subject || null;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const file = path.join(dir, ent.name);
    const data = readJsonSafe<EchoSuppression | null>(file, null);
    if (!data || typeof data.expiresAt !== 'number') continue;
    if (data.expiresAt < now) {
      try {
        fs.unlinkSync(file);
      } catch {
        // ignore cleanup race
      }
      continue;
    }
    const types = Array.isArray(data.eventTypes) ? data.eventTypes : ['*'];
    if (!types.includes('*') && !types.includes(event.type)) continue;
    const subjects = Array.isArray(data.subjects) ? data.subjects : [];
    if (subjects.includes('*') || (subjectNorm && subjects.includes(subjectNorm))) {
      return true;
    }
  }
  return false;
}

export function subscriptionMatchesEvent<TData = Record<string, unknown>>(
  sub: EventSubscription,
  event: SpiEventEnvelope<TData>,
): boolean {
  if (!sub || sub.enabled === false) return false;
  const evList = Array.isArray(sub.events) ? sub.events : ['*'];
  if (!evList.includes('*') && !evList.includes(event.type)) return false;
  const f = sub.filter || {};
  const data = (event.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>;
  if (Array.isArray(f.scopes) && f.scopes.length > 0 && !f.scopes.includes('*')) {
    const evScope = typeof data.scope === 'string' ? data.scope : 'global';
    if (!f.scopes.includes(evScope)) return false;
  }
  if (Array.isArray(f.harnesses) && f.harnesses.length > 0 && !f.harnesses.includes('*')) {
    const evHarness = typeof data.harness === 'string' ? data.harness : null;
    if (evHarness && !f.harnesses.includes(evHarness)) return false;
  }
  return true;
}

function appendEventLog(entry: Record<string, unknown>, env: NodeJS.ProcessEnv): void {
  try {
    const dir = ensurePrivateDir(spiLogsDir(env));
    fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // non-fatal
  }
}

export function dispatchContractEvent<TData = Record<string, unknown>>(
  event: SpiEventEnvelope<TData>,
  {
    env = process.env,
    sync = false,
    ignoreCooldown = false,
  }: { readonly env?: NodeJS.ProcessEnv; readonly sync?: boolean; readonly ignoreCooldown?: boolean } = {},
): EventDispatchResult {
  if (isEventSuppressed(event, { env })) {
    appendEventLog(
      {
        timestamp: new Date().toISOString(),
        status: 'suppressed',
        eventId: event.id,
        contract: event.contract,
        type: event.type,
        subject: event.subject,
      },
      env,
    );
    return { ok: true, suppressed: true, dispatched: [] };
  }

  const subs = listSubscriptions(event.contract, { env });
  const now = Date.now();
  const dispatched: DispatchedDelivery[] = [];

  for (const { subscription: sub, file } of subs) {
    if (!subscriptionMatchesEvent(sub, event)) continue;
    const perm = checkDescriptorPermissions(file);
    if (!perm.ok) {
      dispatched.push({ id: sub.id, ok: false, error: perm.reason });
      continue;
    }
    const key = `${event.contract}:${sub.id}`;
    const last = lastDispatchByKey.get(key) || 0;
    if (!sync && !ignoreCooldown && now - last < (sub.cooldownMs || 1500)) continue;
    lastDispatchByKey.set(key, now);

    const payload = `${JSON.stringify(event)}\n`;
    const childEnv: NodeJS.ProcessEnv = {
      ...childEnvironment(env),
      HARNESS_SPI_VERSION: SPI_VERSION,
      HARNESS_SPI_CONTRACT: event.contract,
      HARNESS_SPI_EVENT_TYPE: event.type,
      HARNESS_SPI_EVENT_ID: event.id,
      HARNESS_SPI_SOURCE: event.source,
      HARNESS_SPI_SUBJECT: event.subject || '',
    };

    if (sync) {
      const res = spawnSync(sub.delivery.command, sub.delivery.args ? [...sub.delivery.args] : [], {
        env: childEnv,
        input: payload,
        encoding: 'utf8',
        timeout: sub.delivery.timeoutMs || 15000,
        shell: false,
      });
      const rec: DispatchedDelivery = {
        id: sub.id,
        ok: res.status === 0 && !res.error,
        exitCode: res.status,
        stdout: (res.stdout || '').trim(),
        stderr: (res.stderr || '').trim(),
        error: res.error ? res.error.message : null,
      };
      dispatched.push(rec);
      appendEventLog(
        {
          timestamp: new Date().toISOString(),
          status: rec.ok ? 'delivered' : 'failed',
          subscriber: sub.id,
          eventId: event.id,
          contract: event.contract,
          type: event.type,
        },
        env,
      );
    } else {
      try {
        const child = spawn(sub.delivery.command, sub.delivery.args ? [...sub.delivery.args] : [], {
          env: childEnv,
          stdio: ['pipe', 'ignore', 'ignore'],
          detached: true,
          shell: false,
        });
        const reportFailure = (): void => appendEventLog({
          timestamp: new Date().toISOString(), status: 'failed', subscriber: sub.id,
          eventId: event.id, contract: event.contract, type: event.type,
        }, env);
        child.once('error', reportFailure);
        child.stdin?.once('error', reportFailure);
        child.stdin?.end(payload);
        child.unref();
        dispatched.push({ id: sub.id, ok: true, pid: child.pid });
        appendEventLog(
          {
            timestamp: new Date().toISOString(),
            status: 'spawned',
            subscriber: sub.id,
            eventId: event.id,
            contract: event.contract,
            type: event.type,
          },
          env,
        );
      } catch (err) {
        dispatched.push({ id: sub.id, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  return { ok: true, suppressed: false, dispatched };
}

/**
 * Strongly-typed CloudEvents pub/sub bus bound to a contract registry.
 */
export class SpiEventBus<TRegistry extends ContractRegistryMap<TRegistry> = SpiContractRegistry> {
  private readonly env: NodeJS.ProcessEnv;
  private readonly defaultSource: string;

  constructor({ env = process.env, source = 'harness-spi' }: { readonly env?: NodeJS.ProcessEnv; readonly source?: string } = {}) {
    this.env = env;
    this.defaultSource = source;
  }

  create<TContract extends ContractIdOf<TRegistry>, TType extends EventTypeOf<TRegistry, TContract>>(
    contract: TContract,
    type: TType,
    data: EventDataOf<TRegistry, TContract, TType>,
    opts: CreateEventOptions = {},
  ): SpiEventEnvelope<EventDataOf<TRegistry, TContract, TType>> {
    return createSpiEvent({
      contract,
      type,
      source: opts.source ?? this.defaultSource,
      subject: opts.subject ?? null,
      correlationId: opts.correlationId ?? null,
      data,
    });
  }

  publish<TContract extends ContractIdOf<TRegistry>, TType extends EventTypeOf<TRegistry, TContract>>(
    contract: TContract,
    type: TType,
    data: EventDataOf<TRegistry, TContract, TType>,
    opts: PublishEventOptions = {},
  ): PublishedEventResult<EventDataOf<TRegistry, TContract, TType>> {
    const event = this.create(contract, type, data, opts);
    const dispatched = dispatchContractEvent(event, {
      env: this.env,
      sync: opts.sync ?? false,
      ignoreCooldown: opts.ignoreCooldown ?? false,
    });
    return { ...dispatched, event };
  }

  subscribe(contractId: string, input: RegisterSubscriptionInput): RegisterSubscriptionResult {
    return registerSubscription(contractId, input, { env: this.env });
  }

  unsubscribe(contractId: string, id: string): UnregisterSubscriptionResult {
    return unregisterSubscription(contractId, id, { env: this.env });
  }

  listSubscriptions(contractId: string): SubscriptionRecord[] {
    return listSubscriptions(contractId, { env: this.env });
  }

  suppress(contractId: string, opts: WriteSuppressionInput): WriteSuppressionResult {
    return writeSuppression(contractId, opts, { env: this.env });
  }
}
