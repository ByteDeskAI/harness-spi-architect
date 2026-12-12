// For a trusted host only. Use a private operator session and a personal watch
// stream. No operator data goes through the agent client or shared subscribers.
import type { AgentMessage, AgentMessagingV1InboxParams, AgentMessagingV1InboxResult } from './generated-contracts.mts';
import { supportsMentions } from './invocation-policy.mts';
import { messageHint, validIdentifier } from './message-hints.mts';
import { InboxReader, type MessagingPort } from './messaging.mts';
import type { SingletonInvocationResult } from './types.mts';

export interface OperatorMentionMessage extends AgentMessage {
  readonly id: string;
  readonly from: string;
  readonly room: string;
  readonly to: string;
  readonly body: string;
  readonly mentions: string[];
}

export type OperatorMentionNotice =
  | { readonly detail: 'full'; readonly message: OperatorMentionMessage; readonly replyExpected: boolean }
  | { readonly detail: 'metadata'; readonly id: string; readonly from: string; readonly room: string }
  | { readonly detail: 'counts'; readonly count: 1 };

export interface OperatorMentionListenerOptions {
  readonly operator: MessagingPort;
  /** Trusted mailbox and watch source supplied by the host, never by an event. */
  readonly endpoint: string;
  readonly source: string;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
  readonly detail?: OperatorMentionNotice['detail'] | 'off';
  readonly onMention: (notice: OperatorMentionNotice) => void | Promise<void>;
}

function validAddresses(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 12
    && value.every((id: unknown) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id));
}

export class OperatorMentionListener {
  readonly #operator: MessagingPort;
  readonly #source: string;
  readonly #endpoint: string;
  readonly #detail: OperatorMentionListenerOptions['detail'];
  readonly #deliver: OperatorMentionListenerOptions['onMention'];
  readonly #recent = new Set<string>();
  readonly #reader: InboxReader;
  #unreported = 0;

  constructor(options: OperatorMentionListenerOptions) {
    if (!validIdentifier(options.source) || !validIdentifier(options.endpoint)) {
      throw new TypeError('Expected a trusted operator watch source and mailbox endpoint');
    }
    if (options.detail !== undefined && !['off', 'counts', 'metadata', 'full'].includes(options.detail)) {
      throw new TypeError('Unknown operator notification detail');
    }
    this.#operator = options.operator;
    this.#source = options.source;
    this.#endpoint = options.endpoint;
    this.#detail = options.detail ?? 'full';
    this.#deliver = options.onMention;
    this.#reader = new InboxReader({ readChanges: input => this.#readOperatorPage(input) }, {
      cursor: options.cursor,
      signal: options.signal,
      mentionedOnly: true,
      accept: async page => {
        for (const message of page.messages) {
          if (await this.#dispatch(message)) this.#unreported++;
        }
      },
    });
  }

  get cursor(): string | undefined {
    return this.#reader.cursor;
  }

  async onMessageReceived(event: unknown): Promise<number> {
    if (this.#detail === 'off' || !event || typeof event !== 'object'
      || !('source' in event) || event.source !== this.#source) return 0;
    // Only an admitted inbox read can supply the body or direct attention.
    if (!messageHint(event).room) return 0;
    return this.resume();
  }

  // Only the first caller reports deliveries when concurrent hints share a read.
  async resume(): Promise<number> {
    if (this.#detail === 'off') return 0;
    try {
      await this.#reader.resume();
      return this.#unreported;
    } finally {
      this.#unreported = 0;
    }
  }

  async #readOperatorPage(
    input: AgentMessagingV1InboxParams = {},
  ): Promise<SingletonInvocationResult<AgentMessagingV1InboxResult>> {
    const status = await this.#operator.invoke('status', {});
    if (!status.ok || !status.result?.connected || status.result.actorKind !== 'operator'
      || status.result.endpoint !== this.#endpoint || !status.provider || !supportsMentions(status)
      || !status.features?.includes('watch-events') || !status.features.includes('cursor')) {
      throw new Error('Expected a verified operator mailbox supporting mentions, watch-events and cursor');
    }
    const outcome = await this.#operator.readChanges(input);
    if (!outcome.ok || outcome.provider !== status.provider || !supportsMentions(outcome)
      || !outcome.result?.nextCursor) {
      throw new Error('Could not reconcile the operator mention checkpoint');
    }
    return outcome;
  }

  async #dispatch(message: AgentMessage): Promise<boolean> {
    const { id, from, room, to, mentions, responders } = message;
    if (!validIdentifier(id) || !validIdentifier(from) || !validIdentifier(room) || to !== room
      || !validAddresses(mentions) || !mentions.includes(this.#endpoint) || this.#recent.has(id)) return false;
    if (responders !== undefined && (!validAddresses(responders)
      || !responders.every(recipient => mentions.includes(recipient)))) return false;
    if (this.#detail === 'counts') {
      await this.#deliver({ detail: 'counts', count: 1 });
    } else if (this.#detail === 'metadata') {
      await this.#deliver({ detail: 'metadata', id, from, room });
    } else {
      if (typeof message.body !== 'string') throw new Error('Missing operator message body');
      const replyExpected = message.needs === 'answer' && responders?.includes(this.#endpoint) === true;
      const admitted: OperatorMentionMessage = { ...message, id, from, room, to, body: message.body, mentions };
      await this.#deliver({ detail: 'full', message: admitted, replyExpected });
    }
    // The cursor handles restarts. Bound duplicate suppression for a partial page.
    this.#recent.add(id);
    if (this.#recent.size > 1024) {
      const oldest = this.#recent.values().next();
      if (!oldest.done) this.#recent.delete(oldest.value);
    }
    return true;
  }
}
