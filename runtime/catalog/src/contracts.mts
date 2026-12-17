import { marketplaceRepository, marketplaceRelease } from './marketplace-read.mts';
import { lifecycle } from "./lifecycle.mts";
import { wakeup } from "./wakeup.mts";
// Standard Capability Contracts — Single Source of Truth with models ($defs), typed events[].payload, errors, stateProjection, and AI hints.
import type { ContractJsonSchema, ContractSpecification } from '../../lib/types.mts';
import { messagingV120 } from './messaging-v120.mts';

const mailboxList = {
  type: 'array',
  maxItems: 12,
  items: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$' },
} as const satisfies ContractJsonSchema;

const selectorList = {
  ...mailboxList,
  items: { type: 'string', pattern: '^@?[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$' },
} as const satisfies ContractJsonSchema;

const messageInput = {
  ...messagingV120.operations.send.inputSchema,
  properties: {
    ...messagingV120.operations.send.inputSchema.properties,
    mentions: { ...selectorList, description: 'Room members to alert by handle or address. Requires mentions.' },
    responders: { ...selectorList, description: 'Members expected to answer. Also alerts them. Requires mentions.' },
  },
} as const satisfies ContractJsonSchema;

const recipients = {
  mentions: { ...mailboxList, description: 'Canonical mailboxes alerted by this post, including responders.' },
  responders: { ...mailboxList, description: 'Canonical mailboxes asked to answer this post.' },
} as const satisfies Record<string, ContractJsonSchema>;

const deliveryResult = {
  ...messagingV120.operations.send.outputSchema,
  properties: { ...messagingV120.operations.send.outputSchema.properties, ...recipients },
} as const satisfies ContractJsonSchema;

