// A small feature-gated consumer port for message providers. The host owns its
// checkpoint, wake policy, and session lifecycle. Events are advisory only.
import type { SpiContractInvoker } from './container.mts';
import type { PublishedEventResult, SpiEventBus } from './events.mts';
import type {
  AgentMessagingAckParams,
  AgentMessagingAckResult,
  AgentMessagingV1,
  AgentMessagingV1AskParams,
  AgentMessagingV1AskResult,
  AgentMessagingV1InboxParams,
  AgentMessagingV1InboxResult,
  AgentMessagingV1OutstandingResult,
  AgentMessagingV1ReplyParams,
  AgentMessagingV1ReplyResult,
  AgentMessagingV1SendParams,
  AgentMessagingV1SendResult,
} from './generated-contracts.mts';
import { SingletonPort } from './ports.mts';
import { messageHint, type MessageHint } from './message-hints.mts';
import type { SingletonInvocationResult } from './types.mts';

const CONTRACT = 'agent-messaging@1';
const features = ['status', 'send', 'inbox', 'ack', 'conversations', 'cursor', 'dispositions'] as const;
const directed = {
  contractRange: '^1.3.0',
  requiredFeatures: [...features, 'mentions'],
  failMode: 'fail-closed',
} as const;

export interface MessagingPortOptions {
  /** Select a mentions provider for the full conversation, including status and outstanding. */
  readonly requireMentions?: boolean;
}

export class MessagingPort extends SingletonPort<AgentMessagingV1> {
  constructor(container: SpiContractInvoker, options: MessagingPortOptions = {}) {
    super(CONTRACT, container, options.requireMentions ? directed : {
      contractRange: '^1.2.0',
      requiredFeatures: features,
      failMode: 'fail-closed',
    });
  }

  send(input: AgentMessagingV1SendParams): Promise<SingletonInvocationResult<AgentMessagingV1SendResult>> {
    return this.invoke('send', input);
  }

  ask(input: AgentMessagingV1AskParams): Promise<SingletonInvocationResult<AgentMessagingV1AskResult>> {
    return this.invoke('ask', input);
  }

  reply(input: AgentMessagingV1ReplyParams): Promise<SingletonInvocationResult<AgentMessagingV1ReplyResult>> {
    return this.invoke('reply', input);
  }

  outstanding(): Promise<SingletonInvocationResult<AgentMessagingV1OutstandingResult>> {
    return this.invoke('outstanding', {});
  }

  ack(input: AgentMessagingAckParams): Promise<SingletonInvocationResult<AgentMessagingAckResult>> {
    return this.invoke('ack', input);
  }

  readChanges(input: AgentMessagingV1InboxParams = {}): Promise<SingletonInvocationResult<AgentMessagingV1InboxResult>> {
    return this.invoke('inbox', input);
  }

  onMessageReceived(
    event: unknown,
    input: AgentMessagingV1InboxParams = {},
  ): Promise<SingletonInvocationResult<AgentMessagingV1InboxResult>> {
    messageHint(event);
    return this.readChanges(input);
  }

  notify(event: unknown, events: SpiEventBus): PublishedEventResult<MessageHint> {
    return events.publish(CONTRACT, 'message.received', messageHint(event));
  }
}

/** The host commits its own per-session checkpoint after accepting the page. */
export interface InboxPage {
  readonly messages: ReadonlyArray<AgentMessagingV1InboxResult['messages'][number]>;
  readonly nextCursor: string;
}

export interface InboxReaderOptions extends AgentMessagingV1InboxParams {
  readonly accept: (page: InboxPage) => Promise<void>;
  readonly signal?: AbortSignal;
}

type InboxSource = Pick<MessagingPort, 'readChanges'>;

/** Serialize reads for one session, coalescing wake hints during a read into
 * one subsequent reconciliation. No timer, event source or storage is owned here. */
export class InboxReader {
  readonly #source: InboxSource;
  readonly #options: InboxReaderOptions;
  readonly #limit: number;
  #cursor?: string;
  #reading?: Promise<void>;
  #requested = false;

  constructor(source: InboxSource, options: InboxReaderOptions) {
    this.#source = source;
    this.#options = { ...options };
    this.#limit = options.limit ?? 20;
    if (!Number.isSafeInteger(this.#limit) || this.#limit < 1) throw new RangeError('Invalid inbox page size');
    this.#cursor = options.cursor;
  }

  get cursor(): string | undefined {
    return this.#cursor;
  }

  onMessageReceived(event: unknown): Promise<void> {
    messageHint(event);
    return this.resume();
  }

  resume(): Promise<void> {
    this.#requested = true;
    // Defer the first read until the shared promise is visible to all callers.
    this.#reading ??= Promise.resolve().then(() => this.#drain());
    return this.#reading;
  }

  async #drain(): Promise<void> {
    try {
      while (this.#requested) {
        this.#options.signal?.throwIfAborted();
        this.#requested = false;
        const page = await this.#source.readChanges({
          limit: this.#limit,
          ...(this.#options.mentionedOnly ? { mentionedOnly: true } : {}),
          ...(this.#cursor ? { cursor: this.#cursor } : {}),
        });
        this.#options.signal?.throwIfAborted();
        if (!page.ok || !page.result) throw new Error('Inbox read failed', { cause: page.error });
        const { messages, nextCursor } = page.result;
        if (!Array.isArray(messages)) throw new Error('Invalid inbox page');
        if (messages.length === 0) continue;
        if (typeof nextCursor !== 'string' || !nextCursor || nextCursor === this.#cursor || messages.length > this.#limit) {
          throw new Error('Invalid inbox page or non-advancing cursor');
        }
        await this.#options.accept({ messages, nextCursor });
        this.#cursor = nextCursor;
        if (messages.length === this.#limit) this.#requested = true;
      }
    } finally {
      this.#reading = undefined;
    }
  }
}
