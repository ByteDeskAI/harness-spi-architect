// Explicit live verification, kept separate from the non-mutating descriptor
// checks. All ports must point at disposable, already registered sessions.
import { randomUUID } from 'node:crypto';
import type { AgentMessage, AgentMessagingV1InboxResult } from './generated-contracts.mts';
import { supportsMentions } from './invocation-policy.mts';
import type { MessagingPort } from './messaging.mts';
import type { SingletonInvocationResult } from './types.mts';

export interface MessagingExchangeOptions {
  readonly sender: MessagingPort;
  readonly recipient: MessagingPort;
  readonly to: string;
}

export interface MessagingExchangeResult {
  readonly ok: true;
  readonly questionId: string;
  readonly answerId: string;
  readonly correlationId: string;
}

export interface MessagingMentionsOptions {
  readonly sender: MessagingPort;
  readonly responder: MessagingPort;
  /** A writable member receiving a courtesy alert. */
  readonly courtesyRecipient: MessagingPort;
  readonly room: string;
}

function result<T>(outcome: SingletonInvocationResult<T>): T {
  if (!outcome.ok || outcome.result === undefined) {
    throw new Error(outcome.error?.message ?? 'Missing provider result');
  }
  return outcome.result;
}

function uniqueMessage(page: AgentMessagingV1InboxResult, id: string): AgentMessage {
  const matches = page.messages.filter(message => message.id === id);
  if (matches.length !== 1 || !matches[0]) throw new Error('Expected exactly one matching delivery');
  return matches[0];
}

export async function verifyMessagingExchange(
  { sender, recipient, to }: MessagingExchangeOptions,
): Promise<MessagingExchangeResult> {
  const source = result(await sender.invoke('status', {}));
  const target = result(await recipient.invoke('status', {}));
  if (!source.connected || !target.connected || !source.identity || !to || source.identity === target.identity || target.identity !== to) {
    throw new Error('Use two distinct connected sandbox sessions. The target must match the recipient identity.');
  }
  const before = result(await recipient.readChanges());
  const initial = result(await sender.readChanges());
  if (!before.nextCursor || !initial.nextCursor || before.messages.length || initial.messages.length) {
    throw new Error('The sandbox requires two empty inboxes with session checkpoints');
  }

  const correlationId = randomUUID();
  const question = {
    to, body: 'Can you confirm receipt of this test question?',
    submissionId: randomUUID(), conversationId: randomUUID(), correlationId,
  };
  const sent = result(await sender.ask(question));
  const questionId = sent.messageId;
  if (!sent.delivered || !questionId) throw new Error('Question was not delivered');
  const retry = result(await sender.ask(question));
  if (!retry.delivered || retry.messageId !== questionId) throw new Error('Retry changed the message identity');

  const received = result(await recipient.readChanges({ cursor: before.nextCursor }));
  const item = uniqueMessage(received, questionId);
  if (received.messages.length !== 1 || item.needs !== 'answer' || item.body !== question.body
    || item.correlationId !== correlationId || item.conversationId !== question.conversationId) {
    throw new Error('Question metadata did not survive delivery');
  }
  if (!received.nextCursor || result(await recipient.readChanges({ cursor: received.nextCursor })).messages.length) {
    throw new Error('Incremental read replayed the question');
  }
  const deferred = result(await recipient.ack({ messageId: questionId, status: 'deferred' }));
  if (!deferred.acknowledged || deferred.status !== 'deferred'
    || uniqueMessage(result(await recipient.readChanges()), questionId).disposition !== 'deferred') {
    throw new Error('Deferral did not preserve a pending question');
  }
  if (!result(await sender.outstanding()).requests.some(request => request.id === questionId)) {
    throw new Error('Pending question missing from outstanding requests');
  }
  const answerBody = 'I received the test question.';
  const reply = result(await recipient.reply({
    replyTo: questionId, body: answerBody, submissionId: randomUUID(),
  }));
  const answerId = reply.messageId;
  if (!reply.delivered || !answerId || answerId === questionId) throw new Error('Reply was not delivered');
  const answer = uniqueMessage(result(await sender.readChanges({ cursor: initial.nextCursor })), answerId);
  if ((source.endpoint && item.from !== source.endpoint) || (target.endpoint && answer.from !== target.endpoint)
    || answer.replyTo !== questionId || answer.body !== answerBody || answer.correlationId !== correlationId
    || answer.conversationId !== question.conversationId || !item.from || !answer.from || item.from === answer.from) {
    throw new Error('Reply lost its parent, sender or correlation');
  }
  const ack = result(await sender.ack({ messageId: answerId, status: 'handled' }));
  if (!ack.acknowledged || ack.status !== 'handled'
    || result(await sender.readChanges()).messages.some(msg => msg.id === answerId)
    || result(await sender.outstanding()).requests.some(request => request.id === questionId)) {
    throw new Error('Acknowledgment or answer did not close the exchange');
  }
  return { ok: true, questionId, answerId, correlationId };
}