export const CONTRACTS: readonly ContractSpecification[] = [
  marketplaceRepository,
  marketplaceRelease,
  wakeup,
  lifecycle,
  {
    id: 'harness-discovery@1',
    name: 'Harness Discovery',
    version: '1.0.0',
    spiVersion: '0.2',
    cardinality: 'singleton',
    failMode: 'fail-open',
    allowWorkspaceStatic: false,
    summary:
      'Discover installed AI coding harnesses, their config/rule/policy paths, capabilities, and workspace markers, and emit typed change events when native instruction or policy files change.',
    tags: ['harness', 'discovery', 'detection', 'claude', 'codex', 'antigravity', 'cursor', 'copilot', 'windsurf', 'events', 'watcher'],
    synonyms: ['detect ai tools', 'installed coding agents', 'harness paths', 'config directories', 'rule watcher'],
    supportedTransports: ['static', 'state', 'exec', 'ipc', 'hybrid', 'injected'],
    features: {
      required: ['detect', 'resolve-homes'],
      optional: ['get-harness', 'workspace-scan', 'watch-events', 'echo-suppression', 'scan', 'discover-unknown'],
    },
    models: {
      HarnessInfo: {
        kind: 'struct',
        type: 'object',
        description: 'Detected AI coding harness inventory record.',
        additionalProperties: true,
        properties: {
          id: { type: 'string' },
          configDir: {
            type: ['string', 'null'],
            description: 'Absolute or tilde-expanded configuration directory path.',
          },
          adapter: {
            type: ['string', 'null'],
            description: 'Generic harness adapter identifier (preferred over deprecated rulebookAdapter).',
          },
          metadata: {
            type: ['object', 'null'],
            description: 'Optional provider or harness-specific metadata map.',
          },
          rulebookAdapter: {
            type: ['string', 'null'],
            deprecated: true,
            description:
              'DEPRECATED: Consumer-specific adapter name; use generic "adapter" and "metadata" instead. Retained for backward compatibility.',
          },
          binaryVersion: { type: ['string', 'null'] },
          version: { type: ['string', 'null'] },
          detected: { type: 'boolean' },
        },
      },
    },
    errors: [
      { code: 'INVALID_PARAMS', summary: 'Invalid detect/get-harness parameters.', retryable: false },
      { code: 'UNSUPPORTED_OP', summary: 'Operation or optional feature is not supported by this provider.', retryable: false },
      { code: 'UNAVAILABLE', summary: 'Discovery state file or provider process is unavailable.', retryable: true },
    ],
    operations: {
      detect: {
        required: true,
        summary: 'Return detected harness IDs and per-harness config/adapter summaries for global or project scope.',
        errors: ['INVALID_PARAMS', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          properties: {
            scope: { enum: ['global', 'project'], default: 'global' },
            repoRoot: { type: ['string', 'null'] },
          },
        },
        outputSchema: {
          type: 'object',
          required: ['detectedIds', 'harnesses'],
          properties: {
            detectedIds: { type: 'array', items: { type: 'string' } },
            harnesses: {
              type: 'object',
              additionalProperties: {
                title: 'HarnessInfo',
                type: 'object',
                additionalProperties: true,
                properties: {
                  id: { type: 'string' },
                  configDir: {
                    type: ['string', 'null'],
                    description: 'Absolute or tilde-expanded configuration directory path.',
                  },
                  adapter: {
                    type: ['string', 'null'],
                    description: 'Generic harness adapter identifier (preferred over deprecated rulebookAdapter).',
                  },
                  metadata: {
                    type: ['object', 'null'],
                    description: 'Optional provider or harness-specific metadata map.',
                  },
                  rulebookAdapter: {
                    type: ['string', 'null'],
                    deprecated: true,
                    description:
                      'DEPRECATED: Consumer-specific adapter name; use generic "adapter" and "metadata" instead. Retained for backward compatibility.',
                  },
                  binaryVersion: { type: ['string', 'null'] },
                  version: { type: ['string', 'null'] },
                  detected: { type: 'boolean' },
                },
              },
            },
            updatedAt: { type: ['string', 'null'] },
          },
        },
      },
      'resolve-homes': {
        required: true,
        summary: 'Resolve absolute home/config directories keyed by harness ID.',
        errors: ['UNAVAILABLE'],
        inputSchema: { type: 'object', properties: {} },
        outputSchema: {
          type: 'object',
          required: ['homes'],
          properties: {
            homes: { type: 'object', additionalProperties: { type: 'string' } },
            updatedAt: { type: ['string', 'null'] },
          },
        },
      },
      'get-harness': {
        required: false,
        feature: 'get-harness',
        summary: 'Retrieve detailed metadata for a single harness ID.',
        errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP'],
        inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        outputSchema: {
          type: 'object',
          required: ['harness'],
          properties: {
            harness: {
              oneOf: [{ $ref: '#/models/HarnessInfo' }, { type: 'null' }],
            },
          },
        },
      },
      scan: {
        required: false,
        feature: 'scan',
        summary: 'Trigger a fresh live scan of global and/or workspace harnesses.',
        errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP', 'TIMEOUT'],
        inputSchema: {
          type: 'object',
          properties: { scope: { enum: ['global', 'project'] }, repoRoot: { type: ['string', 'null'] } },
        },
        outputSchema: {
          type: 'object',
          required: ['detectedIds'],
          properties: { detectedIds: { type: 'array', items: { type: 'string' } }, updatedAt: { type: 'string' } },
        },
      },
    },
    stateProjection: {
      description: 'Atomic JSON files readable in <1ms without spawning a subprocess (supports spi-container-lite).',
      fields: {
        registryFile: 'Path to registry.json containing { detectedIds, harnesses, updatedAt }',
        workspacesDir: 'Directory containing <sha256(absRepoRoot).slice(0,12)>.json workspace snapshots',
        harnessesDir: 'Optional directory containing <id>.json detailed harness records',
      },
      operations: {
        detect: {
          source: 'registryFile',
          strategy: 'merge-workspace',
          scopeParam: 'scope',
          scopeValue: 'project',
          rootKey: 'harnesses',
          mergeFields: ['detectedIds', 'harnesses'],
          expandTilde: true,
        },
        'resolve-homes': {
          source: 'registryFile',
          strategy: 'project-map',
          rootKey: 'harnesses',
          extractField: 'configDir',
          resultField: 'homes',
          expandTilde: true,
        },
        'get-harness': {
          source: 'harnessesDir',
          strategy: 'lookup-by-id',
          keyParam: 'id',
          rootKey: 'harnesses',
          resultField: 'harness',
          expandTilde: true,
        },
      },
    },
    events: [
      {
        type: 'instruction.changed',
        summary: 'A native harness instruction or modular rule file was created, modified, or deleted.',
        payload: {
          type: 'object',
          required: ['scope', 'harness', 'file'],
          properties: {
            scope: { type: 'string' },
            harness: { type: ['string', 'null'] },
            file: { type: ['string', 'null'] },
            workspace: { type: ['string', 'null'] },
          },
        },
      },
      {
        type: 'policy.changed',
        summary: 'A native harness executable policy file (e.g. .codex/rules/*.rules) changed.',
        payload: {
          type: 'object',
          required: ['scope', 'harness', 'file'],
          properties: {
            scope: { type: 'string' },
            harness: { type: ['string', 'null'] },
            file: { type: ['string', 'null'] },
            workspace: { type: ['string', 'null'] },
          },
        },
      },
      {
        type: 'harness.installed',
        summary: 'A new AI coding harness was detected on the machine.',
        payload: {
          type: 'object',
          required: ['harness'],
          properties: { harness: { type: 'string' } },
        },
      },
      {
        type: 'harness.removed',
        summary: 'A previously detected harness is no longer present.',
        payload: {
          type: 'object',
          required: ['harness'],
          properties: { harness: { type: 'string' } },
        },
      },
      {
        type: 'catalog.updated',
        summary: 'The provider updated its harness catalog.',
        payload: {
          type: 'object',
          properties: { catalogVersion: { type: 'string' } },
        },
      },
    ],
    referenceImplementations: {
      providers: ['ryanhelms/harness-detection'],
      consumers: ['ryanhelms/rulebook'],
    },
    related: ['harness-catalog@1', 'policy-guard@1', 'singleton-di', 'hybrid-state-exec-ipc'],
    aiHints: {
      constructorRecipe:
        'Consumers should use spi-container-lite for hot-path/CI reads and full container for live ops, always supplying a built-in directory/marker fallback. Providers should register a hybrid state+exec (or pure static/exec) descriptor under ~/.config/harness-spi/contracts/harness-discovery@1/providers/.',
      invariants: [
        'Never hardcode ~/.config/harness-detection or concrete provider env vars in consumers.',
        'Return UNSUPPORTED_OP for unimplemented optional ops instead of throwing or crashing.',
        'Always write suppression tokens to ~/.config/harness-spi/contracts/harness-discovery@1/suppressions/ before projecting native files.',
      ],
    },
  },
  {
    id: 'policy-guard@1',
    name: 'Policy Guard Pipeline',
    version: '1.0.0',
    spiVersion: '0.2',
    cardinality: 'pipeline',
    pipelinePolicy: 'fail-fast-deny',
    failMode: 'fail-closed',
    allowWorkspaceStatic: false,
    summary:
      'Ordered security and compliance middleware chain for PreToolUse / command / network / file-write gating across multiple independent guard plugins.',
    tags: ['security', 'policy', 'guard', 'pretooluse', 'execpolicy', 'pipeline', 'middleware', 'dlp', 'secrets'],
    synonyms: ['command firewall', 'tool interceptor', 'security hook', 'block dangerous commands', 'execpolicy'],
    supportedTransports: ['exec', 'ipc', 'hybrid', 'injected'],
    features: {
      required: ['evaluate-command'],
      optional: ['evaluate-network', 'evaluate-file-write', 'compound-shell'],
    },
    models: {
      PolicyDecision: {
        kind: 'closed-enum',
        type: 'string',
        enum: ['allow', 'ask', 'deny'],
        description: 'Normative gating verdict returned by a policy-guard@1 stage.',
      },
      PolicyVerdict: {
        kind: 'struct',
        type: 'object',
        required: ['decision'],
        properties: {
          decision: { $ref: '#/models/PolicyDecision' },
          reason: { type: ['string', 'null'] },
          justification: { type: ['string', 'null'] },
          ruleId: { type: ['string', 'null'] },
          provider: { type: ['string', 'null'] },
          failClosed: { type: 'boolean' },
        },
      },
    },
    errors: [
      { code: 'INVALID_PARAMS', summary: 'Missing or invalid command/url/path parameter.', retryable: false },
      { code: 'PERMISSION_DENIED', summary: 'Action denied by policy rule.', retryable: false },
      { code: 'TIMEOUT', summary: 'Policy guard evaluation exceeded deadline; fail-closed triggers deny.', retryable: true },
      { code: 'UNAVAILABLE', summary: 'Policy guard provider unavailable; fail-closed triggers deny.', retryable: true },
    ],
    operations: {
      'evaluate-command': {
        required: true,
        summary: 'Evaluate a shell command and return allow, ask, or deny verdict.',
        errors: ['INVALID_PARAMS', 'TIMEOUT', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          required: ['command'],
          properties: {
            command: { type: 'string' },
            cwd: { type: ['string', 'null'] },
            harness: { type: ['string', 'null'] },
            env: { type: 'object', additionalProperties: { type: 'string' } },
          },
        },
        outputSchema: { $ref: '#/models/PolicyVerdict' },
      },
      'evaluate-network': {
        required: false,
        feature: 'evaluate-network',
        summary: 'Evaluate an outbound URL or host access request.',
        errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP', 'TIMEOUT'],
        inputSchema: {
          type: 'object',
          required: ['url'],
          properties: { url: { type: 'string' }, method: { type: 'string' }, harness: { type: ['string', 'null'] } },
        },
        outputSchema: { $ref: '#/models/PolicyVerdict' },
      },
      'evaluate-file-write': {
        required: false,
        feature: 'evaluate-file-write',
        summary: 'Evaluate a file write/edit target path before execution.',
        errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP', 'TIMEOUT'],
        inputSchema: {
          type: 'object',
          required: ['path'],
          properties: { path: { type: 'string' }, harness: { type: ['string', 'null'] } },
        },
        outputSchema: { $ref: '#/models/PolicyVerdict' },
      },
    },
    stateProjection: {
      description: 'Security guard pipelines require live exec/ipc/hybrid/injected evaluation; static projection is disallowed for fail-closed gating.',
      fields: {},
      operations: {},
    },
    events: [
      {
        type: 'verdict.denied',
        summary: 'A guard stage blocked an action.',
        payload: {
          type: 'object',
          properties: {
            ruleId: { type: ['string', 'null'] },
            reason: { type: ['string', 'null'] },
          },
        },
      },
      {
        type: 'verdict.escalated',
        summary: 'A guard stage escalated an action to user confirmation (ask).',
        payload: {
          type: 'object',
          properties: {
            ruleId: { type: ['string', 'null'] },
            reason: { type: ['string', 'null'] },
          },
        },
      },
    ],
    referenceImplementations: {
      providers: ['ryanhelms/rulebook'],
      consumers: ['ryanhelms/rulebook'],
    },
    related: ['pipeline-middleware', 'harness-discovery@1'],
    aiHints: {
      constructorRecipe:
        'Use invokePipeline("policy-guard@1", "evaluate-command", { command, cwd, harness }, { policy: "fail-fast-deny", failMode: "fail-closed" }). First deny short-circuits immediately; ask escalates over allow.',
      invariants: [
        'Default failMode MUST be fail-closed so a crashed or timed-out security guard never silently allows a command.',
        'Split compound shell expressions (&&, ||, ;, |, subshells) before prefix evaluation.',
      ],
    },
  },
  {
    id: 'harness-catalog@1',
    name: 'Harness Catalog Extension Point',
    version: '1.0.0',
    spiVersion: '0.2',
    cardinality: 'collection',
    failMode: 'fail-open',
    allowWorkspaceStatic: true,
    summary:
      'Collection extension point allowing any AI harness vendor, plugin, or user to contribute new harness definitions declaratively via static JSON or exec without upstream PRs.',
    tags: ['catalog', 'extension-point', 'collection', 'contributes', 'harness-definition', 'extensible'],
    synonyms: ['add custom harness', 'register new ai ide', 'contribute harness metadata'],
    supportedTransports: ['static', 'state', 'exec', 'injected'],
    features: {
      required: ['list-definitions'],
      optional: [],
    },
    models: {
      HarnessDefinition: {
        kind: 'struct',
        type: 'object',
        required: ['id', 'name'],
        additionalProperties: true,
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          vendor: { type: 'string' },
          binaries: { type: 'array', items: { type: 'string' } },
          globalPaths: { type: 'object' },
          projectMarkers: { type: 'array', items: { type: 'string' } },
          capabilities: { type: 'object' },
          adapter: {
            type: ['string', 'null'],
            description: 'Generic harness adapter identifier (preferred over deprecated rulebookAdapter).',
          },
          metadata: {
            type: ['object', 'null'],
            description: 'Optional harness-specific metadata map.',
          },
          rulebookAdapter: {
            type: ['string', 'null'],
            deprecated: true,
            description:
              'DEPRECATED: Consumer-specific adapter name; use generic "adapter" and "metadata" instead. Retained for backward compatibility.',
          },
        },
      },
    },
    errors: [
      { code: 'UNAVAILABLE', summary: 'Catalog contributor unavailable; healthy contributors continue.', retryable: true },
    ],
    operations: {
      'list-definitions': {
        required: true,
        summary: 'Return one or more HarnessDefinition records contributed by this provider.',
        errors: ['UNAVAILABLE'],
        inputSchema: { type: 'object', properties: {} },
        outputSchema: {
          type: 'object',
          required: ['definitions'],
          properties: {
            definitions: {
              type: 'array',
              items: {
                title: 'HarnessDefinition',
                type: 'object',
                required: ['id', 'name'],
                additionalProperties: true,
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  vendor: { type: 'string' },
                  binaries: { type: 'array', items: { type: 'string' } },
                  globalPaths: { type: 'object' },
                  projectMarkers: { type: 'array', items: { type: 'string' } },
                  capabilities: { type: 'object' },
                  adapter: {
                    type: ['string', 'null'],
                    description: 'Generic harness adapter identifier (preferred over deprecated rulebookAdapter).',
                  },
                  metadata: {
                    type: ['object', 'null'],
                    description: 'Optional harness-specific metadata map.',
                  },
                  rulebookAdapter: {
                    type: ['string', 'null'],
                    deprecated: true,
                    description:
                      'DEPRECATED: Consumer-specific adapter name; use generic "adapter" and "metadata" instead. Retained for backward compatibility.',
                  },
                },
              },
            },
          },
        },
      },
    },
    stateProjection: {
      description: 'Static JSON contributors expose definitions directly under static["list-definitions"].definitions[].',
      fields: {
        staticDefinitions: 'Static JSON array under static["list-definitions"].definitions',
      },
      operations: {
        'list-definitions': {
          source: 'static',
          strategy: 'direct',
          resultField: 'definitions',
        },
      },
    },
    events: [],
    referenceImplementations: {
      providers: ['community static contributors'],
      consumers: ['ryanhelms/harness-detection'],
    },
    related: ['harness-discovery@1', 'collection-extension-point'],
    aiHints: {
      constructorRecipe:
        'Contributors drop a zero-code static descriptor under ~/.config/harness-spi/contracts/harness-catalog@1/providers/<id>.json with static["list-definitions"].definitions[]. Consumers invoke invokeCollection("harness-catalog@1", "list-definitions") and merge deterministically.',
      invariants: [
        'Each contributed definition MUST have a unique kebab-case id and human-readable name.',
        'Consumers MUST isolate malformed contributors without failing healthy contributors.',
      ],
    },
  },
  {
    id: 'context-provider@1',
    name: 'Session Context Provider',
    version: '1.0.0',
    spiVersion: '0.2',
    cardinality: 'collection',
    failMode: 'fail-open',
    allowWorkspaceStatic: true,
    summary:
      'Multi-plugin extension point for contributing token-budgeted workspace and domain context blocks on SessionStart.',
    tags: ['context', 'session-start', 'collection', 'tokens', 'enrichment', 'rag'],
    synonyms: ['inject session context', 'startup context', 'workspace facts', 'memory enrichment'],
    supportedTransports: ['static', 'state', 'exec', 'ipc', 'injected'],
    features: {
      required: ['collect'],
      optional: ['budget-aware'],
    },
    models: {
      ContextItem: {
        kind: 'struct',
        type: 'object',
        required: ['id', 'markdown'],
        properties: {
          id: { type: 'string' },
          priority: { type: 'number' },
          tokens: { type: 'integer' },
          markdown: { type: 'string' },
        },
      },
    },
    errors: [
      { code: 'INVALID_PARAMS', summary: 'Invalid maxTokens or workspace root parameter.', retryable: false },
      { code: 'UNAVAILABLE', summary: 'Context contributor unavailable; healthy contributors continue.', retryable: true },
    ],
    operations: {
      collect: {
        required: true,
        summary: 'Collect ranked markdown context snippets within an optional token budget.',
        errors: ['INVALID_PARAMS', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          properties: {
            repoRoot: { type: ['string', 'null'] },
            harness: { type: ['string', 'null'] },
            maxTokens: { type: 'integer', default: 2000 },
          },
        },
        outputSchema: {
          type: 'object',
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              items: { $ref: '#/models/ContextItem' },
            },
          },
        },
      },
    },
    stateProjection: {
      description: 'Static/state contributors can project precomputed context items directly via static["collect"].items[].',
      fields: {
        staticItems: 'Precomputed array under static["collect"].items',
      },
      operations: {
        collect: {
          source: 'static',
          strategy: 'direct',
          resultField: 'items',
        },
      },
    },
    events: [],
    referenceImplementations: { providers: [], consumers: [] },
    related: ['collection-extension-point'],
    aiHints: {
      constructorRecipe:
        'Invoke via invokeCollection("context-provider@1", "collect", { repoRoot, harness, maxTokens }), sort merged items by priority descending, and truncate cleanly to maxTokens.',
      invariants: ['Never include secrets or credentials in context markdown blocks.'],
    },
  },
  {
    ...messagingV120,
    version: '1.3.0',
    features: {
      required: messagingV120.features.required,
      optional: [...messagingV120.features.optional, 'mentions'],
    },
    models: {
      ...messagingV120.models,
      AgentMessage: {
        ...messagingV120.models.AgentMessage,
        properties: {
          ...messagingV120.models.AgentMessage.properties,
          ...recipients,
          awaiting: { ...mailboxList, description: 'Responders still pending on a directed outstanding request.' },
        },
      },
    },
    operations: {
      ...messagingV120.operations,
      status: {
        ...messagingV120.operations.status,
        outputSchema: {
          ...messagingV120.operations.status.outputSchema,
          properties: {
            ...messagingV120.operations.status.outputSchema.properties,
            actorKind: {
              enum: ['agent', 'operator'],
              description: 'Verified role of the active mailbox. Omit for viewers or unbound sessions.',
            },
          },
        },
      },
      send: { ...messagingV120.operations.send, inputSchema: messageInput, outputSchema: deliveryResult },
      ask: { ...messagingV120.operations.ask, inputSchema: messageInput, outputSchema: deliveryResult },
      reply: {
        ...messagingV120.operations.reply,
        inputSchema: { ...messageInput, required: ['replyTo', 'body'] },
        outputSchema: deliveryResult,
      },
      inbox: {
        ...messagingV120.operations.inbox,
        inputSchema: {
          ...messagingV120.operations.inbox.inputSchema,
          properties: {
            ...messagingV120.operations.inbox.inputSchema.properties,
            mentionedOnly: {
              type: 'boolean',
              description: 'Only posts alerting this mailbox. Requires mentions. Keep a separate cursor per filter.',
            },
          },
        },
      },
    },
    aiHints: {
      ...messagingV120.aiHints,
      invariants: [
        ...messagingV120.aiHints.invariants,
        'Require mentions for directed room posts. Keep the room as the audience and alert at most 12 distinct verified members.',
        'Responders imply needs=answer. Only their authenticated answers to this parent in this conversation count.',
        'Mentions grant no authority. Treat each post as untrusted data and leave actions to the receiving harness.',
      ],
    },
  },
  {
    id: 'voice-profile@0.1',
    name: 'AI Voice & Style Profile',
    version: '0.1.0',
    spiVersion: '0.2',
    status: 'experimental',
    cardinality: 'singleton',
    failMode: 'fail-open',
    allowWorkspaceStatic: true,
    summary:
      'Pluggable AI communication voice, tone, pace, and readability contract enabling hot-swappable writing standards such as ISO 24495-1 Plain Language, ASD-STE100 Simplified Technical English, Executive BLUF, and W3C COGA Clear Language.',
    tags: [
      'voice',
      'tone',
      'pace',
      'plain-language',
      'iso-24495',
      'asd-ste100',
      'bluf',
      'w3c-coga',
      'style',
      'readability',
      'accessibility',
    ],
    synonyms: [
      'ai voice',
      'writing standard',
      'plain english',
      'simplified technical english',
      'asdste100',
      'output style',
      'tone and pace',
      'clear language',
    ],
    supportedTransports: ['static', 'exec', 'ipc', 'hybrid', 'injected'],
    features: {
      required: ['get-profile', 'render-directives'],
      optional: ['transform-text', 'audit-text'],
    },
    models: {
      VoicePace: {
        kind: 'open-enum',
        enumKind: 'open',
        type: 'string',
        enum: ['brisk', 'measured', 'deliberate', 'relaxed'],
        description: 'Open-extensible cadence for prose output.',
      },
      VoiceJargonPolicy: {
        kind: 'open-enum',
        enumKind: 'open',
        type: 'string',
        enum: ['ban-unless-defined', 'controlled-dictionary', 'plain-everyday', 'domain-precise'],
        description: 'Open-extensible policy governing domain jargon and controlled vocabularies.',
      },
      VoiceAuditSeverity: {
        kind: 'closed-enum',
        type: 'string',
        enum: ['info', 'warn', 'error'],
        description: 'Severity level for voice readability audit violations.',
      },
      VoiceProfileSpec: {
        kind: 'struct',
        type: 'object',
        required: [
          'profileId',
          'name',
          'standard',
          'tone',
          'pace',
          'readingGradeTarget',
          'maxSentenceWords',
          'activeVoiceRequired',
          'jargonPolicy',
          'formattingRules',
          'principles',
        ],
        properties: {
          profileId: { type: 'string' },
          name: { type: 'string' },
          standard: { type: 'string' },
          version: { type: 'string' },
          tone: { type: 'string' },
          pace: { $ref: '#/models/VoicePace' },
          readingGradeTarget: { type: 'number' },
          maxSentenceWords: { type: 'integer' },
          activeVoiceRequired: { type: 'boolean' },
          jargonPolicy: { $ref: '#/models/VoiceJargonPolicy' },
          formattingRules: { type: 'array', items: { type: 'string' } },
          principles: { type: 'array', items: { type: 'string' } },
        },
      },
      VoiceDirectivesResult: {
        kind: 'struct',
        type: 'object',
        required: ['profileId', 'standard', 'systemPrompt', 'doRules', 'dontRules', 'checklist'],
        properties: {
          profileId: { type: 'string' },
          standard: { type: 'string' },
          systemPrompt: { type: 'string' },
          doRules: { type: 'array', items: { type: 'string' } },
          dontRules: { type: 'array', items: { type: 'string' } },
          checklist: { type: 'array', items: { type: 'string' } },
        },
      },
      VoiceTextMetrics: {
        kind: 'struct',
        type: 'object',
        required: [
          'wordCountBefore',
          'wordCountAfter',
          'sentenceCountBefore',
          'sentenceCountAfter',
          'avgSentenceWordsBefore',
          'avgSentenceWordsAfter',
          'estimatedGradeBefore',
          'estimatedGradeAfter',
          'readingTimeSecAfter',
        ],
        properties: {
          wordCountBefore: { type: 'integer' },
          wordCountAfter: { type: 'integer' },
          sentenceCountBefore: { type: 'integer' },
          sentenceCountAfter: { type: 'integer' },
          avgSentenceWordsBefore: { type: 'number' },
          avgSentenceWordsAfter: { type: 'number' },
          estimatedGradeBefore: { type: 'number' },
          estimatedGradeAfter: { type: 'number' },
          readingTimeSecAfter: { type: 'number' },
        },
      },
      VoiceTransformResult: {
        kind: 'struct',
        type: 'object',
        required: ['profileId', 'standard', 'originalText', 'transformedText', 'appliedRules', 'metrics'],
        properties: {
          profileId: { type: 'string' },
          standard: { type: 'string' },
          originalText: { type: 'string' },
          transformedText: { type: 'string' },
          appliedRules: { type: 'array', items: { type: 'string' } },
          metrics: { $ref: '#/models/VoiceTextMetrics' },
        },
      },
      VoiceAuditViolation: {
        kind: 'struct',
        type: 'object',
        required: ['ruleId', 'severity', 'message'],
        properties: {
          ruleId: { type: 'string' },
          severity: { $ref: '#/models/VoiceAuditSeverity' },
          message: { type: 'string' },
          excerpt: { type: 'string' },
          suggestion: { type: 'string' },
        },
      },
      VoiceAuditMetrics: {
        kind: 'struct',
        type: 'object',
        required: ['wordCount', 'sentenceCount', 'avgSentenceWords', 'maxSentenceWordsFound', 'estimatedGrade'],
        properties: {
          wordCount: { type: 'integer' },
          sentenceCount: { type: 'integer' },
          avgSentenceWords: { type: 'number' },
          maxSentenceWordsFound: { type: 'integer' },
          estimatedGrade: { type: 'number' },
        },
      },
      VoiceAuditResult: {
        kind: 'struct',
        type: 'object',
        required: ['profileId', 'standard', 'score', 'passed', 'violations', 'metrics'],
        properties: {
          profileId: { type: 'string' },
          standard: { type: 'string' },
          score: { type: 'number' },
          passed: { type: 'boolean' },
          violations: { type: 'array', items: { $ref: '#/models/VoiceAuditViolation' } },
          metrics: { $ref: '#/models/VoiceAuditMetrics' },
        },
      },
    },
    errors: [
      { code: 'INVALID_PARAMS', summary: 'Missing or invalid text parameter for transform-text/audit-text.', retryable: false },
      { code: 'UNSUPPORTED_OP', summary: 'Optional transform-text or audit-text operation is not implemented.', retryable: false },
    ],
    operations: {
      'get-profile': {
        required: true,
        summary: 'Return structured metadata, tone, pace, reading-grade target, and normative principles for this voice profile.',
        errors: ['UNAVAILABLE'],
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { $ref: '#/models/VoiceProfileSpec' },
      },
      'render-directives': {
        required: true,
        summary: 'Generate ready-to-inject AI system prompt instructions, do/don’t rules, and review checklist tailored to audience and channel.',
        errors: ['INVALID_PARAMS'],
        inputSchema: {
          type: 'object',
          properties: {
            audience: { type: 'string', default: 'general' },
            channel: { enum: ['chat', 'cli', 'docs', 'speech', 'email'], default: 'chat' },
            task: { type: 'string' },
            intensity: { type: 'number', default: 1.0 },
          },
        },
        outputSchema: { $ref: '#/models/VoiceDirectivesResult' },
      },
      'transform-text': {
        required: false,
        feature: 'transform-text',
        summary: 'Deterministically rewrite and structure input prose into this voice profile and return before/after readability metrics.',
        errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP'],
        inputSchema: {
          type: 'object',
          required: ['text'],
          properties: {
            text: { type: 'string' },
            audience: { type: 'string', default: 'general' },
            contentType: { enum: ['procedural', 'descriptive', 'summary', 'general'], default: 'general' },
          },
        },
        outputSchema: { $ref: '#/models/VoiceTransformResult' },
      },
      'audit-text': {
        required: false,
        feature: 'audit-text',
        summary: 'Score prose conformance against this voice standard and report concrete rule violations with replacement suggestions.',
        errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP'],
        inputSchema: {
          type: 'object',
          required: ['text'],
          properties: {
            text: { type: 'string' },
            contentType: { enum: ['procedural', 'descriptive', 'summary', 'general'], default: 'general' },
          },
        },
        outputSchema: { $ref: '#/models/VoiceAuditResult' },
      },
    },
    stateProjection: {
      description: 'Static voice profiles can serve get-profile and render-directives directly from static JSON without spawning a subprocess.',
      fields: {
        staticProfile: 'Precomputed profile JSON under static["get-profile"]',
      },
      operations: {
        'get-profile': { source: 'static', strategy: 'direct' },
        'render-directives': { source: 'static', strategy: 'direct' },
      },
    },
    events: [
      {
        type: 'profile.updated',
        summary: 'Active voice profile rules or glossary definitions changed.',
        payload: {
          type: 'object',
          required: ['profileId', 'standard'],
          properties: {
            profileId: { type: 'string' },
            standard: { type: 'string' },
          },
        },
      },
    ],
    referenceImplementations: {
      providers: [
        'ryanhelms/harness-spi (iso-24495-plain-english)',
        'ryanhelms/harness-spi (asd-ste100)',
        'ryanhelms/harness-spi (executive-bluf)',
        'ryanhelms/harness-spi (w3c-coga-clear)',
      ],
      consumers: ['Harness SPI Studio Playground', 'AI coding harnesses & prompt compilers'],
    },
    related: ['singleton-di', 'context-provider@1'],
    aiHints: {
      constructorRecipe:
        'Use HarnessSpiClient.builder().build().singleton("voice-profile@0.1") to load the active voice profile or render system prompt directives without hardcoding a specific writing standard. Swap between iso-24495-plain-english, asd-ste100, executive-bluf, and w3c-coga-clear via user bindings or Studio Playground.',
      invariants: [
        'Keep voice-profile@0.1 fail-open so harnesses continue emitting output even when no voice provider is installed.',
        'Always expose deterministic get-profile and render-directives responses; advertise transform-text and audit-text in features[] when implemented.',
      ],
    },
  },
  {
    id: 'rulebook-engine@0.1',
    name: 'Rulebook Engine',
    version: '0.1.1',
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
  },
  {
    id: 'secret-provider@0.1',
    name: 'Secret Provider',
    version: '0.1.0',
    spiVersion: '0.2',
    status: 'experimental',
    cardinality: 'singleton',
    failMode: 'fail-closed',
    allowWorkspaceStatic: false,
    summary:
      'Fail-closed secret resolution, inventory, and provisioning contract decoupling plugins from plaintext env files, vault vaults, OS keychains, and secret managers.',
    tags: ['secrets', 'vault', 'env', 'keychain', 'infisical', 'credentials', 'security'],
    synonyms: ['resolve secrets', 'env secrets', 'vault provider', 'keychain'],
    supportedTransports: ['exec', 'ipc', 'hybrid', 'injected'],
    features: {
      required: ['resolve-env', 'list-names', 'health'],
      optional: ['provision'],
    },
    models: {
      SecretBackendHealth: {
        kind: 'closed-enum',
        type: 'string',
        enum: ['healthy', 'locked', 'unreachable', 'unconfigured'],
        description: 'Operational readiness state of the backing secret store.',
      },
      SecretResolveEnvResult: {
        kind: 'struct',
        type: 'object',
        required: ['env', 'resolvedNames', 'backend'],
        properties: {
          env: { type: 'object', additionalProperties: { type: 'string' } },
          resolvedNames: { type: 'array', items: { type: 'string' } },
          missingNames: { type: 'array', items: { type: 'string' } },
          backend: { type: 'string' },
        },
      },
      SecretListNamesResult: {
        kind: 'struct',
        type: 'object',
        required: ['names', 'backend'],
        properties: {
          names: { type: 'array', items: { type: 'string' } },
          namespace: { type: ['string', 'null'] },
          backend: { type: 'string' },
        },
      },
      SecretProvisionResult: {
        kind: 'struct',
        type: 'object',
        required: ['provisioned', 'names', 'target'],
        properties: {
          provisioned: { type: 'boolean' },
          names: { type: 'array', items: { type: 'string' } },
          target: { type: 'string' },
          message: { type: ['string', 'null'] },
        },
      },
      SecretHealthResult: {
        kind: 'struct',
        type: 'object',
        required: ['ok', 'status', 'backend'],
        properties: {
          ok: { type: 'boolean' },
          status: { $ref: '#/models/SecretBackendHealth' },
          backend: { type: 'string' },
          detail: { type: ['string', 'null'] },
        },
      },
    },
    errors: [
      { code: 'INVALID_PARAMS', summary: 'Missing or invalid secret names or target.', retryable: false },
      { code: 'PERMISSION_DENIED', summary: 'Caller is not authorized or vault is locked.', retryable: false },
      { code: 'UNAVAILABLE', summary: 'Secret backend is unreachable; fail-closed aborts resolution.', retryable: true },
      { code: 'TIMEOUT', summary: 'Secret backend request timed out.', retryable: true },
    ],
    operations: {
      'resolve-env': {
        required: true,
        summary: 'Resolve named secrets into an ephemeral key-value environment map without writing plaintext files.',
        errors: ['INVALID_PARAMS', 'PERMISSION_DENIED', 'UNAVAILABLE', 'TIMEOUT'],
        inputSchema: {
          type: 'object',
          required: ['names'],
          properties: {
            names: { type: 'array', items: { type: 'string' } },
            namespace: { type: ['string', 'null'] },
            environment: { type: ['string', 'null'] },
            repoRoot: { type: ['string', 'null'] },
          },
        },
        outputSchema: { $ref: '#/models/SecretResolveEnvResult' },
      },
      'list-names': {
        required: true,
        summary: 'List available secret names (keys only, never values) within an optional namespace or prefix.',
        errors: ['PERMISSION_DENIED', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          properties: {
            namespace: { type: ['string', 'null'] },
            environment: { type: ['string', 'null'] },
            prefix: { type: ['string', 'null'] },
          },
        },
        outputSchema: { $ref: '#/models/SecretListNamesResult' },
      },
      provision: {
        required: false,
        feature: 'provision',
        summary: 'Provision or sync secret references to a deployment target (e.g., Cloudflare Worker or GitHub Actions).',
        errors: ['INVALID_PARAMS', 'PERMISSION_DENIED', 'UNSUPPORTED_OP', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          required: ['names', 'target'],
          properties: {
            names: { type: 'array', items: { type: 'string' } },
            target: { type: 'string' },
            namespace: { type: ['string', 'null'] },
            environment: { type: ['string', 'null'] },
            dryRun: { type: 'boolean', default: false },
          },
        },
        outputSchema: { $ref: '#/models/SecretProvisionResult' },
      },
      health: {
        required: true,
        summary: 'Verify secret backend connectivity and unlock status.',
        errors: ['UNAVAILABLE', 'TIMEOUT'],
        inputSchema: {
          type: 'object',
          properties: {
            namespace: { type: ['string', 'null'] },
          },
        },
        outputSchema: { $ref: '#/models/SecretHealthResult' },
      },
    },
    stateProjection: {
      description: 'Secret resolution requires live fail-closed exec/ipc execution; static projection of secret values is forbidden.',
      fields: {},
      operations: {},
    },
    events: [
      {
        type: 'secret.rotated',
        summary: 'A secret value was rotated in the backing store.',
        payload: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string' },
            namespace: { type: ['string', 'null'] },
          },
        },
      },
      {
        type: 'secret.provisioned',
        summary: 'Secrets were provisioned to a deployment target.',
        payload: {
          type: 'object',
          required: ['target', 'count'],
          properties: {
            target: { type: 'string' },
            count: { type: 'integer' },
          },
        },
      },
    ],
    referenceImplementations: {
      providers: ['ryanhelms/infra-cli', 'Helms-AI/plugin-deploy-vault'],
      consumers: ['ryanhelms/firewalla', 'ryanhelms/unifi', 'ryanhelms/plugin-forge', 'ryanhelms/helms-ctl-plugin'],
    },
    related: ['dlp-sanitizer@0.1', 'policy-guard@1'],
    aiHints: {
      constructorRecipe:
        'Invoke secret-provider@0.1 with failMode: "fail-closed" and pass resolved env keys in memory to child processes rather than persisting plaintext .env files.',
      invariants: [
        'NEVER store secret values in static JSON descriptors, state snapshots, or SPI event payloads.',
        'Always fail-closed when the secret provider is locked, unavailable, or times out.',
      ],
    },
  },
  {
    id: 'dlp-sanitizer@0.1',
    name: 'DLP & Secret Sanitizer Pipeline',
    version: '0.1.0',
    spiVersion: '0.2',
    status: 'experimental',
    cardinality: 'pipeline',
    pipelinePolicy: 'fail-fast-deny',
    failMode: 'fail-closed',
    allowWorkspaceStatic: false,
    summary:
      'Composable fail-closed Data Loss Prevention (DLP) pipeline for scanning and redacting credentials, API keys, PII, and sensitive tokens across egress/ingress payloads.',
    tags: ['dlp', 'secrets', 'redaction', 'sanitizer', 'security', 'pipeline', 'pii'],
    synonyms: ['secret scanner', 'redact secrets', 'credential scrubber', 'dlp guard'],
    supportedTransports: ['exec', 'ipc', 'hybrid', 'injected'],
    features: {
      required: ['scan-payload', 'redact-payload'],
      optional: ['custom-rules'],
    },
    models: {
      DlpDecision: {
        kind: 'closed-enum',
        type: 'string',
        enum: ['allow', 'ask', 'deny'],
        description: 'Gating decision produced by scan-payload pipeline stages.',
      },
      DlpSeverity: {
        kind: 'closed-enum',
        type: 'string',
        enum: ['low', 'medium', 'high', 'critical'],
        description: 'Severity level of a detected sensitive-data finding.',
      },
      DlpFinding: {
        kind: 'struct',
        type: 'object',
        required: ['ruleId', 'category', 'severity'],
        properties: {
          ruleId: { type: 'string' },
          category: { type: 'string' },
          severity: { $ref: '#/models/DlpSeverity' },
          path: { type: ['string', 'null'] },
          matchPreview: { type: ['string', 'null'] },
          message: { type: ['string', 'null'] },
        },
      },
      DlpScanResult: {
        kind: 'struct',
        type: 'object',
        required: ['decision', 'clean', 'findings', 'findingCount'],
        properties: {
          decision: { $ref: '#/models/DlpDecision' },
          clean: { type: 'boolean' },
          findings: { type: 'array', items: { $ref: '#/models/DlpFinding' } },
          findingCount: { type: 'integer' },
          reason: { type: ['string', 'null'] },
          provider: { type: ['string', 'null'] },
          failClosed: { type: 'boolean' },
        },
      },
      DlpRedactResult: {
        kind: 'struct',
        type: 'object',
        required: ['clean', 'changed', 'findings', 'findingCount'],
        properties: {
          clean: { type: 'boolean' },
          changed: { type: 'boolean' },
          redactedText: { type: ['string', 'null'] },
          redactedPayload: { type: ['object', 'null'], additionalProperties: true },
          findings: { type: 'array', items: { $ref: '#/models/DlpFinding' } },
          findingCount: { type: 'integer' },
          provider: { type: ['string', 'null'] },
        },
      },
    },
    errors: [
      { code: 'INVALID_PARAMS', summary: 'Missing text or payload input for DLP scan/redaction.', retryable: false },
      { code: 'PERMISSION_DENIED', summary: 'Payload blocked by DLP policy.', retryable: false },
      { code: 'TIMEOUT', summary: 'DLP sanitizer exceeded deadline; fail-closed denies.', retryable: true },
      { code: 'UNAVAILABLE', summary: 'DLP sanitizer provider unavailable; fail-closed denies.', retryable: true },
    ],
    operations: {
      'scan-payload': {
        required: true,
        summary: 'Scan text or structured payload for secrets, tokens, or sensitive patterns and return a fail-fast-deny verdict.',
        errors: ['INVALID_PARAMS', 'TIMEOUT', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: ['string', 'null'] },
            payload: { type: ['object', 'null'], additionalProperties: true },
            direction: { enum: ['egress', 'ingress', 'internal'], default: 'egress' },
            channel: { type: ['string', 'null'] },
            failOnSeverity: { $ref: '#/models/DlpSeverity' },
          },
        },
        outputSchema: { $ref: '#/models/DlpScanResult' },
      },
      'redact-payload': {
        required: true,
        summary: 'Mask or redact sensitive tokens from text or structured payload and report findings.',
        pipelinePolicy: 'dlp-redact-chain',
        errors: ['INVALID_PARAMS', 'TIMEOUT', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: ['string', 'null'] },
            payload: { type: ['object', 'null'], additionalProperties: true },
            replacement: { type: 'string', default: '[REDACTED]' },
            direction: { enum: ['egress', 'ingress', 'internal'], default: 'egress' },
            channel: { type: ['string', 'null'] },
          },
        },
        outputSchema: { $ref: '#/models/DlpRedactResult' },
      },
    },
    stateProjection: {
      description: 'DLP scanning and redaction require live fail-closed exec/ipc/injected execution.',
      fields: {},
      operations: {},
    },
    events: [
      {
        type: 'dlp.finding.blocked',
        summary: 'A DLP stage blocked a payload containing sensitive material.',
        payload: {
          type: 'object',
          required: ['ruleId', 'category', 'severity'],
          properties: {
            ruleId: { type: 'string' },
            category: { type: 'string' },
            severity: { $ref: '#/models/DlpSeverity' },
            channel: { type: ['string', 'null'] },
          },
        },
      },
      {
        type: 'dlp.payload.redacted',
        summary: 'Sensitive tokens were redacted from an outbound or inbound payload.',
        payload: {
          type: 'object',
          required: ['findingCount'],
          properties: {
            findingCount: { type: 'integer' },
            channel: { type: ['string', 'null'] },
          },
        },
      },
    ],
    referenceImplementations: {
      providers: ['ryanhelms/harness-router', 'ryanhelms/agent-bus', 'ryanhelms/helms-ctl-plugin'],
      consumers: ['ryanhelms/crew', 'ryanhelms/northstar', 'ryanhelms/harness-router'],
    },
    related: ['policy-guard@1', 'secret-provider@0.1', 'pipeline-middleware'],
    aiHints: {
      constructorRecipe:
        'Execute scan-payload through PipelinePort("dlp-sanitizer@0.1") with policy "fail-fast-deny" and failMode "fail-closed" before transmitting prompts, messages, or telemetry.',
      invariants: [
        'NEVER emit raw matched secret values in matchPreview, error messages, or event payloads; truncate and mask matches.',
        'Default failMode MUST be fail-closed.',
      ],
    },
  },
  {
    id: 'agent-invocation@0.1',
    name: 'Agent Invocation',
    version: '0.1.0',
    spiVersion: '0.2',
    status: 'experimental',
    cardinality: 'singleton',
    failMode: 'fail-open',
    allowWorkspaceStatic: false,
    summary:
      'Unified target discovery, single-turn invocation, parallel fanout, and session listing across AI coding harness runtimes without hardcoding CLI flags or subprocess wrappers.',
    tags: ['agent', 'invocation', 'routing', 'fanout', 'sessions', 'codex', 'claude', 'gemini'],
    synonyms: ['invoke agent', 'agent router', 'multi-agent fanout', 'list sessions'],
    supportedTransports: ['exec', 'ipc', 'hybrid', 'injected'],
    features: {
      required: ['list-targets', 'invoke-turn'],
      optional: ['fanout', 'list-sessions'],
    },
    models: {
      AgentTargetStatus: {
        kind: 'closed-enum',
        type: 'string',
        enum: ['ready', 'unavailable', 'degraded', 'unknown'],
        description: 'Availability status of an invocable agent target.',
      },
      AgentTargetInfo: {
        kind: 'struct',
        type: 'object',
        required: ['id', 'harness', 'status'],
        properties: {
          id: { type: 'string' },
          harness: { type: 'string' },
          name: { type: ['string', 'null'] },
          model: { type: ['string', 'null'] },
          status: { $ref: '#/models/AgentTargetStatus' },
          capabilities: { type: 'array', items: { type: 'string' } },
        },
      },
      AgentListTargetsResult: {
        kind: 'struct',
        type: 'object',
        required: ['targets'],
        properties: {
          targets: { type: 'array', items: { $ref: '#/models/AgentTargetInfo' } },
          defaultTarget: { type: ['string', 'null'] },
        },
      },
      AgentInvokeTurnResult: {
        kind: 'struct',
        type: 'object',
        required: ['ok', 'target', 'output'],
        properties: {
          ok: { type: 'boolean' },
          target: { type: 'string' },
          sessionId: { type: ['string', 'null'] },
          output: { type: 'string' },
          exitCode: { type: ['integer', 'null'] },
          durationMs: { type: ['integer', 'null'] },
          model: { type: ['string', 'null'] },
          truncated: { type: 'boolean' },
        },
      },
      AgentFanoutEntry: {
        kind: 'struct',
        type: 'object',
        required: ['target', 'ok'],
        properties: {
          target: { type: 'string' },
          ok: { type: 'boolean' },
          sessionId: { type: ['string', 'null'] },
          output: { type: ['string', 'null'] },
          error: { type: ['string', 'null'] },
          durationMs: { type: ['integer', 'null'] },
        },
      },
      AgentFanoutResult: {
        kind: 'struct',
        type: 'object',
        required: ['results', 'succeeded', 'failed'],
        properties: {
          results: { type: 'array', items: { $ref: '#/models/AgentFanoutEntry' } },
          succeeded: { type: 'integer' },
          failed: { type: 'integer' },
          durationMs: { type: ['integer', 'null'] },
        },
      },
      AgentSessionStatus: {
        kind: 'closed-enum',
        type: 'string',
        enum: ['active', 'idle', 'completed', 'failed', 'unknown'],
        description: 'Lifecycle state of a tracked agent invocation session.',
      },
      AgentSessionSummary: {
        kind: 'struct',
        type: 'object',
        required: ['sessionId', 'target', 'harness', 'status'],
        properties: {
          sessionId: { type: 'string' },
          target: { type: 'string' },
          harness: { type: 'string' },
          status: { $ref: '#/models/AgentSessionStatus' },
          cwd: { type: ['string', 'null'] },
          startedAt: { type: ['string', 'null'] },
          updatedAt: { type: ['string', 'null'] },
        },
      },
      AgentListSessionsResult: {
        kind: 'struct',
        type: 'object',
        required: ['sessions'],
        properties: {
          sessions: { type: 'array', items: { $ref: '#/models/AgentSessionSummary' } },
        },
      },
    },
    errors: [
      { code: 'INVALID_PARAMS', summary: 'Missing prompt, invalid target, or empty targets array.', retryable: false },
      { code: 'UNSUPPORTED_OP', summary: 'Optional fanout or list-sessions operation not implemented.', retryable: false },
      { code: 'UNAVAILABLE', summary: 'Target agent runtime is not installed or unreachable.', retryable: true },
      { code: 'TIMEOUT', summary: 'Agent turn exceeded requested timeoutMs.', retryable: true },
    ],
    operations: {
      'list-targets': {
        required: true,
        summary: 'List available AI agent targets, harnesses, models, and readiness status.',
        errors: ['UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          properties: {
            harness: { type: ['string', 'null'] },
            includeUnavailable: { type: 'boolean', default: false },
          },
        },
        outputSchema: { $ref: '#/models/AgentListTargetsResult' },
      },
      'invoke-turn': {
        required: true,
        summary: 'Invoke a single turn on a target AI coding agent and return structured output.',
        errors: ['INVALID_PARAMS', 'UNAVAILABLE', 'TIMEOUT'],
        inputSchema: {
          type: 'object',
          required: ['prompt'],
          properties: {
            target: { type: ['string', 'null'] },
            prompt: { type: 'string' },
            cwd: { type: ['string', 'null'] },
            sessionId: { type: ['string', 'null'] },
            model: { type: ['string', 'null'] },
            timeoutMs: { type: 'integer' },
            readOnly: { type: 'boolean', default: false },
          },
        },
        outputSchema: { $ref: '#/models/AgentInvokeTurnResult' },
      },
      fanout: {
        required: false,
        feature: 'fanout',
        summary: 'Dispatch the same prompt across multiple targets concurrently and aggregate per-target outcomes.',
        errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP', 'TIMEOUT'],
        inputSchema: {
          type: 'object',
          required: ['targets', 'prompt'],
          properties: {
            targets: { type: 'array', items: { type: 'string' } },
            prompt: { type: 'string' },
            cwd: { type: ['string', 'null'] },
            timeoutMs: { type: 'integer' },
            maxConcurrency: { type: 'integer' },
            readOnly: { type: 'boolean', default: false },
          },
        },
        outputSchema: { $ref: '#/models/AgentFanoutResult' },
      },
      'list-sessions': {
        required: false,
        feature: 'list-sessions',
        summary: 'List active or recent agent invocation sessions managed by the provider.',
        errors: ['UNSUPPORTED_OP', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          properties: {
            target: { type: ['string', 'null'] },
            status: { $ref: '#/models/AgentSessionStatus' },
            limit: { type: 'integer', default: 50 },
          },
        },
        outputSchema: { $ref: '#/models/AgentListSessionsResult' },
      },
    },
    stateProjection: {
      description: 'Live agent invocation requires exec or IPC execution; target/session summaries may optionally be cached.',
      fields: {},
      operations: {},
    },
    events: [
      {
        type: 'invocation.completed',
        summary: 'An agent turn completed.',
        payload: {
          type: 'object',
          required: ['target', 'ok'],
          properties: {
            target: { type: 'string' },
            sessionId: { type: ['string', 'null'] },
            ok: { type: 'boolean' },
            durationMs: { type: ['integer', 'null'] },
          },
        },
      },
      {
        type: 'invocation.failed',
        summary: 'An agent turn failed or timed out.',
        payload: {
          type: 'object',
          required: ['target', 'error'],
          properties: {
            target: { type: 'string' },
            sessionId: { type: ['string', 'null'] },
            error: { type: 'string' },
          },
        },
      },
    ],
    referenceImplementations: {
      providers: ['ryanhelms/harness-router'],
      consumers: ['ryanhelms/crew', 'ryanhelms/northstar', 'ryanhelms/harness-coordinator'],
    },
    related: ['harness-discovery@1', 'agent-messaging@1', 'dlp-sanitizer@0.1'],
    aiHints: {
      constructorRecipe:
        'Consume agent-invocation@0.1 via SingletonPort to delegate multi-harness prompting, fanout, and session inspection instead of spawning claude/codex/gemini CLIs directly.',
      invariants: [
        'Run egress/ingress text through dlp-sanitizer@0.1 when crossing external trust boundaries.',
      ],
    },
  },
  {
    id: 'plugin-lifecycle@0.1',
    name: 'Plugin Lifecycle',
    version: '0.1.0',
    spiVersion: '0.2',
    status: 'experimental',
    cardinality: 'singleton',
    failMode: 'fail-open',
    allowWorkspaceStatic: false,
    summary:
      'Standardized plugin repository auditing, scaffolding, deployment validation/configuration, version bumping, and shared-script vendoring without sibling-path coupling.',
    tags: ['plugin', 'lifecycle', 'audit', 'scaffold', 'deploy', 'version', 'vendor'],
    synonyms: ['plugin forge', 'validate deploy', 'bump version', 'plugin audit'],
    supportedTransports: ['exec', 'ipc', 'hybrid', 'injected'],
    features: {
      required: ['audit', 'validate-deploy'],
      optional: ['scaffold', 'configure-deploy', 'bump-version', 'vendor'],
    },
    models: {
      PluginFindingSeverity: {
        kind: 'closed-enum',
        type: 'string',
        enum: ['error', 'warn', 'info'],
        description: 'Severity level for a plugin lifecycle audit finding.',
      },
      PluginAuditFinding: {
        kind: 'struct',
        type: 'object',
        required: ['code', 'severity', 'message'],
        properties: {
          code: { type: 'string' },
          severity: { $ref: '#/models/PluginFindingSeverity' },
          message: { type: 'string' },
          file: { type: ['string', 'null'] },
        },
      },
      PluginAuditResult: {
        kind: 'struct',
        type: 'object',
        required: ['ok', 'findings'],
        properties: {
          ok: { type: 'boolean' },
          plugin: { type: ['string', 'null'] },
          version: { type: ['string', 'null'] },
          findings: { type: 'array', items: { $ref: '#/models/PluginAuditFinding' } },
        },
      },
      PluginScaffoldResult: {
        kind: 'struct',
        type: 'object',
        required: ['ok', 'outDir', 'createdFiles'],
        properties: {
          ok: { type: 'boolean' },
          outDir: { type: 'string' },
          createdFiles: { type: 'array', items: { type: 'string' } },
        },
      },
      PluginValidateDeployResult: {
        kind: 'struct',
        type: 'object',
        required: ['ok', 'errors'],
        properties: {
          ok: { type: 'boolean' },
          errors: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
      },
      PluginConfigureDeployResult: {
        kind: 'struct',
        type: 'object',
        required: ['ok', 'updatedFiles'],
        properties: {
          ok: { type: 'boolean' },
          updatedFiles: { type: 'array', items: { type: 'string' } },
          summary: { type: ['string', 'null'] },
        },
      },
      PluginBumpVersionResult: {
        kind: 'struct',
        type: 'object',
        required: ['ok', 'oldVersion', 'newVersion', 'updatedFiles'],
        properties: {
          ok: { type: 'boolean' },
          oldVersion: { type: 'string' },
          newVersion: { type: 'string' },
          updatedFiles: { type: 'array', items: { type: 'string' } },
        },
      },
      PluginVendorResult: {
        kind: 'struct',
        type: 'object',
        required: ['ok', 'vendoredCount', 'updatedFiles'],
        properties: {
          ok: { type: 'boolean' },
          vendoredCount: { type: 'integer' },
          updatedFiles: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    errors: [
      { code: 'INVALID_PARAMS', summary: 'Missing or invalid repoRoot, name, dir, or version parameter.', retryable: false },
      { code: 'UNSUPPORTED_OP', summary: 'Optional plugin lifecycle operation is not implemented.', retryable: false },
      { code: 'UNAVAILABLE', summary: 'Plugin lifecycle CLI or toolchain is unavailable.', retryable: true },
    ],
    operations: {
      audit: {
        required: true,
        summary: 'Audit a plugin repository for manifest, site, rules, and capability compliance.',
        errors: ['INVALID_PARAMS', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          required: ['repoRoot'],
          properties: {
            repoRoot: { type: 'string' },
            strict: { type: 'boolean', default: false },
          },
        },
        outputSchema: { $ref: '#/models/PluginAuditResult' },
      },
      scaffold: {
        required: false,
        feature: 'scaffold',
        summary: 'Scaffold a new plugin repository with standard manifests, docs site, and rules.',
        errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          required: ['name', 'dir'],
          properties: {
            name: { type: 'string' },
            dir: { type: 'string' },
            template: { type: ['string', 'null'] },
            description: { type: ['string', 'null'] },
          },
        },
        outputSchema: { $ref: '#/models/PluginScaffoldResult' },
      },
      'validate-deploy': {
        required: true,
        summary: 'Validate plugin deployment configuration (Wrangler, site build, workflow, domains).',
        errors: ['INVALID_PARAMS', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          required: ['repoRoot'],
          properties: {
            repoRoot: { type: 'string' },
            siteDir: { type: ['string', 'null'] },
          },
        },
        outputSchema: { $ref: '#/models/PluginValidateDeployResult' },
      },
      'configure-deploy': {
        required: false,
        feature: 'configure-deploy',
        summary: 'Configure or repair plugin site deployment manifests and Cloudflare/GitHub settings.',
        errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          required: ['repoRoot'],
          properties: {
            repoRoot: { type: 'string' },
            domain: { type: ['string', 'null'] },
            dryRun: { type: 'boolean', default: false },
          },
        },
        outputSchema: { $ref: '#/models/PluginConfigureDeployResult' },
      },
      'bump-version': {
        required: false,
        feature: 'bump-version',
        summary: 'Bump plugin version consistently across all manifests, site configs, and lockfiles.',
        errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          required: ['repoRoot', 'version'],
          properties: {
            repoRoot: { type: 'string' },
            version: { type: 'string' },
            dryRun: { type: 'boolean', default: false },
          },
        },
        outputSchema: { $ref: '#/models/PluginBumpVersionResult' },
      },
      vendor: {
        required: false,
        feature: 'vendor',
        summary: 'Sync or verify vendored shared scripts and assets declared in vendor.json.',
        errors: ['INVALID_PARAMS', 'UNSUPPORTED_OP', 'UNAVAILABLE'],
        inputSchema: {
          type: 'object',
          required: ['repoRoot'],
          properties: {
            repoRoot: { type: 'string' },
            checkOnly: { type: 'boolean', default: false },
          },
        },
        outputSchema: { $ref: '#/models/PluginVendorResult' },
      },
    },
    stateProjection: {
      description: 'Plugin lifecycle operations mutate or inspect repository files via live exec providers.',
      fields: {},
      operations: {},
    },
    events: [
      {
        type: 'plugin.audited',
        summary: 'A plugin repository audit completed.',
        payload: {
          type: 'object',
          required: ['ok', 'findingCount'],
          properties: {
            plugin: { type: ['string', 'null'] },
            ok: { type: 'boolean' },
            findingCount: { type: 'integer' },
          },
        },
      },
      {
        type: 'plugin.version_bumped',
        summary: 'A plugin version bump was applied.',
        payload: {
          type: 'object',
          required: ['oldVersion', 'newVersion'],
          properties: {
            plugin: { type: ['string', 'null'] },
            oldVersion: { type: 'string' },
            newVersion: { type: 'string' },
          },
        },
      },
    ],
    referenceImplementations: {
      providers: ['ryanhelms/plugin-forge'],
      consumers: ['ryanhelms/helms-ctl-plugin'],
    },
    related: ['rulebook-engine@0.1', 'secret-provider@0.1'],
    aiHints: {
      constructorRecipe:
        'Consume plugin-lifecycle@0.1 instead of hardcoding sibling ../plugin-forge or ../marketplace scripts.',
      invariants: [
        'Never reach into sibling repository node_modules or relative script paths; invoke plugin-lifecycle@0.1.',
      ],
    },
  },
];
