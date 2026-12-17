import type { ContractSpecification, TckSuite } from '../../lib/types.mts';

const text = { type: 'string', pattern: '\\S' } as const;
const digest = { type: 'string', pattern: '^[a-f0-9]{64}$', minLength: 64, maxLength: 64 } as const;
const paths = { type: 'array', items: text } as const;
const closed = { type: 'object', additionalProperties: false } as const;
const repo = { ...closed, required: ['repoRoot'], properties: { repoRoot: text } } as const;
const intents = ['adopt', 'upgrade', 'repair', 'prepare-release'] as const;
const intent = { type: 'string', enum: intents } as const;
const planning = {
  ...closed, required: ['repoRoot', 'intent'],
  properties: { repoRoot: text, intent, version: text, findingCodes: paths },
} as const;
const finding = {
  ...closed, required: ['code', 'severity', 'message'],
  properties: { code: text, severity: { type: 'string', enum: ['info', 'warn', 'error'] }, message: text, file: text, remediation: text },
} as const;
const findings = { type: 'array', items: finding } as const;
const plan = {
  ...closed, required: ['intent', 'planDigest', 'changes', 'conflicts', 'findings'],
  properties: {
    intent, planDigest: digest, conflicts: paths, findings,
    changes: { type: 'array', items: {
      ...closed, required: ['path', 'action', 'description'],
      properties: { path: text, action: { type: 'string', enum: ['create', 'update', 'delete'] }, description: text },
    } },
  },
} as const;
const required = ['inspect', 'diff', 'plan'] as const;
const optional = ['adopt', 'repair', 'prepare-release', 'apply', 'verify-release'] as const;
const release = { ...closed, required: ['repoRoot', 'version'], properties: { repoRoot: text, version: text } } as const;
const target = {
  ...closed, required: ['target', 'status', 'evidence'],
  properties: { target: text, status: { type: 'string', enum: ['verified', 'failed', 'pending', 'unknown'] }, evidence: text },
} as const;

export const lifecycle = {
  id: 'plugin-lifecycle@0.2', name: 'Plugin Lifecycle', version: '0.2.0', spiVersion: '0.2',
  status: 'experimental', cardinality: 'singleton', failMode: 'fail-closed', allowWorkspaceStatic: false,
  summary: 'Inspect repositories, preview changes, apply a reviewed plan and verify release evidence.',
  tags: ['plugin', 'lifecycle'], supportedTransports: ['exec', 'ipc', 'hybrid', 'injected'],
  features: { required, optional }, related: ['plugin-lifecycle@0.1'],
  models: {
    LifecycleFinding: { kind: 'struct', ...finding },
    LifecyclePlan: { kind: 'struct', ...plan },
    ReleaseTarget: { kind: 'struct', ...target },
  },
  errors: [
    { code: 'INVALID_PARAMS', summary: 'Malformed input or missing approval.', retryable: false },
    { code: 'UNSUPPORTED_OP', summary: 'Operation unavailable.', retryable: false },
    { code: 'STALE_PLAN', summary: 'Reviewed digest differs from recomputed plan.', retryable: false },
    { code: 'CONFLICT', summary: 'Ownership or content conflict prevents apply.', retryable: false },
  ],
  operations: {
    inspect: {
      required: true, summary: 'Read repository identity, adoption state and supported operations.',
      inputSchema: repo, outputSchema: {
        ...closed, required: ['name', 'version', 'adopted', 'operations'],
        properties: { name: text, version: text, adopted: { type: 'boolean' },
          operations: { type: 'array', items: { type: 'string', enum: [...required, ...optional] } } },
      },
    },
    diff: {
      required: true, summary: 'Compare local files to their baseline. Report unknown when no baseline exists.',
      inputSchema: repo, outputSchema: {
        ...closed, required: ['state', 'findings'],
        properties: { state: { type: 'string', enum: ['clean', 'drifted', 'unknown'] }, findings },
      },
    },
    plan: {
      required: true, summary: 'Preview deterministic changes without writing. Release preparation requires version. Only repair accepts findingCodes.',
      inputSchema: planning, outputSchema: plan,
    },
    adopt: {
      required: false, feature: 'adopt', summary: 'Preview baseline capture while preserving authored files.',
      inputSchema: repo, outputSchema: plan,
    },
    repair: {
      required: false, feature: 'repair', summary: 'Preview repairs for selected findings or all supported findings when omitted.',
      inputSchema: { ...repo, properties: { repoRoot: text, findingCodes: paths } }, outputSchema: plan,
    },
    'prepare-release': {
      required: false, feature: 'prepare-release', summary: 'Preview local version changes without publishing.',
      inputSchema: release, outputSchema: plan,
    },
    apply: {
      required: false, feature: 'apply', summary: 'Recompute the approved plan before writing. Reject stale digests and conflicts.',
      inputSchema: {
        ...planning, required: [...planning.required, 'planDigest', 'approval'],
        properties: { ...planning.properties, planDigest: digest, approval: { type: 'string', enum: ['apply'] } },
      },
      outputSchema: {
        ...closed, required: ['planDigest', 'changedFiles', 'findings'],
        properties: { planDigest: digest, changedFiles: paths, findings },
      },
    },
    'verify-release': {
      required: false, feature: 'verify-release', summary: 'Read independent evidence for each requested publication target at the expected version and source revision.',
      inputSchema: { ...release, required: [...release.required, 'revision', 'targets'],
        properties: { ...release.properties, revision: text, targets: paths } },
      outputSchema: { ...closed, required: ['version', 'revision', 'results'],
        properties: { version: text, revision: text, results: { type: 'array', items: target } } },
    },
  },
  events: [{
    type: 'plugin.plan_applied', summary: 'Local changes completed for a reviewed plan.',
    payload: { ...closed, required: ['planDigest', 'changedFiles'], properties: { planDigest: digest, changedFiles: paths } },
  }],
  stateProjection: { fields: {}, operations: {} },
  aiHints: { invariants: [
    'Only apply may write. Bind SHA-256 to repository, normalized inputs, relevant file contents, policy, conflicts and ordered edits.',
    'Never infer vendoring or publication from validation, packaging, preparation or dispatch.',
    'Require matching evidence for every requested target. Empty, missing or duplicate results cannot establish completion.',
  ] },
} as const satisfies ContractSpecification;