async function mentionsEndpoint(port: MessagingPort): Promise<string> {
  const status = await port.invoke('status', {});
  const identity = result(status);
  if (!supportsMentions(status) || !identity.connected || !identity.endpoint) {
    throw new Error('Use connected messaging sessions with mentions and distinct mailbox endpoints');
  }
  return identity.endpoint;
}

type MentionRecipients = Pick<AgentMessage, 'mentions' | 'responders'>;

function verifyRecipients(message: MentionRecipients, expected: string, courtesy: string): void {
  if (message.mentions?.length !== 2 || !message.mentions.includes(expected) || !message.mentions.includes(courtesy)
    || message.responders?.length !== 1 || message.responders[0] !== expected) {
    throw new Error('Expected two alerted mailboxes and one responder');
  }
}

/** Sends real posts. Use only in a disposable room with three writable members. */
export async function verifyMessagingMentions(
  { sender, responder, courtesyRecipient, room }: MessagingMentionsOptions,
): Promise<MessagingExchangeResult> {
  const [source, expected, courtesy] = await Promise.all([
    mentionsEndpoint(sender), mentionsEndpoint(responder), mentionsEndpoint(courtesyRecipient),
  ]);
  if (!room.trim() || new Set([source, expected, courtesy]).size !== 3) {
    throw new Error('Use a test room with three distinct mailboxes');
  }
  const before = result(await responder.readChanges({ mentionedOnly: true }));
  const other = result(await courtesyRecipient.readChanges({ mentionedOnly: true }));
  if (!before.nextCursor || !other.nextCursor || before.messages.length || other.messages.length) {
    throw new Error('Use empty personal inboxes with independent checkpoints');
  }
  const notice = result(await sender.send({
    to: room, room, body: 'This is a test notice.', mentions: [expected], submissionId: randomUUID(),
  }));
  if (!notice.delivered || !notice.messageId
    || result(await sender.outstanding()).requests.some(request => request.id === notice.messageId)) {
    throw new Error('A plain mention must deliver without requesting an answer');
  }
  const alerted = result(await responder.readChanges({ mentionedOnly: true, cursor: before.nextCursor }));
  const quiet = result(await courtesyRecipient.readChanges({ mentionedOnly: true, cursor: other.nextCursor }));
  uniqueMessage(alerted, notice.messageId);
  uniqueMessage(result(await courtesyRecipient.readChanges()), notice.messageId);
  if (!alerted.nextCursor || !quiet.nextCursor || quiet.messages.length) {
    throw new Error('A room bystander received a personal alert');
  }
  const correlationId = randomUUID();
  const question = {
    to: room, room, body: 'Please verify this sample and reply here.',
    mentions: [courtesy], responders: [expected], submissionId: randomUUID(), conversationId: randomUUID(), correlationId,
  };
  const sent = result(await sender.ask(question));
  const questionId = sent.messageId;
  if (!sent.delivered || !questionId) throw new Error('Room question was not delivered');
  verifyRecipients(sent, expected, courtesy);
  const retry = result(await sender.ask(question));
  if (!retry.delivered || retry.messageId !== questionId) throw new Error('Retry changed the message identity');
  for (const [port, cursor] of [[responder, alerted.nextCursor], [courtesyRecipient, quiet.nextCursor]] as const) {
    const page = result(await port.readChanges({ mentionedOnly: true, cursor }));
    const item = uniqueMessage(page, questionId);
    verifyRecipients(item, expected, courtesy);
    if (item.to !== room || item.room !== room || item.from !== source || item.needs !== 'answer'
      || item.conversationId !== question.conversationId || item.correlationId !== correlationId) {
      throw new Error('Directed question lost its audience, sender or conversation');
    }
    if (!page.nextCursor || result(await port.readChanges({ mentionedOnly: true, cursor: page.nextCursor })).messages.length) {
      throw new Error('Incremental read replayed a mention');
    }
  }
  const comment = result(await courtesyRecipient.reply({ replyTo: questionId, body: 'I saw the sample.', submissionId: randomUUID() }));
  if (!comment.delivered || !comment.messageId) throw new Error('Courtesy recipient could not reply');
  const pending = result(await sender.outstanding()).requests.find(request => request.id === questionId);
  if (pending?.awaiting?.length !== 1 || pending.awaiting[0] !== expected) {
    throw new Error('A courtesy reply changed the pending responders');
  }
  const answer = result(await responder.reply({ replyTo: questionId, body: 'I verified the sample.', submissionId: randomUUID() }));
  const answerId = answer.messageId;
  if (!answer.delivered || !answerId) throw new Error('Expected answer was not delivered');
  const reply = uniqueMessage(result(await sender.readChanges()), answerId);
  if (reply.from !== expected || reply.to !== room || reply.room !== room || reply.replyTo !== questionId
    || reply.conversationId !== question.conversationId || reply.correlationId !== correlationId
    || result(await sender.outstanding()).requests.some(request => request.id === questionId)) {
    throw new Error('Expected answer did not complete the same room exchange');
  }
  return { ok: true, questionId, answerId, correlationId };
}
