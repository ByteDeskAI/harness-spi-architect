// Deterministic source pinning. No dependency installation or network access.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const runtime = join(root, 'runtime');
const lock = join(root, 'runtime.lock.json');
// Keep channel definitions and their fixtures on the same revision as both registries.
const catalogPaths: readonly string[] = [
  'catalog/src/contracts.mts', 'catalog/src/tck.mts', 'lib/generated-contracts.mts',
  'catalog/src/lifecycle.mts', 'catalog/src/marketplace-read.mts',
];
const paths = [
  'LICENSE', 'package.json', 'plugin.json', 'lib', 'server/handler.mts', 'server/node-server.mts',
  'server/writable-store.mts', ...catalogPaths, 'catalog/src/kernel-tck.mts',
  'catalog/src/messaging-v110.mts', 'catalog/src/messaging-v120.mts', 'catalog/src/rulebook-v010.mts',
  'catalog/src/wakeup.mts', 'scripts/harness-spi.mts', 'assets/studio.html',
];
interface RuntimeFile {
  readonly path: string;
  readonly bytes: Buffer;
  readonly executable: boolean;
}
interface RuntimeDigest {
  readonly path: string;
  readonly sha256: string;
  readonly executable: boolean;
}
interface CatalogPin {
  readonly commit: string;
  readonly paths: readonly string[];
}
interface RuntimeRevision {
  readonly commit: string;
  readonly catalog?: CatalogPin;
}
interface RuntimePin extends RuntimeRevision {
  readonly source: 'harness-spi';
  readonly version: string;
  readonly files: readonly RuntimeDigest[];
}

function validCommit(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

function manifest(files: RuntimeFile[], revision: RuntimeRevision, requireAllPaths = true): RuntimePin {
  const pkg = files.find(f => f.path === 'package.json');
  if (!pkg || (requireAllPaths && !paths.every(p => files.some(f => f.path === p || f.path.startsWith(p + '/'))))) {
    throw new Error('Incomplete runtime file set');
  }
  const metadata: unknown = JSON.parse(pkg.bytes.toString('utf8'));
  if (typeof metadata !== 'object' || !metadata || !('name' in metadata) || metadata.name !== 'harness-spi' ||
      !('version' in metadata) || typeof metadata.version !== 'string') throw new Error('Invalid runtime package');
  return {
    source: 'harness-spi', commit: revision.commit, version: metadata.version,
    ...(revision.catalog && { catalog: revision.catalog }),
    files: files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0).map(file => ({
      path: file.path,
      sha256: createHash('sha256').update(file.bytes).digest('hex'),
      executable: file.executable,
    })),
  };
}

function localFiles(folder: string, prefix = ''): RuntimeFile[] {
  if (!lstatSync(folder).isDirectory()) throw new Error('Runtime must be a real directory');
  const files: RuntimeFile[] = [];
  for (const name of readdirSync(folder)) {
    const full = join(folder, name);
    const stat = lstatSync(full);
    const path = prefix + name;
    if (stat.isDirectory()) files.push(...localFiles(full, path + '/'));
    else if (stat.isFile()) files.push({ path, bytes: readFileSync(full), executable: Boolean(stat.mode & 0o111) });
    else throw new Error('Runtime includes a link or special file');
  }
  return files;
}

function upstreamFiles(source: string, commit: string, selected: readonly string[]): RuntimeFile[] {
  function git(...args: string[]): Buffer {
    return execFileSync('git', ['--no-replace-objects', '--no-lazy-fetch', '-C', resolve(source), ...args],
      { maxBuffer: 16 * 1024 * 1024 });
  }
  if (git('cat-file', '-t', commit).toString().trim() !== 'commit') throw new Error('Expected a Git commit');
  return git('ls-tree', '-rz', commit, '--', ...selected).toString('utf8').split('\0').filter(Boolean).map(row => {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t([a-zA-Z0-9_./-]+)$/.exec(row);
    const path = match?.[3];
    if (!match?.[2] || !path || path.split('/').some(segment => !segment || segment.startsWith('.')) ||
        !(selected.includes(path) || (selected.includes('lib') && path.startsWith('lib/')))) {
      throw new Error('Invalid upstream tree entry');
    }
    const bytes = git('cat-file', 'blob', match[2]);
    if (path !== 'package.json') return { path, bytes, executable: match[1] === '100755' };
    // The marketplace stamps its version on every publishable package.
    // This nested runtime is a dependency. Keep its upstream SemVer intact.
    const metadata: unknown = JSON.parse(bytes.toString('utf8'));
    if (!metadata || typeof metadata !== 'object' || !('name' in metadata) || metadata.name !== 'harness-spi') {
      throw new Error('Unexpected upstream package identity');
    }
    const packaged = Buffer.from(JSON.stringify({ ...metadata, private: true }, null, 2) + '\n');
    return { path, bytes: packaged, executable: match[1] === '100755' };
  });
}