const root = { repoRoot: '.' };
const preview = { ...root, intent: 'upgrade' };
const planDigest = '0'.repeat(64);
const empty = { planDigest, changes: [], conflicts: [], findings: [] };
const version = '1.0.0';
const revision = 'a'.repeat(40);
const verification = { ...root, version, revision, targets: ['marketplace'] };
export const lifecycleSuite: TckSuite = {
  spiVersion: '0.2', contract: lifecycle.id, version: lifecycle.version,
  summary: 'Run in a disposable plugin checkout. Test previews and refusal of unapproved or stale writes.',
  requiredFeatures: [...required], validateOutputSchema: true,
  fixtures: [
    { id: 'inspect', op: 'inspect', params: root, expectOk: true,
      result: { name: 'sample', version, adopted: true, operations: [...required, ...optional] } },
    { id: 'diff', op: 'diff', params: root, expectOk: true, result: { state: 'clean', findings: [] } },
    { id: 'plan', op: 'plan', params: preview, expectOk: true, result: { ...empty, intent: 'upgrade' } },
    { id: 'adopt', op: 'adopt', params: root, expectOk: true, result: { ...empty, intent: 'adopt' } },
    { id: 'repair', op: 'repair', params: root, expectOk: true, result: { ...empty, intent: 'repair' } },
    { id: 'prepare-release', op: 'prepare-release', params: { ...root, version }, expectOk: true,
      result: { ...empty, intent: 'prepare-release' } },
    { id: 'apply', op: 'apply', params: { ...preview, planDigest, approval: 'apply' }, expectOk: true,
      result: { planDigest, changedFiles: [], findings: [] } },
    { id: 'verify-release', op: 'verify-release', params: verification, expectOk: true,
      result: { version, revision, results: [{ target: 'marketplace', status: 'unknown', evidence: 'No matching receipt' }] } },
  ],
  checks: [
    { id: 'unknown-op', title: 'Reject unknown operations', op: '__tck_nonexistent_op__', params: {}, expectOk: false, expectErrorCode: 'UNSUPPORTED_OP' },
    { id: 'inspect', title: 'Discover supported operations', op: 'inspect', params: root, expectOk: true,
      assertions: [{ path: 'operations', type: 'array', minItems: required.length }] },
    { id: 'diff', title: 'Read drift', op: 'diff', params: root, expectOk: true },
    { id: 'plan', title: 'Preview upgrades', op: 'plan', params: preview, expectOk: true,
      assertions: [{ path: 'intent', enum: ['upgrade'] }, { path: 'planDigest', pattern: digest.pattern }] },
    ...(['adopt', 'repair', 'prepare-release'] as const).map(op => ({
      id: op, title: 'Preview ' + op, op, whenFeature: op, params: op === 'prepare-release' ? { ...root, version } : root,
      expectOk: true, assertions: [{ path: 'intent', enum: [op] }],
    })),
    { id: 'verify-release', title: 'Correlate release evidence', op: 'verify-release', whenFeature: 'verify-release',
      params: verification, expectOk: true, assertions: [
        { path: 'version', enum: [version] }, { path: 'revision', enum: [revision] }, { path: 'results', minItems: 1 },
        { path: 'results.0.target', enum: ['marketplace'] },
      ] },
  ],
  negative: [
    { id: 'missing-root', title: 'Require a repository', op: 'inspect', params: {}, expectErrorCode: 'INVALID_PARAMS' },
    { id: 'missing-version', title: 'Require a release version', op: 'plan',
      params: { ...root, intent: 'prepare-release' }, expectErrorCode: 'INVALID_PARAMS' },
    { id: 'empty-targets', title: 'Require publication targets', op: 'verify-release', whenFeature: 'verify-release',
      params: { ...verification, targets: [] }, expectErrorCode: 'INVALID_PARAMS' },
    { id: 'unapproved', title: 'Require approval', op: 'apply', whenFeature: 'apply',
      params: { ...preview, planDigest }, expectErrorCode: 'INVALID_PARAMS' },
    { id: 'stale', title: 'Reject stale plans', op: 'apply', whenFeature: 'apply',
      params: { ...preview, planDigest: 'f'.repeat(64), approval: 'apply' }, expectErrorCode: 'STALE_PLAN' },
  ],
};
