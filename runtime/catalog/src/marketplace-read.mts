import type { ContractJsonSchema, ContractSpecification, TckSuite } from '../../lib/types.mts';

const identifier = { type: 'string', minLength: 1, maxLength: 512 } as const;
const revision = { type: 'string', pattern: '^git:(sha1:[a-f0-9]{40}|sha256:[a-f0-9]{64})$' } as const;
const sha256 = { type: 'string', pattern: '^[a-f0-9]{64}$' } as const;
const size = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const maxBytes = { type: 'integer', minimum: 0, maximum: 67_108_864 } as const;
const maxFileBytes = { ...maxBytes, maximum: 1_048_576 } as const;
const contents = { type: 'string', description: 'RFC 4648 standard padded base64 without line breaks.' } as const;

function object<const T extends Record<string, ContractJsonSchema>>(
  properties: T,
  required: readonly (keyof T & string)[],
): ContractJsonSchema {
  return { type: 'object', additionalProperties: false, properties, required };
}

const errors = [
  { code: 'INVALID_PARAMS', summary: 'The request is malformed, its identity is unavailable (detail.reason NOT_FOUND), or the byte ceiling is exceeded (detail.reason TOO_LARGE).', retryable: false },
  { code: 'PERMISSION_DENIED', summary: 'Provider policy or upstream permissions denied access.', retryable: false },
  { code: 'SCHEMA_MISMATCH', summary: 'The retrieved bytes differ from their expected identity, size, or digest.', retryable: false },
  { code: 'UNSUPPORTED_OP', summary: 'The requested operation is unavailable on this contract.', retryable: false },
  { code: 'UNAVAILABLE', summary: 'The provider or upstream is temporarily unavailable.', retryable: true },
] as const;

const base = {
  version: '0.1.0', spiVersion: '0.2', status: 'experimental', cardinality: 'singleton',
  failMode: 'fail-closed', allowWorkspaceStatic: false,
  supportedTransports: ['injected', 'exec', 'ipc'], errors,
  stateProjection: { fields: {}, operations: {} },
} as const;

const fileResult = object({ contentBase64: contents, size, sha256 }, ['contentBase64', 'size', 'sha256']);
const resolveInput = object({
  repository: identifier, kind: { type: 'string', enum: ['branch', 'tag'] }, ref: identifier,
}, ['repository', 'kind', 'ref']);
const readFileInput = object({
  repository: identifier, revision, path: identifier, maxBytes: maxFileBytes,
}, ['repository', 'revision', 'path', 'maxBytes']);

export const marketplaceRepository = {
  ...base, id: 'marketplace-repository@0.1', name: 'Marketplace Repository Access',
  summary: 'Resolve an authorized Git repository ref and read regular files from an exact commit.',
  tags: ['marketplace', 'repository', 'git'],
  features: { required: ['resolve-ref', 'read-file'], optional: [] },
  models: { MarketplaceFile: { kind: 'struct', ...fileResult } },
  operations: {
    'resolve-ref': {
      required: true, summary: 'Resolve an exact branch or tag to a commit, peeling annotated tags.',
      inputSchema: resolveInput, outputSchema: object({ revision }, ['revision']),
    },
    'read-file': {
      required: true, summary: 'Read a regular file from the requested commit with an enforced byte ceiling.',
      inputSchema: readFileInput, outputSchema: fileResult,
    },
  },
  aiHints: { invariants: [
    'Repository identifiers are preconfigured by the host. Credentials are provider configuration.',
    'A ref is mutable. A revision must identify the exact Git commit and its hash algorithm.',
    'Read only repository-relative regular files. Reject traversal, symlinks, and submodules.',
    'Never fall back to HEAD or dereference a mutable ref when reading a revision.',
  ] },
} as const satisfies ContractSpecification;

const asset = object({
  id: identifier, name: identifier, size, sha256,
  downloadUrl: { type: 'string', pattern: '^https://' },
}, ['id', 'name', 'size']);
const findInput = object({ source: identifier, version: identifier }, ['source', 'version']);
const releaseResult = object({
  id: identifier, version: identifier, draft: { type: 'boolean' }, prerelease: { type: 'boolean' },
  body: { type: ['string', 'null'] }, assets: { type: 'array', items: asset },
}, ['id', 'version', 'draft', 'prerelease', 'body', 'assets']);
const readAssetInput = object({
  source: identifier, version: identifier, releaseId: identifier, assetId: identifier, maxBytes, expectedSha256: sha256,
}, ['source', 'version', 'releaseId', 'assetId', 'maxBytes']);

