// Portable Smithy-style Golden TCK Fixtures for Harness SPI Runtime Kernels (TypeScript, Python, Go, and bootstrapped targets).
// Built into dist/catalog/v0.1/tck/kernel-tck.json and served via HTTP /v0.1/tck/kernel-tck.json.

export interface KernelSemverCompareCase {
  readonly id: string;
  readonly a: string;
  readonly b: string;
  readonly expected: -1 | 0 | 1;
}

export interface KernelSemverChannelCase {
  readonly id: string;
  readonly contractId: string;
  readonly version: string;
  readonly expectedEpoch: string | null;
  readonly expectedMatch: boolean;
}

export interface KernelSemverRangeCase {
  readonly id: string;
  readonly version: string;
  readonly range: string;
  readonly includePrerelease: boolean;
  readonly expected: boolean;
}

export interface KernelBindingCandidate {
  readonly id: string;
  readonly contractVersion: string;
  readonly enabled: boolean;
  readonly priority: number;
  readonly features: readonly string[];
  readonly permissionsOk: boolean;
  readonly healthOk: boolean;
}

export interface KernelBindingResolutionCase {
  readonly id: string;
  readonly contract: string;
  readonly cardinality: 'singleton' | 'collection' | 'pipeline';
  readonly envValue: string | null;
  readonly workspaceBinding: {
    readonly preferred?: readonly string[];
    readonly provider?: string;
    readonly contractRange?: string;
    readonly order?: readonly string[];
    readonly disabled?: readonly string[];
  } | null;
  readonly userBinding: {
    readonly provider?: string;
    readonly contractRange?: string;
    readonly order?: readonly string[];
    readonly disabled?: readonly string[];
  } | null;
  readonly contractRange: string | null;
  readonly requiredFeatures: readonly string[];
  readonly candidates: readonly KernelBindingCandidate[];
  readonly expectedTier: 'env' | 'workspace' | 'user-binding' | 'auto-priority' | 'fallback';
  readonly expectedDirective: string;
  readonly expectedSelectedIds: readonly string[];
}

export interface KernelNdjsonStreamCase {
  readonly id: string;
  readonly rawChunk: string;
  readonly expectedCount: number;
  readonly expectedIds: readonly string[];
  readonly expectedOkFlags: readonly boolean[];
}

