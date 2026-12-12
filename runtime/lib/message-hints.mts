import type { AgentMessagingV1MessageReceivedEvent } from './generated-contracts.mts';

const CONTRACT = 'agent-messaging@1';

export type MessageHint = Pick<AgentMessagingV1MessageReceivedEvent, 'id' | 'from' | 'room'>;

export function validIdentifier(field: unknown): field is string {
  return typeof field === 'string' && field.length > 0 && field.length <= 512 && !/[\p{Cc}\s]/u.test(field);
}

// Parse a trusted local provider's CloudEvent, treating its data as untrusted.
// Never forward a body, address the reader by event sender, or take a cursor
// from the event. The authorized mailbox is the sole source of message content.
export function messageHint(event: unknown): MessageHint {
  if (event === null || typeof event !== 'object'
    || !('specversion' in event) || event.specversion !== '1.0'
    || !('contract' in event) || event.contract !== CONTRACT
    || !('type' in event) || event.type !== 'message.received'
    || !('id' in event) || !validIdentifier(event.id)
    || !('source' in event) || !validIdentifier(event.source)
    || !('data' in event)) {
    throw new TypeError('Expected a message.received CloudEvent for agent-messaging@1');
  }
  const { data } = event;
  if (data === null || typeof data !== 'object'
    || !('id' in data) || !validIdentifier(data.id)
    || !('from' in data) || !validIdentifier(data.from)) {
    throw new TypeError('Missing or invalid message identifiers');
  }
  const room = 'room' in data ? data.room : undefined;
  if (room !== undefined && !validIdentifier(room)) throw new TypeError('Invalid room identifier');
  return { id: data.id, from: data.from, ...(room ? { room } : {}) };
}
