/** Only the operator can approve a specific revision of an excluded source file. */
export interface ReviewedSource {
  readonly path: string;
  readonly sha256: string;
}

export function supportsReviewedSources(command: string): boolean {
  return ['analyze', 'map', 'assess', 'design', 'studio', 'govern'].includes(command);
}

const excluded = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'vendor', 'coverage', 'dist', 'out', 'target', 'build', '.build', '.swiftpm',
  'venv', '.venv', '__pycache__', '.next', '.nuxt', '.cache', '.tox', '.yarn', '.turbo', '.wrangler',
  '.harness-spi', '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.config', '.idea', '.vscode',
]);
const sensitive = /(?:^|[._-])(?:env|credentials?|secrets?|private[_-]?key|id_rsa|passwords?|tokens?|api[_-]?key|pem|key|pfx|p12)(?:[._-]|$)/iu;
const forbidden = /(?:^|[._-])(?:env|private[_-]?key|id_rsa|passwords?|api[_-]?key|pem|key|pfx|p12)(?:[._-]|$)/iu;
export const protectedFolder = /^(?:vendor|credentials?|secrets?)$/iu;

export function excludedPath(path: string): boolean {
  return path.split('/').some(name => excluded.has(name.toLowerCase()) || sensitive.test(name));
}

// Only files already eligible for the dependency scanner, immediately inside a
// protected folder or with a protected basename. No globs, aliases or data files.
export function reviewablePath(path: string): boolean {
  if (path.length > 512 || !/\.(?:go|[cm]?[jt]s|[jt]sx)$/u.test(path)
    || /(?:\.min\.[cm]?js|\.d\.[cm]?ts|\.generated\.[^.]+)$/iu.test(path)) return false;
  const parts = path.split('/');
  if (parts.length > 21 || parts.some(part => !/^[\w@+-][\w@.+-]*$/u.test(part))) return false;
  const file = parts.pop();
  if (!file || forbidden.test(file)) return false;
  const parent = parts.at(-1);
  if (parent && protectedFolder.test(parent)) {
    if (parent.toLowerCase() === 'vendor' && file.endsWith('.go')) return false;
    parts.pop();
  } else if (!sensitive.test(file)) return false;
  return !parts.some(excludedPath);
}

export function reviewedIndex(sources: readonly ReviewedSource[]): ReadonlyMap<string, string> {
  if (sources.length > 64) throw new Error('At most 64 reviewed sources are allowed');
  const pins = new Map<string, string>();
  for (const { path, sha256 } of sources) {
    if (!/^[a-f0-9]{64}$/u.test(sha256) || !reviewablePath(path) || pins.has(path)) {
      throw new Error('Invalid or duplicate reviewed source. Use SHA256:relative-path for protected source code');
    }
    pins.set(path, sha256);
  }
  return pins;
}

export function parseReviewedSources(values: readonly string[]): readonly ReviewedSource[] {
  const sources = values.map((value): ReviewedSource => {
    if (value[64] !== ':') throw new Error('Expected reviewed source as SHA256:relative-path');
    return { sha256: value.slice(0, 64), path: value.slice(65) };
  });
  reviewedIndex(sources);
  return sources;
}
