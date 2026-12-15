// Archive only. The published 0.1.0 contract and suite must retain their original SHA-256 digests.
// This file is read by the catalog builder and excluded from current SDK and plugin fixtures.
import type { ContractSpecification, TckSuite } from '../../lib/types.mts';

export const rulebookV010 = {
  id: 'rulebook-engine@0.1',
  name: 'Rulebook Engine',
  version: '0.1.0',
  spiVersion: '0.2',
  status: 'experimental',
  cardinality: 'singleton',
  failMode: 'fail-open',
  allowWorkspaceStatic: false,
  summary:
    'Decoupled rulebook governance, hub sync, subscription, and effective-rule projection engine allowing plugins to query and synchronize workspace rules without reading private rulebook config files.',
  tags: ['rulebook', 'rules', 'governance', 'sync', 'compliance', 'policy'],
  synonyms: ['effective rules', 'sync rules', 'rulebook status', 'rule explain'],
  supportedTransports: ['state', 'exec', 'ipc', 'hybrid', 'injected'],
  features: {
    required: ['status', 'effective-rules'],
    optional: ['sync', 'subscribe', 'explain'],
  },
  models: {
    RulebookRuleSeverity: {
      kind: 'closed-enum',
      type: 'string',
      enum: ['error', 'warn', 'info'],
      description: 'Enforcement severity of a rulebook entry.',
    },
    RulebookRuleSummary: {
      kind: 'struct',
      type: 'object',
      required: ['id', 'scope', 'title', 'severity'],
      properties: {
        id: { type: 'string' },
        scope: { type: 'string' },
        title: { type: 'string' },
        severity: { $ref: '#/models/RulebookRuleSeverity' },
        source: { type: ['string', 'null'] },
        tags: { type: 'array', items: { type: 'string' } },
      },
    },
    RulebookStatusResult: {
      kind: 'struct',
      type: 'object',
      required: ['initialized', 'inSync', 'ruleCount'],
      properties: {
        initialized: { type: 'boolean' },
        configPath: { type: ['string', 'null'] },
        hubSource: { type: ['string', 'null'] },
        inSync: { type: 'boolean' },
        ruleCount: { type: 'integer' },
        updatedAt: { type: ['string', 'null'] },
      },
    },
    RulebookEffectiveRulesResult: {
      kind: 'struct',
      type: 'object',
      required: ['scope', 'rules'],
      properties: {
        scope: { type: 'string' },
        harness: { type: ['string', 'null'] },
        rules: { type: 'array', items: { $ref: '#/models/RulebookRuleSummary' } },
        renderedMarkdown: { type: ['string', 'null'] },
        hash: { type: ['string', 'null'] },
      },
    },
    RulebookSyncResult: {
      kind: 'struct',
      type: 'object',
      required: ['synced', 'updatedFiles'],
      properties: {
        synced: { type: 'boolean' },
        updatedFiles: { type: 'array', items: { type: 'string' } },
        warnings: { type: 'array', items: { type: 'string' } },
      },
    },
    RulebookSubscribeResult: {
      kind: 'struct',
      type: 'object',
      required: ['subscribed', 'source'],
      properties: {
        subscribed: { type: 'boolean' },
        source: { type: 'string' },
        addedRules: { type: 'array', items: { type: 'string' } },
      },
    },
    RulebookExplainResult: {
      kind: 'struct',
      type: 'object',
      required: ['ruleId', 'found'],
      properties: {
        ruleId: { type: 'string' },
        found: { type: 'boolean' },
        source: { type: ['string', 'null'] },
        precedence: { type: 'array', items: { type: 'string' } },
        reason: { type: ['string', 'null'] },
      },
    },
  },
  errors: [
    { code: 'INVALID_PARAMS', summary: 'Missing or invalid ruleId, source, or repoRoot parameter.', retryable: false },
    { code: 'UNSUPPORTED_OP', summary: 'Optional rulebook-engine operation is not implemented.', retryable: false },
    { code: 'UNAVAILABLE', summary: 'Rulebook state or executable engine is unavailable.', retryable: true },
  ],
  operations: {
    status: {
      required: true,
      summary: 'Return initialization, sync state, and rule count for a workspace or global rulebook.',
      errors: ['INVALID_PARAMS', 'UNAVAILABLE'],
      inputSchema: {
        type: 'object',
        properties: {
          repoRoot: { type: ['string', 'null'] },
        },
      },
      outputSchema: { $ref: '#/models/RulebookStatusResult' },
    },
    'effective-rules': {
      required: true,
      summary: 'Return resolved effective rules for a given scope and optional target harness.',
      errors: ['INVALID_PARAMS', 'UNAVAILABLE'],
      inputSchema: {
        type: 'object',
        properties: {
          repoRoot: { type: ['string', 'null'] },
          harness: { type: ['string', 'null'] },
          scope: { enum: ['global', 'project', 'merged'], default: 'merged' },
        },
      },
      outputSchema: { $ref: '#/models/RulebookEffectiveRulesResult' },
    },
    sync: {
      required: false,
      feature: 'sync',
      summary: 'Check or synchronize locked rules into native harness target files.',
      errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP', 'UNAVAILABLE'],
      inputSchema: {
        type: 'object',
        properties: {
          repoRoot: { type: ['string', 'null'] },
          checkOnly: { type: 'boolean', default: false },
          fetch: { type: 'boolean', default: false },
        },
      },
      outputSchema: { $ref: '#/models/RulebookSyncResult' },
    },
    subscribe: {
      required: false,
      feature: 'subscribe',
      summary: 'Subscribe a workspace or user rulebook to a remote or local rule hub source.',
      errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP', 'UNAVAILABLE'],
      inputSchema: {
        type: 'object',
        required: ['source'],
        properties: {
          source: { type: 'string' },
          repoRoot: { type: ['string', 'null'] },
          rules: { type: 'array', items: { type: 'string' } },
        },
      },
      outputSchema: { $ref: '#/models/RulebookSubscribeResult' },
    },
    explain: {
      required: false,
      feature: 'explain',
      summary: 'Explain provenance and precedence for a specific rule ID.',
      errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP'],
      inputSchema: {
        type: 'object',
        required: ['ruleId'],
        properties: {
          ruleId: { type: 'string' },
          repoRoot: { type: ['string', 'null'] },
          harness: { type: ['string', 'null'] },
        },
      },
      outputSchema: { $ref: '#/models/RulebookExplainResult' },
    },
  },
  stateProjection: {
    description: 'Hybrid state+exec projection allowing fast status and effective-rules reads from an atomic JSON snapshot.',
    fields: {
      registryFile: 'Path to atomic JSON snapshot containing { status, effective-rules }',
    },
    operations: {
      status: { source: 'registryFile', strategy: 'direct' },
      'effective-rules': { source: 'registryFile', strategy: 'direct' },
    },
  },
  events: [
    {
      type: 'rules.synced',
      summary: 'Rulebook rules were synchronized to one or more harness targets.',
      payload: {
        type: 'object',
        required: ['scope', 'updatedCount'],
        properties: {
          scope: { type: 'string' },
          repoRoot: { type: ['string', 'null'] },
          updatedCount: { type: 'integer' },
        },
      },
    },
    {
      type: 'rules.updated',
      summary: 'A rulebook source or rule definition changed.',
      payload: {
        type: 'object',
        required: ['ruleId'],
        properties: {
          ruleId: { type: 'string' },
          source: { type: ['string', 'null'] },
        },
      },
    },
  ],
  referenceImplementations: {
    providers: ['ryanhelms/rulebook'],
    consumers: ['ryanhelms/crew', 'ryanhelms/plugin-forge', 'ryanhelms/helms-ctl-plugin'],
  },
  related: ['policy-guard@1', 'harness-discovery@1', 'hybrid-state-exec-ipc'],
  aiHints: {
    constructorRecipe:
      'Use hybrid state+exec for rulebook-engine@0.1 so hot-path status and effective-rules reads avoid process spawns while sync/subscribe/explain execute live.',
    invariants: [
      'Consumers MUST NOT read ~/.config/rulebook/config.json directly; always invoke rulebook-engine@0.1.',
    ],
  },
} as const satisfies ContractSpecification;