function pinnedFiles(source: string, revision: RuntimeRevision): RuntimeFile[] {
  const files = upstreamFiles(source, revision.commit, paths);
  if (!revision.catalog) return files;
  const catalog = upstreamFiles(source, revision.catalog.commit, catalogPaths);
  if (!catalogPaths.every(path => catalog.some(file => file.path === path))) {
    throw new Error('Incomplete upstream catalog');
  }
  return [...files.filter(file => !catalogPaths.includes(file.path)), ...catalog];
}

function encode(pin: RuntimePin): string {
  return JSON.stringify(pin, null, 2) + '\n';
}

function verify(requireAllPaths = true): RuntimePin {
  if (!lstatSync(lock).isFile()) throw new Error('Expected a regular lockfile');
  const text = readFileSync(lock, 'utf8');
  const data: unknown = JSON.parse(text);
  if (!data || typeof data !== 'object' || !('commit' in data) || !validCommit(data.commit)) {
    throw new Error('Invalid runtime lock');
  }
  let revision: RuntimeRevision = { commit: data.commit };
  if ('catalog' in data) {
    const catalog = data.catalog;
    if (!catalog || typeof catalog !== 'object' || !('commit' in catalog) || !validCommit(catalog.commit)) {
      throw new Error('Invalid catalog pin');
    }
    revision = { commit: data.commit, catalog: { commit: catalog.commit, paths: catalogPaths } };
  }
  const current = manifest(localFiles(runtime), revision, requireAllPaths);
  if (encode(current) !== text) throw new Error('Runtime differs from runtime.lock.json');
  return current;
}

function update(files: RuntimeFile[], pin: RuntimePin, lockOnly: boolean): void {
  const incoming = encode(pin);
  const existing = encode(manifest(localFiles(runtime), pin, false));
  if (lockOnly && existing !== incoming) throw new Error('Bundled files differ from upstream');
  if (lstatSync(lock, { throwIfNoEntry: false })) verify(false);
  else if (existing !== incoming) throw new Error('Refusing to replace an unlocked runtime');

  const staging = mkdtempSync(join(root, '.runtime-pin-'));
  const next = join(staging, 'runtime');
  const backup = join(staging, 'previous');
  const nextLock = join(staging, 'new.lock');
  try {
    writeFileSync(nextLock, incoming, { flag: 'wx' });
    if (existing !== incoming) {
      for (const file of files) {
        const output = join(next, file.path);
        mkdirSync(dirname(output), { recursive: true });
        writeFileSync(output, file.bytes, { flag: 'wx', mode: file.executable ? 0o755 : 0o644 });
      }
      if (encode(manifest(localFiles(next), pin)) !== incoming) throw new Error('Staged runtime mismatch');
      renameSync(runtime, backup);
    }
    try {
      if (existing !== incoming) renameSync(next, runtime);
      renameSync(nextLock, lock);
    } catch (error) {
      if (existing !== incoming) {
        if (lstatSync(runtime, { throwIfNoEntry: false })) renameSync(runtime, next);
        renameSync(backup, runtime);
      }
      throw error;
    }
    if (existing !== incoming) rmSync(backup, { recursive: true });
  } finally {
    // If rollback itself failed, leave the previous files intact for recovery.
    if (!lstatSync(backup, { throwIfNoEntry: false })) rmSync(staging, { recursive: true, force: true });
  }
}

function main(): RuntimePin {
  const { values } = parseArgs({ options: {
    check: { type: 'boolean' }, source: { type: 'string' }, commit: { type: 'string' },
    'catalog-commit': { type: 'string' }, 'lock-only': { type: 'boolean' },
  } });
  if (values.check && Object.keys(values).length === 1) return verify();
  const catalogCommit = values['catalog-commit'];
  if (values.check || !values.source || !validCommit(values.commit) ||
      (catalogCommit !== undefined && !validCommit(catalogCommit))) {
    throw new Error('Use --check or --source <checkout> --commit <40 lowercase hex digits> [--catalog-commit <40 lowercase hex digits>] [--lock-only]');
  }
  const revision: RuntimeRevision = {
    commit: values.commit,
    ...(catalogCommit && { catalog: { commit: catalogCommit, paths: catalogPaths } }),
  };
  const files = pinnedFiles(values.source, revision);
  update(files, manifest(files, revision), values['lock-only'] === true);
  return verify();
}

try {
  const pin = main();
  const catalog = pin.catalog ? ', catalog ' + pin.catalog.commit : '';
  console.log('Verified harness-spi ' + pin.version + ' (' + pin.commit + '), ' + pin.files.length + ' files' + catalog);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Runtime verification failed');
  process.exitCode = 1;
}