export const marketplaceRelease = {
  ...base, id: 'marketplace-release@0.1', name: 'Marketplace Release Discovery',
  summary: 'Discover an exact release and read a bounded asset independently of source repository access.',
  tags: ['marketplace', 'release', 'artifact'],
  features: { required: ['find-release', 'read-asset'], optional: [] },
  models: { DiscoveredRelease: { kind: 'struct', ...releaseResult }, ReleaseAssetContents: { kind: 'struct', ...fileResult } },
  operations: {
    'find-release': {
      required: true, summary: 'Discover the exact release version and its asset identities.',
      inputSchema: findInput, outputSchema: releaseResult,
    },
    'read-asset': {
      required: true, summary: 'Read the asset from the identified release and validate size and available digests.',
      inputSchema: readAssetInput, outputSchema: fileResult,
    },
  },
  aiHints: { invariants: [
    'A source is configured independently of any Git repository. The version is an exact opaque label.',
    'Verifying bytes against a trusted digest is a caller policy. Metadata may lack a digest on legacy releases.',
    'The provider must validate declared size, any advertised digest, and any caller-supplied expected digest.',
    'Release and asset identifiers are scoped to their source and version. Reject replacement identities.',
    'Reads have no publication side effects. Retry transient failures against the same identities and digest.',
    'Supplied download URLs are optional HTTPS links for consumers and must never embed credentials.',
  ] },
} as const satisfies ContractSpecification;

const digest = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
const blob = { contentBase64: 'aGVsbG8=', size: 5, sha256: digest };
const ref = { repository: 'fixture', kind: 'tag', ref: 'v1.0.0' };
const file = { repository: 'fixture', revision: 'git:sha1:9a0b6481c6de895c9902be05fb7379aabbb4077e', path: 'hello.txt', maxBytes: 5 };
const find = { source: 'fixture', version: 'v1.0.0' };
const read = { ...find, releaseId: 'release-1', assetId: 'asset-1', maxBytes: 5, expectedSha256: digest };
const unknownOperation = {
  id: 'unknown-op', title: 'Reject an unknown operation', op: '__tck_nonexistent_op__',
  params: {}, expectOk: false, expectErrorCode: 'UNSUPPORTED_OP',
} as const;
const release = {
  id: 'release-1', version: find.version, draft: false, prerelease: false, body: null,
  assets: [{ id: 'asset-1', name: 'hello.txt', size: 5, sha256: digest }],
};

export const marketplaceRepositorySuite: TckSuite = {
  contract: marketplaceRepository.id, version: marketplaceRepository.version, spiVersion: '0.2',
  summary: 'Use the fixture Git repository and verify exact revision and byte identity.',
  requiredFeatures: marketplaceRepository.features.required, validateOutputSchema: true,
  fixtures: [
    { id: 'resolve-fixture', op: 'resolve-ref', params: ref, result: { revision: file.revision } },
    { id: 'file-fixture', op: 'read-file', params: file, result: blob },
  ],
  checks: [
    unknownOperation,
    { id: 'resolve-tag', title: 'Resolve an exact tag to the fixture commit', op: 'resolve-ref', params: ref,
      expectOk: true, assertions: [{ path: 'revision', equals: file.revision }] },
    { id: 'read-file', title: 'Read exact commit bytes', op: 'read-file', params: file,
      expectOk: true, assertions: [{ path: 'sha256', equals: digest }, { path: 'contentBase64', equals: blob.contentBase64 }] },
  ],
  negative: [
    { id: 'traversal', title: 'Reject repository traversal', op: 'read-file', params: { ...file, path: '../hello.txt' }, expectErrorCode: 'INVALID_PARAMS' },
    { id: 'file-ceiling', title: 'Enforce file byte ceiling', op: 'read-file', params: { ...file, maxBytes: 4 }, expectErrorCode: 'INVALID_PARAMS' },
  ],
};

export const marketplaceReleaseSuite: TckSuite = {
  contract: marketplaceRelease.id, version: marketplaceRelease.version, spiVersion: '0.2',
  summary: 'Discover the fixture release and read its verified bytes without a Git provider.',
  requiredFeatures: marketplaceRelease.features.required, validateOutputSchema: true,
  fixtures: [
    { id: 'release-fixture', op: 'find-release', params: find, result: release },
    { id: 'asset-fixture', op: 'read-asset', params: read, result: blob },
  ],
  checks: [
    unknownOperation,
    { id: 'exact-release', title: 'Discover the exact fixture release', op: 'find-release', params: find,
      expectOk: true, assertions: [{ path: 'id', equals: release.id }, { path: 'version', equals: find.version }] },
    { id: 'read-retry', title: 'Read the same verified asset on retry', op: 'read-asset', params: read, repeat: 2,
      expectOk: true, assertions: [{ path: 'sha256', equals: digest }, { path: 'contentBase64', equals: blob.contentBase64 }] },
  ],
  negative: [
    { id: 'unknown-version', title: 'Reject an absent version', op: 'find-release', params: { ...find, version: 'absent' }, expectErrorCode: 'INVALID_PARAMS' },
    { id: 'wrong-release', title: 'Reject a replaced release identity', op: 'read-asset', params: { ...read, releaseId: 'other' }, expectErrorCode: 'INVALID_PARAMS' },
    { id: 'asset-ceiling', title: 'Enforce asset byte ceiling', op: 'read-asset', params: { ...read, maxBytes: 4 }, expectErrorCode: 'INVALID_PARAMS' },
    { id: 'wrong-digest', title: 'Reject mismatched bytes', op: 'read-asset', params: { ...read, expectedSha256: '0'.repeat(64) }, expectErrorCode: 'SCHEMA_MISMATCH' },
  ],
};
