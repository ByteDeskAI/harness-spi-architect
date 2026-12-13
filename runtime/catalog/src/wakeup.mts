import type { ContractSpecification, TckSuite } from '../../lib/types.mts';

const modes = ['notify', 'resume', 'launch'] as const;
const requestId = { type: 'string', pattern: '^[a-f0-9]{64}$', minLength: 64, maxLength: 64 } as const;
const lookup = {
  type: 'object', additionalProperties: false, required: ['requestId'], properties: { requestId },
} as const;
const receipt = {
  type: 'object', additionalProperties: false, required: ['requestId', 'state'],
  properties: { requestId, state: { type: 'string', enum: ['unknown', 'pending', 'accepted', 'declined'] } },
} as const;

export const wakeup = {
  id: 'session-wakeup@1', name: 'Session Wakeup', version: '1.0.0', spiVersion: '0.2',
  cardinality: 'singleton', failMode: 'fail-closed', allowWorkspaceStatic: false,
  summary: 'Request attention from a locally bound session and inspect its receipt without transferring content.',
  tags: ['session', 'attention', 'notification'],
  supportedTransports: ['exec', 'ipc', 'hybrid', 'injected'],
  features: { required: ['capabilities', 'wake', 'status'], optional: [] },
  models: { WakeReceipt: { kind: 'struct', ...receipt } },
  errors: [
    { code: 'INVALID_PARAMS', summary: 'Invalid request identifier or mode.', retryable: false },
    { code: 'UNAVAILABLE', summary: 'Session provider is unavailable.', retryable: true },
  ],
  operations: {
    capabilities: {
      required: true, summary: 'List modes enabled by local policy for the bound session.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: { type: 'object', properties: { modes: { type: 'array', items: { type: 'string', enum: modes } } },
        required: ['modes'], additionalProperties: false },
    },
    wake: {
      required: true, summary: 'Request the exact authorized mode once per request ID. Reject conflicting reuse.',
      inputSchema: { ...lookup, required: ['requestId', 'mode'],
        properties: { requestId, mode: { type: 'string', enum: modes } } },
      outputSchema: receipt,
    },
    status: {
      required: true, summary: 'Read a receipt without activating a session. Return unknown for an unseen request.',
      inputSchema: lookup, outputSchema: receipt,
    },
  },
  stateProjection: { fields: {}, operations: {} },
  aiHints: { invariants: [
    'Bind one local session per provider. Never derive launch targets or instructions from an event.',
    'Launch requires explicit independent host approval. Acceptance does not imply execution or a response.',
    'A repeated request ID must return the same receipt without repeating activation.',
  ] },
} as const satisfies ContractSpecification;

const sample = 'a'.repeat(64);
const params = { requestId: sample, mode: 'notify' };
const accepted = { requestId: sample, state: 'accepted' };
export const wakeupSuite: TckSuite = {
  spiVersion: '0.2', contract: wakeup.id, version: wakeup.version,
  summary: 'Exercise a disposable notification target and validate receipt correlation.',
  requiredFeatures: [...wakeup.features.required], validateOutputSchema: true,
  fixtures: [
    { id: 'modes', title: 'Local modes', op: 'capabilities', params: {}, expectOk: true, result: { modes: ['notify'] } },
    { id: 'activate', op: 'wake', params, expectOk: true, result: accepted },
    { id: 'lookup', op: 'status', params: { requestId: sample }, expectOk: true, result: accepted },
  ],
  checks: [
    { id: 'unknown-op', title: 'Reject unknown operations', op: '__tck_nonexistent_op__', params: {}, expectOk: false, expectErrorCode: 'UNSUPPORTED_OP' },
    { id: 'modes', title: 'Local modes', op: 'capabilities', params: {}, expectOk: true, assertions: [{ path: 'modes', type: 'array' }] },
    ...['initial', 'retry', 'lookup'].map(id => ({
      id, title: 'Receipt ' + id, op: id === 'lookup' ? 'status' : 'wake', params: id === 'lookup' ? { requestId: sample } : params,
      expectOk: true, assertions: [{ path: 'requestId', enum: [sample] }, { path: 'state', enum: ['pending', 'accepted', 'declined'] }],
    })),
  ],
  negative: [
    { id: 'missing-id', title: 'Require an identifier', op: 'wake', params: { mode: 'notify' }, expectErrorCode: 'INVALID_PARAMS' },
    { id: 'bad-mode', title: 'Reject unknown modes', op: 'wake', params: { requestId: sample, mode: 'execute' }, expectErrorCode: 'INVALID_PARAMS' },
  ],
};