export interface KernelPipelineStageMock {
  readonly id: string;
  readonly ok: boolean;
  readonly decision?: 'allow' | 'ask' | 'deny';
  readonly reason?: string;
  readonly ruleId?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface KernelPipelineCase {
  readonly id: string;
  readonly policy: 'fail-fast-deny';
  readonly failMode: 'fail-closed' | 'fail-open';
  readonly stages: readonly KernelPipelineStageMock[];
  readonly expectedShortCircuited: boolean;
  readonly expectedDecision: 'allow' | 'ask' | 'deny';
  readonly expectedExecutedCount: number;
  readonly expectedFailClosed?: boolean;
}

export interface KernelCollectionContributorMock {
  readonly id: string;
  readonly ok: boolean;
  readonly items?: readonly string[];
  readonly errorCode?: string;
}

export interface KernelCollectionCase {
  readonly id: string;
  readonly contributors: readonly KernelCollectionContributorMock[];
  readonly expectedOk: boolean;
  readonly expectedSuccessIds: readonly string[];
  readonly expectedErrorIds: readonly string[];
}

export interface KernelTckDocument {
  readonly spiVersion: '0.2';
  readonly kernelTckVersion: '1.0.0';
  readonly summary: string;
  readonly semver: {
    readonly compare: readonly KernelSemverCompareCase[];
    readonly channelMatch: readonly KernelSemverChannelCase[];
    readonly satisfies: readonly KernelSemverRangeCase[];
  };
  readonly bindingResolution: readonly KernelBindingResolutionCase[];
  readonly ndjsonFraming: {
    readonly streams: readonly KernelNdjsonStreamCase[];
  };
  readonly pipeline: readonly KernelPipelineCase[];
  readonly collection: readonly KernelCollectionCase[];
}

export const KERNEL_TCK: KernelTckDocument = {
  spiVersion: '0.2',
  kernelTckVersion: '1.0.0',
  summary:
    'Portable Smithy-style golden conformance fixtures proving 100% parity across TypeScript, Python, Go, and bootstrapped SPI runtime kernels.',
  semver: {
    compare: [
      { id: 'cmp-major', a: '1.0.0', b: '2.0.0', expected: -1 },
      { id: 'cmp-minor', a: '1.2.0', b: '1.10.0', expected: -1 },
      { id: 'cmp-patch-eq', a: '1.2.3', b: '1.2.3', expected: 0 },
      { id: 'cmp-pre-lt-release', a: '1.0.0-alpha.1', b: '1.0.0', expected: -1 },
      { id: 'cmp-pre-numeric', a: '1.0.0-alpha.2', b: '1.0.0-alpha.10', expected: -1 },
      { id: 'cmp-pre-num-lt-alpha', a: '1.0.0-alpha.9', b: '1.0.0-alpha.beta', expected: -1 },
    ],
    channelMatch: [
      { id: 'chan-v1-match', contractId: 'policy-guard@1', version: '1.4.2', expectedEpoch: '1', expectedMatch: true },
      { id: 'chan-v1-mismatch-v2', contractId: 'policy-guard@1', version: '2.0.0', expectedEpoch: '2', expectedMatch: false },
      { id: 'chan-v1-mismatch-v0', contractId: 'policy-guard@1', version: '0.9.0', expectedEpoch: '0.9', expectedMatch: false },
      { id: 'chan-0x-match', contractId: 'voice-profile@0.1', version: '0.1.7', expectedEpoch: '0.1', expectedMatch: true },
      { id: 'chan-0x-mismatch-0.2', contractId: 'voice-profile@0.1', version: '0.2.0', expectedEpoch: '0.2', expectedMatch: false },
      { id: 'chan-scoped-0x', contractId: '@acme/audit@0.3', version: '0.3.1', expectedEpoch: '0.3', expectedMatch: true },
    ],
    satisfies: [
      { id: 'caret-v1-ok', version: '1.5.0', range: '^1.2.0', includePrerelease: false, expected: true },
      { id: 'caret-v1-low', version: '1.1.9', range: '^1.2.0', includePrerelease: false, expected: false },
      { id: 'caret-v1-next-major', version: '2.0.0', range: '^1.2.0', includePrerelease: false, expected: false },
      { id: 'caret-0x-same-minor', version: '0.1.9', range: '^0.1.2', includePrerelease: false, expected: true },
      { id: 'caret-0x-next-minor', version: '0.2.0', range: '^0.1.2', includePrerelease: false, expected: false },
      { id: 'caret-00x-exact', version: '0.0.3', range: '^0.0.3', includePrerelease: false, expected: true },
      { id: 'caret-00x-next-patch', version: '0.0.4', range: '^0.0.3', includePrerelease: false, expected: false },
      { id: 'tilde-ok', version: '1.2.9', range: '~1.2.3', includePrerelease: false, expected: true },
      { id: 'tilde-next-minor', version: '1.3.0', range: '~1.2.3', includePrerelease: false, expected: false },
      { id: 'or-union-ok', version: '2.1.0', range: '^1.0.0 || ^2.0.0', includePrerelease: false, expected: true },
      { id: 'pre-excluded', version: '1.3.0-beta.1', range: '^1.2.0', includePrerelease: false, expected: false },
      { id: 'pre-included', version: '1.3.0-beta.1', range: '^1.2.0', includePrerelease: true, expected: true },
      { id: 'pre-same-tuple-ok', version: '1.2.0-beta.2', range: '^1.2.0-beta.1', includePrerelease: false, expected: true },
    ],
  },
  bindingResolution: [
    {
      id: 'tier-env-override',
      contract: 'harness-discovery@1',
      cardinality: 'singleton',
      envValue: 'prov-a',
      workspaceBinding: { preferred: ['prov-b'] },
      userBinding: { provider: 'prov-b' },
      contractRange: null,
      requiredFeatures: ['detect'],
      candidates: [
        { id: 'prov-a', contractVersion: '1.0.0', enabled: true, priority: 50, features: ['detect'], permissionsOk: true, healthOk: true },
        { id: 'prov-b', contractVersion: '1.1.0', enabled: true, priority: 200, features: ['detect'], permissionsOk: true, healthOk: true },
      ],
      expectedTier: 'env',
      expectedDirective: 'prov-a',
      expectedSelectedIds: ['prov-a'],
    },
    {
      id: 'tier-env-builtin',
      contract: 'harness-discovery@1',
      cardinality: 'singleton',
      envValue: 'builtin',
      workspaceBinding: { preferred: ['prov-b'] },
      userBinding: null,
      contractRange: null,
      requiredFeatures: [],
      candidates: [
        { id: 'prov-b', contractVersion: '1.0.0', enabled: true, priority: 200, features: ['detect'], permissionsOk: true, healthOk: true },
      ],
      expectedTier: 'env',
      expectedDirective: 'builtin',
      expectedSelectedIds: [],
    },
    {
      id: 'tier-workspace-over-user',
      contract: 'voice-profile@0.1',
      cardinality: 'singleton',
      envValue: null,
      workspaceBinding: { preferred: ['bluf'] },
      userBinding: { provider: 'iso' },
      contractRange: null,
      requiredFeatures: ['get-profile'],
      candidates: [
        { id: 'iso', contractVersion: '0.1.0', enabled: true, priority: 300, features: ['get-profile'], permissionsOk: true, healthOk: true },
        { id: 'bluf', contractVersion: '0.1.0', enabled: true, priority: 100, features: ['get-profile'], permissionsOk: true, healthOk: true },
      ],
      expectedTier: 'workspace',
      expectedDirective: 'bluf',
      expectedSelectedIds: ['bluf'],
    },
    {
      id: 'tier-user-over-auto',
      contract: 'voice-profile@0.1',
      cardinality: 'singleton',
      envValue: null,
      workspaceBinding: null,
      userBinding: { provider: 'coga' },
      contractRange: null,
      requiredFeatures: ['get-profile'],
      candidates: [
        { id: 'iso', contractVersion: '0.1.0', enabled: true, priority: 300, features: ['get-profile'], permissionsOk: true, healthOk: true },
        { id: 'coga', contractVersion: '0.1.0', enabled: true, priority: 100, features: ['get-profile'], permissionsOk: true, healthOk: true },
      ],
      expectedTier: 'user-binding',
      expectedDirective: 'coga',
      expectedSelectedIds: ['coga'],
    },
    {
      id: 'tier-auto-priority-and-semver-tiebreak',
      contract: 'agent-messaging@1',
      cardinality: 'singleton',
      envValue: null,
      workspaceBinding: null,
      userBinding: null,
      contractRange: '^1.1.0',
      requiredFeatures: ['status', 'rooms'],
      candidates: [
        { id: 'legacy', contractVersion: '1.0.0', enabled: true, priority: 500, features: ['status', 'rooms'], permissionsOk: true, healthOk: true },
        { id: 'bad-perm', contractVersion: '1.1.0', enabled: true, priority: 500, features: ['status', 'rooms'], permissionsOk: false, healthOk: true },
        { id: 'v110', contractVersion: '1.1.0', enabled: true, priority: 200, features: ['status', 'rooms'], permissionsOk: true, healthOk: true },
        { id: 'v120', contractVersion: '1.2.0', enabled: true, priority: 200, features: ['status', 'rooms'], permissionsOk: true, healthOk: true },
      ],
      expectedTier: 'auto-priority',
      expectedDirective: 'v120',
      expectedSelectedIds: ['v120'],
    },
    {
      id: 'tier-disabled-fallback',
      contract: 'harness-discovery@1',
      cardinality: 'singleton',
      envValue: null,
      workspaceBinding: null,
      userBinding: { disabled: ['prov-a'] },
      contractRange: null,
      requiredFeatures: ['detect'],
      candidates: [
        { id: 'prov-a', contractVersion: '1.0.0', enabled: true, priority: 100, features: ['detect'], permissionsOk: true, healthOk: true },
      ],
      expectedTier: 'fallback',
      expectedDirective: 'builtin',
      expectedSelectedIds: [],
    },
    {
      id: 'pipeline-explicit-order-plus-rest',
      contract: 'policy-guard@1',
      cardinality: 'pipeline',
      envValue: null,
      workspaceBinding: { order: ['guard-b'] },
      userBinding: null,
      contractRange: null,
      requiredFeatures: ['evaluate-command'],
      candidates: [
        { id: 'guard-a', contractVersion: '1.0.0', enabled: true, priority: 300, features: ['evaluate-command'], permissionsOk: true, healthOk: true },
        { id: 'guard-b', contractVersion: '1.0.0', enabled: true, priority: 100, features: ['evaluate-command'], permissionsOk: true, healthOk: true },
      ],
      expectedTier: 'workspace',
      expectedDirective: 'guard-b,guard-a',
      expectedSelectedIds: ['guard-b', 'guard-a'],
    },
  ],
  ndjsonFraming: {
    streams: [
      {
        id: 'ndjson-multiline-with-blanks',
        rawChunk:
          '\n  {"spi":"0.2","id":"req-1","ok":true,"provider":"p1","result":{"ok":true}}  \n\n{"spi":"0.2","id":"req-2","ok":false,"provider":"p1","error":{"code":"UNSUPPORTED_OP","message":"no"}}\n',
        expectedCount: 2,
        expectedIds: ['req-1', 'req-2'],
        expectedOkFlags: [true, false],
      },
    ],
  },
  pipeline: [
    {
      id: 'pipeline-short-circuit-deny',
      policy: 'fail-fast-deny',
      failMode: 'fail-closed',
      stages: [
        { id: 'stage-1', ok: true, decision: 'allow' },
        { id: 'stage-2', ok: true, decision: 'deny', reason: 'Blocked rm -rf', ruleId: 'deny-rm' },
        { id: 'stage-3', ok: true, decision: 'allow' },
      ],
      expectedShortCircuited: true,
      expectedDecision: 'deny',
      expectedExecutedCount: 2,
    },
    {
      id: 'pipeline-ask-escalates-over-allow',
      policy: 'fail-fast-deny',
      failMode: 'fail-closed',
      stages: [
        { id: 'stage-1', ok: true, decision: 'allow' },
        { id: 'stage-2', ok: true, decision: 'ask', reason: 'Confirm push', ruleId: 'ask-push' },
        { id: 'stage-3', ok: true, decision: 'allow' },
      ],
      expectedShortCircuited: false,
      expectedDecision: 'ask',
      expectedExecutedCount: 3,
    },
    {
      id: 'pipeline-fail-closed-on-error',
      policy: 'fail-fast-deny',
      failMode: 'fail-closed',
      stages: [
        { id: 'stage-1', ok: true, decision: 'allow' },
        { id: 'stage-2', ok: false, errorCode: 'TIMEOUT', errorMessage: 'Timed out' },
        { id: 'stage-3', ok: true, decision: 'allow' },
      ],
      expectedShortCircuited: true,
      expectedDecision: 'deny',
      expectedExecutedCount: 2,
      expectedFailClosed: true,
    },
    {
      id: 'pipeline-fail-open-on-error',
      policy: 'fail-fast-deny',
      failMode: 'fail-open',
      stages: [
        { id: 'stage-1', ok: true, decision: 'allow' },
        { id: 'stage-2', ok: false, errorCode: 'UNAVAILABLE', errorMessage: 'Down' },
        { id: 'stage-3', ok: true, decision: 'allow' },
      ],
      expectedShortCircuited: false,
      expectedDecision: 'allow',
      expectedExecutedCount: 3,
    },
  ],
  collection: [
    {
      id: 'collection-isolates-faulty-contributor',
      contributors: [
        { id: 'contrib-a', ok: true, items: ['item-1'] },
        { id: 'contrib-bad', ok: false, errorCode: 'INTERNAL' },
        { id: 'contrib-c', ok: true, items: ['item-2'] },
      ],
      expectedOk: true,
      expectedSuccessIds: ['contrib-a', 'contrib-c'],
      expectedErrorIds: ['contrib-bad'],
    },
  ],
};
