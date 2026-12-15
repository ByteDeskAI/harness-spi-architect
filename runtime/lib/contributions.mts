/** Public discovery metadata. No method grants permission to read or write a repository. */
export interface GitProposal {
  readonly type: 'git-pull-request';
  readonly repository: string;
  readonly branch: string;
}
export interface ContributionPolicy {
  readonly protocolVersion: '1.0';
  readonly namespace: string;
  readonly methods: readonly [GitProposal];
  readonly acceptedArtifacts: readonly ['contract', 'tck'];
}

export function contributionPolicy(value: unknown): ContributionPolicy {
  if (typeof value !== 'object' || !value ||
      !('protocolVersion' in value) || value.protocolVersion !== '1.0' ||
      !('namespace' in value) || typeof value.namespace !== 'string' ||
      !/^@[a-z0-9][a-z0-9-]{0,38}\/(?:[a-z][a-z0-9-]*-)?$/.test(value.namespace) ||
      !('acceptedArtifacts' in value) || !Array.isArray(value.acceptedArtifacts) ||
      value.acceptedArtifacts.length !== 2 || !value.acceptedArtifacts.includes('contract') ||
      !value.acceptedArtifacts.includes('tck') ||
      !('methods' in value) || !Array.isArray(value.methods) || value.methods.length !== 1)
    throw new Error('Unsupported registry contribution policy');
  const method: unknown = value.methods[0];
  if (!method || typeof method !== 'object' || !('type' in method) || method.type !== 'git-pull-request' ||
      !('repository' in method) || typeof method.repository !== 'string' ||
      !/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/i.test(method.repository) ||
      method.repository.includes('..') || new URL(method.repository).href !== method.repository ||
      !('branch' in method) || typeof method.branch !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(method.branch))
    throw new Error('Invalid contribution destination');
  return { protocolVersion: '1.0', namespace: value.namespace, acceptedArtifacts: ['contract', 'tck'],
    methods: [{ type: 'git-pull-request', repository: method.repository, branch: method.branch }] };
}
