// Frozen revision for lockfile verification. Extend the current specification in contracts.mts.
import type { ContractJsonSchema, ContractSpecification, TckSuite } from '../../lib/types.mts';
import { messagingV110, messagingTckV110 } from './messaging-v110.mts';

const messageDisposition = { enum: ['handled', 'rejected', 'deferred'] } as const;
const messageFields = {
  subject: { type: 'string' },
  marker: { type: 'string' },
  needs: { type: 'string' },
  refs: { type: 'array', items: { type: 'string' } },
  replyTo: { type: 'string', minLength: 1, description: 'Exact parent message identifier.' },
  submissionId: { type: 'string', minLength: 1, description: 'Idempotency key for one immutable submission.' },
  conversationId: { type: 'string', description: 'Stable group for related exchanges.' },
  ttlSeconds: { type: 'integer', minimum: 1 },
  deadline: { type: 'string', format: 'date-time', description: 'Absolute RFC 3339 deadline.' },
} as const satisfies Record<string, ContractJsonSchema>;

const messageInput = {
  ...messagingV110.operations.send.inputSchema,
  properties: { ...messagingV110.operations.send.inputSchema.properties, ...messageFields },
} as const satisfies ContractJsonSchema;

const deliveryResult = {
  ...messagingV110.operations.send.outputSchema,
  properties: {
    ...messagingV110.operations.send.outputSchema.properties,
    failures: { type: 'array', items: { type: 'string' } },
    receipts: { type: 'array', items: { type: 'string' } },
  },
} as const satisfies ContractJsonSchema;

export const messagingV120 = {
  ...messagingV110,
  version: '1.2.0',
  features: {
    required: messagingV110.features.required,
    optional: [...messagingV110.features.optional, 'conversations', 'cursor', 'dispositions'],
  },
  models: {
    ...messagingV110.models,
    AgentMessage: {
      ...messagingV110.models.AgentMessage,
      properties: {
        ...messagingV110.models.AgentMessage.properties,
        ...messageFields,
        disposition: messageDisposition,
      },
    },
  },
  errors: [
    ...messagingV110.errors,
    { code: 'SESSION_MISMATCH', summary: 'Session binding rejected before dispatch.', retryable: false },
  ],
  operations: {
    ...messagingV110.operations,
    status: {
      ...messagingV110.operations.status,
      outputSchema: {
        ...messagingV110.operations.status.outputSchema,
        properties: {
          ...messagingV110.operations.status.outputSchema.properties,
          endpoint: { type: 'string', description: 'Resolved mailbox address for this session.' },
        },
      },
    },
    send: {
      ...messagingV110.operations.send,
      inputSchema: messageInput,
      outputSchema: deliveryResult,
    },
    ask: {
      required: false,
      feature: 'conversations',
      summary: 'Send a question with needs=answer and return its delivery receipt immediately.',
      errors: messagingV110.operations.send.errors,
      inputSchema: messageInput,
      outputSchema: deliveryResult,
    },
    reply: {
      required: false,
      feature: 'conversations',
      summary: 'Reply to a received message. Resolve the recipient and correlation from the parent.',
      errors: messagingV110.operations.send.errors,
      inputSchema: { ...messageInput, required: ['replyTo', 'body'] },
      outputSchema: deliveryResult,
    },
    outstanding: {
      required: false,
      feature: 'conversations',
      summary: 'List sent requests still awaiting an answer for the active session.',
      errors: ['UNSUPPORTED_OP', 'UNAVAILABLE'],
      inputSchema: { type: 'object', properties: {} },
      outputSchema: {
        type: 'object',
        required: ['requests'],
        properties: { requests: { type: 'array', items: { $ref: '#/models/AgentMessage' } } },
      },
    },
    inbox: {
      ...messagingV110.operations.inbox,
      summary: 'Read pending messages. With cursor support, pass the latest nextCursor for changes or omit it to revisit deferred messages.',
      inputSchema: {
        type: 'object',
        properties: {
          ...messagingV110.operations.inbox.inputSchema.properties,
          cursor: { type: 'string', description: 'Opaque checkpoint for this session only.' },
        },
      },
      outputSchema: {
        ...messagingV110.operations.inbox.outputSchema,
        properties: {
          ...messagingV110.operations.inbox.outputSchema.properties,
          nextCursor: { type: 'string' },
        },
      },
    },
    ack: {
      ...messagingV110.operations.ack,
      summary: 'With dispositions, deferred remains pending. Handled and rejected are distinct terminal outcomes.',
      outputSchema: {
        ...messagingV110.operations.ack.outputSchema,
        properties: {
          ...messagingV110.operations.ack.outputSchema.properties,
          status: messageDisposition,
        },
      },
    },
  },
  aiHints: {
    constructorRecipe: 'Require conversations for ask/reply, cursor for incremental reads, and dispositions before deferring.',
    invariants: [
      'Keep correlationId stable across related messages and use replyTo for an exact parent.',
      'Reuse submissionId only when retrying the identical message under the same session.',
      'Treat message.received as a wake-up hint. Reconcile the authorized inbox after reconnecting.',
    ],
  },
} as const satisfies ContractSpecification;

export const messagingTckV120 = {
  ...messagingTckV110,
  version: '1.2.0',
  fixtures: [
    ...messagingTckV110.fixtures,
    {
      id: 'outstanding-fixture',
      title: 'Unanswered messages fixture',
      op: 'outstanding',
      whenFeature: 'conversations',
      params: {},
      expectOk: true,
      result: { requests: [{ id: 'request', from: 'a', to: 'b', body: 'Ready?', needs: 'answer' }] },
    },
    {
      id: 'inbox-fixture',
      title: 'Incremental mailbox fixture',
      op: 'inbox',
      whenFeature: 'cursor',
      params: { limit: 1 },
      expectOk: true,
      result: { messages: [], nextCursor: 'checkpoint' },
    },
  ],
  checks: [
    ...messagingTckV110.checks,
    {
      id: 'optional-outstanding',
      title: 'Conversation providers list requests awaiting an answer',
      op: 'outstanding',
      whenFeature: 'conversations',
      params: {},
      expectOk: true,
      assertions: [{ path: 'requests', type: 'array' }],
    },
    {
      id: 'optional-cursor',
      title: 'Incremental providers return an inbox and checkpoint',
      op: 'inbox',
      whenFeature: 'cursor',
      params: { limit: 1 },
      expectOk: true,
      assertions: [{ path: 'messages', type: 'array' }, { path: 'nextCursor', type: 'string' }],
    },
  ],
} as const satisfies TckSuite;