const archivedHub = 'plugin-site-rulebook-hub';

export const rulebookTckV010 = {
  spiVersion: '0.2',
  contract: 'rulebook-engine@0.1',
  version: '0.1.0',
  summary: 'Conformance verification suite for rulebook-engine@0.1 governance and rule projection providers.',
  requiredFeatures: ['status', 'effective-rules'],
  validateOutputSchema: true,
  fixtures: [
    {
      id: 'status-fixture',
      title: 'Rulebook initialized and in-sync status snapshot',
      op: 'status',
      params: { repoRoot: '.' },
      expectOk: true,
      result: {
        initialized: true,
        configPath: '.rules/config.json',
        hubSource: archivedHub,
        inSync: true,
        ruleCount: 4,
        updatedAt: '2026-12-11T00:00:00.000Z',
      },
    },
    {
      id: 'effective-rules-fixture',
      title: 'Resolved effective rules for merged workspace scope',
      op: 'effective-rules',
      params: { repoRoot: '.', scope: 'merged' },
      expectOk: true,
      result: {
        scope: 'merged',
        harness: 'claude',
        rules: [
          {
            id: 'strict-typing-and-design-patterns',
            scope: 'hub',
            title: 'Strict Typing, Generics & Design Patterns',
            severity: 'error',
            source: archivedHub,
            tags: ['typing', 'patterns'],
          },
        ],
        renderedMarkdown: '# Effective Rules\n- Strict Typing',
        hash: 'sha256:demo',
      },
    },
    {
      id: 'sync-fixture',
      title: 'Rulebook sync dry-run check',
      op: 'sync',
      whenFeature: 'sync',
      params: { repoRoot: '.', checkOnly: true },
      expectOk: true,
      result: { synced: true, updatedFiles: [], warnings: [] },
    },
    {
      id: 'subscribe-fixture',
      title: 'Rulebook hub subscription fixture',
      op: 'subscribe',
      whenFeature: 'subscribe',
      params: { source: archivedHub, repoRoot: '.' },
      expectOk: true,
      result: { subscribed: true, source: archivedHub, addedRules: ['strict-typing'] },
    },
    {
      id: 'explain-fixture',
      title: 'Rulebook rule precedence explanation',
      op: 'explain',
      whenFeature: 'explain',
      params: { ruleId: 'strict-typing-and-design-patterns', repoRoot: '.' },
      expectOk: true,
      result: {
        ruleId: 'strict-typing-and-design-patterns',
        found: true,
        source: archivedHub,
        precedence: ['workspace', 'hub', 'global'],
        reason: 'Locked hub rule',
      },
    },
  ],
  negative: [
    {
      id: 'subscribe-missing-source',
      title: 'subscribe() missing source returns INVALID_PARAMS',
      op: 'subscribe',
      whenFeature: 'subscribe',
      optional: true,
      params: {},
      expectErrorCode: 'INVALID_PARAMS',
    },
  ],
  checks: [
    {
      id: 'status-check',
      title: 'status() returns initialized, inSync, and integer ruleCount',
      op: 'status',
      params: { repoRoot: '.' },
      expectOk: true,
      assertions: [
        { path: 'initialized', type: 'boolean' },
        { path: 'inSync', type: 'boolean' },
        { path: 'ruleCount', type: 'integer' },
      ],
    },
    {
      id: 'effective-rules-check',
      title: 'effective-rules() returns scope and rules[] array',
      op: 'effective-rules',
      params: { repoRoot: '.', scope: 'merged' },
      expectOk: true,
      assertions: [
        { path: 'scope', type: 'string' },
        { path: 'rules', type: 'array' },
      ],
    },
    {
      id: 'optional-sync',
      title: 'sync() checks synchronization when advertised in features[]',
      whenFeature: 'sync',
      optional: true,
      op: 'sync',
      params: { repoRoot: '.', checkOnly: true },
      expectOk: true,
      assertions: [
        { path: 'synced', type: 'boolean' },
        { path: 'updatedFiles', type: 'array' },
      ],
    },
    {
      id: 'unknown-op-clean-error',
      title: 'Unknown operation returns UNSUPPORTED_OP cleanly',
      op: '__tck_nonexistent_op__',
      params: {},
      expectOk: false,
      expectErrorCode: 'UNSUPPORTED_OP',
    },
  ],
} as const satisfies TckSuite;
