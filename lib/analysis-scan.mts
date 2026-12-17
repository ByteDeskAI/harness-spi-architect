// Read data only. No analyzers, package managers, hooks or code from the target are run.
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, type Dirent } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { createHash } from 'node:crypto';
import { goPackagePath, parseGoModule, type GoModule } from './analysis-go.mts';
import { parseJsPackage, type JsPackage } from './analysis-js.mts';
import { excludedPath, protectedFolder, reviewedIndex, type ReviewedSource } from './reviewed-source.mts';
export { excludedPath } from './reviewed-source.mts';

export interface Source {
  readonly path: string;
  readonly language: string;
  readonly text: string;
  readonly reviewed?: true;
  readonly swiftManifest?: string;
  readonly goModule?: GoModule;
  readonly jsPackage?: JsPackage;
}
export interface Inventory {
  readonly sources: readonly Source[];
  readonly targets: ImportTargets;
  readonly skippedDirectories: readonly string[];
  readonly capabilitiesText?: string;
  readonly warnings: readonly string[];
  readonly truncated: boolean;
}
/** Only exact destinations named by imports can be confirmed. No source text or directory contents escape. */
export interface ImportTargets {
  file(path: string): 'asset' | 'protected' | undefined;
  goPackage(path: string, scope: GoModule): boolean;
}
interface ProtectedFolder {
  readonly path: string;
  readonly device: number;
  readonly inode: number;
  readonly rules: readonly IgnoreRule[];
  readonly scope: GoModule | undefined;
  readonly jsPackage: JsPackage | undefined;
}
interface IgnoreRule {
  readonly base: string;
  readonly pattern: string;
  readonly negate: boolean;
  readonly directory: boolean;
}
const extensions = new Map<string, string>([
  ['.ts', 'TypeScript'], ['.tsx', 'TypeScript'], ['.mts', 'TypeScript'], ['.cts', 'TypeScript'],
  ['.js', 'JavaScript'], ['.jsx', 'JavaScript'], ['.mjs', 'JavaScript'], ['.cjs', 'JavaScript'],
  ['.py', 'Python'], ['.go', 'Go'], ['.rs', 'Rust'], ['.java', 'Java'], ['.kt', 'Kotlin'], ['.cs', 'C#'], ['.swift', 'Swift'],
]);
const codeFile = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
export function isAssetPath(path: string): boolean {
  return /\.(?:json|css|txt|svg|png|jpe?g|webp|woff2?)$/iu.test(path);
}
const maxSource = 384 * 1024;
const maxTotal = 12 * 1024 * 1024;
const maxSources = 2_000;
const maxEntries = 25_000;
const maxDepth = 20;
const ignoreFiles = ['.gitignore', '.ignore', '.harness-spiignore'];
const decoder = new TextDecoder('utf-8', { fatal: true });

// Deliberately support path globs only, without shell expressions, brace expansion or regex evaluation.
export function pathMatches(file: string, pattern: string): boolean {
  // Node's shell globs normally omit dotfiles. Ignore rules and dependency
  // rules must also match hidden paths. Disambiguate a complete ** segment.
  if (!file.startsWith('.') && !file.includes('/.')) return posix.matchesGlob(file, pattern);
  const path = file.split('/').map(part => '_' + part).join('/');
  const glob = pattern.split('/').map(part => part === '**' ? part : '_' + part).join('/');
  return posix.matchesGlob(path, glob);
}
export function validGlob(pattern: string): boolean {
  return pattern.length > 0 && pattern.length <= 256 && !/[\x00-\x1f{}()\\]/u.test(pattern)
    && !pattern.split('/').some(part => part === '.' || part === '..' || part === '')
    && !pattern.startsWith('!') && pattern.split('**').length <= 9;
}
function ignored(file: string, directory: boolean, rules: readonly IgnoreRule[]): boolean {
  for (let index = rules.length - 1; index >= 0; --index) {
    const rule = rules[index];
    if (!rule || (rule.directory && !directory)) continue;
    if (pathMatches(file.slice(rule.base.length), rule.pattern)) return !rule.negate;
  }
  return false;
}
function parseIgnore(base: string, text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const line of text.split(/\r?\n/u)) {
    if (line.startsWith('#') || !line.trim()) continue;
    const negate = line.startsWith('!');
    let pattern = line.slice(negate ? 1 : 0).trimEnd();
    const directory = pattern.endsWith('/');
    if (directory) pattern = pattern.slice(0, -1);
    if (!pattern.includes('/')) pattern = '**/' + pattern;
    pattern = pattern.replace(/^\//u, '');
    if (!validGlob(pattern)) throw new Error('Unsupported ignore pattern');
    rules.push({ base, pattern, negate, directory });
  }
  return rules;
}
function readBounded(filename: string, limit: number, reserve?: (bytes: number) => void, sha256?: string): string | null {
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) return null;
    reserve?.(stat.size);
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const size = readSync(fd, data, offset, data.length - offset, null);
      if (!size) return null;
      offset += size;
    }
    if (data.includes(0)) return null;
    if (sha256) {
      const end = fstatSync(fd);
      if (end.nlink !== 1 || end.size !== data.length || createHash('sha256').update(data).digest('hex') !== sha256) return null;
    }
    return decoder.decode(data);
  } finally {
    closeSync(fd);
  }
}
export interface ScanOptions {
  readonly skipHidden?: boolean;
  readonly reviewedSources?: readonly ReviewedSource[];
}
export function inventory(root: string, options: ScanOptions = {}): Inventory {
  const pins = reviewedIndex(options.reviewedSources ?? []);
  const accepted = new Set<string>();
  const reviewedDirectories = new Set([...pins.keys()].map(file => posix.dirname(file)));
  const reviewedGo = new Set([...pins.keys()].filter(file => file.endsWith('.go')).map(file => posix.dirname(file)));
  const goMembers = new Set<string>();
  const base = resolve(root);
  if (!lstatSync(base).isDirectory()) throw new Error('Analysis requires a directory, not a symlink or file');
  const sources: Source[] = [];
  const skippedDirectories: string[] = [];
  const assets = new Set<string>();
  const protectedFiles = new Set<string>();
  const folders = new Map<string, ProtectedFolder>();
  const goTargets = new Map<string, GoModule>();
  const warnings = new Set<string>();
  let capabilitiesText: string | undefined;
  let bytes = 0;
  let remaining = maxEntries;
  // Failed reads, bad encodings and stale digests also spend the scan budget.
  function reserve(size: number): void {
    bytes += size;
  }
  // A single admitted implementation makes a Go package resolvable. Account for
  // its siblings before any ignore, link, name or size checks can skip them.
  function expectGoMember(file: string): void {
    if (!pins.size || !file.endsWith('.go') || /^[._]/u.test(posix.basename(file))) return;
    if (reviewedGo.has(posix.dirname(file)) || excludedPath(posix.basename(file))) goMembers.add(file);
  }
  function regular(file: string): boolean {
    try {
      const stat = lstatSync(join(base, file));
      return stat.isFile() && stat.nlink === 1;
    } catch { return false; }
  }
  // All names passed here come from directory entries. Pins select a subset of
  // those entries and never supply a path to open. Ignore rules still apply.
  function admit(file: string, language: string, goModule?: GoModule, jsPackage?: JsPackage, swiftManifest?: string): void {
    if (sources.length >= maxSources || bytes >= maxTotal) { warnings.add('Source inventory limit reached'); return; }
    const digest = pins.get(file);
    try {
      if (digest) {
        let directory = base;
        if (!lstatSync(directory).isDirectory()) return;
        for (const part of file.split('/').slice(0, -1)) {
          directory = join(directory, part);
          if (!lstatSync(directory).isDirectory()) return;
        }
      }
      const text = readBounded(join(base, file), Math.min(maxSource, maxTotal - bytes), reserve, digest);
      if (text === null) {
        if (!digest) warnings.add('Oversized, linked or binary source skipped');
        return;
      }
      if (digest) accepted.add(file);
      sources.push({
        path: file, language, text,
        ...(digest ? { reviewed: true } : {}),
        ...(language === 'Go' && goModule ? { goModule } : {}),
        ...(language === 'Swift' && swiftManifest ? { swiftManifest } : {}),
        ...((language === 'JavaScript' || language === 'TypeScript') && jsPackage ? { jsPackage } : {}),
      });
    } catch { warnings.add('Unreadable or non-UTF-8 source skipped'); }
  }
  // A bounded single-level listing. Import resolution can only request metadata.
  // Only the initial inventory pass can admit content with an operator pin.
  function inspectFolder(key: string, review = false): void {
    const folder = folders.get(key);
    if (!folder) return;
    const { path } = folder;
    folders.delete(path);
    const candidates: string[] = [];
    try {
      // Recheck every ancestor in case the tree changed after the source walk.
      let directory = base;
      let stat = lstatSync(base);
      if (!stat.isDirectory()) return;
      for (const name of path.split('/')) {
        directory = join(directory, name);
        stat = lstatSync(directory);
        if (!stat.isDirectory()) return;
      }
      if (stat.dev !== folder.device || stat.ino !== folder.inode) return;
      const handle = opendirSync(directory);
      try {
        while (remaining > 0) {
          const entry = handle.readSync();
          if (!entry) break;
          remaining--;
          const name = entry.name;
          if (ignoreFiles.includes(name) || name === 'go.mod' || name === 'package.json') return;
          const file = path + '/' + name;
          if (review && !entry.isDirectory()) expectGoMember(file);
          if (!entry.isFile() || name.startsWith('.') || /[\x00-\x1f\\]/u.test(name) || file.length > 512
            || ignored(file, false, folder.rules) || (!codeFile.test(name) && !goPackagePath(file) && !(review && pins.has(file)))) continue;
          if (regular(file)) candidates.push(file);
        }
      } finally { handle.closeSync(); }
    } catch { return; }
    if (!remaining) return;
    for (const file of candidates.sort()) {
      const language = review && pins.has(file) ? extensions.get(posix.extname(file)) : undefined;
      if (language) admit(file, language, folder.scope, folder.jsPackage);
      if (codeFile.test(file)) protectedFiles.add(file);
      else if (folder.scope && goPackagePath(file) && posix.basename(path).toLowerCase() !== 'vendor') goTargets.set(path, folder.scope);
    }
  }
  const targets: ImportTargets = {
    file(path) {
      if (assets.has(path)) return 'asset';
      if (!codeFile.test(path)) return undefined;
      inspectFolder(posix.dirname(path));
      return protectedFiles.has(path) ? 'protected' : undefined;
    },
    goPackage(path, scope) {
      const folder = folders.get(path);
      if (folder && (folder.scope !== scope || posix.basename(path).toLowerCase() === 'vendor')) return false;
      inspectFolder(path);
      return goTargets.get(path) === scope;
    },
  };
  function metadata(parent: string, entry: Dirent, rules: readonly IgnoreRule[]): string | undefined {
    const file = parent + entry.name;
    if (entry.isFile() && file.length <= 512 && !ignored(file, false, rules)) {
      try {
        const text = readBounded(join(base, file), Math.min(maxSource, maxTotal - bytes), reserve);
        if (text !== null) return text;
      } catch { /* Keep file contents and system diagnostics out of reports. */ }
    }
    warnings.add('Skipped or unreadable ' + entry.name + ' limits analysis');
    return undefined;
  }
  function walk(parent: string, inherited: readonly IgnoreRule[], depth: number,
    enclosing?: GoModule, nearest?: JsPackage, swiftParent?: string): void {
    if (depth > maxDepth || remaining <= 0) { warnings.add('Directory traversal limit reached'); return; }
    const entries: Dirent[] = [];
    try {
      const handle = opendirSync(join(base, parent));
      try {
        while (remaining > 0) {
          const entry = handle.readSync();
          if (!entry) break;
          remaining--;
          entries.push(entry);
        }
      } finally { handle.closeSync(); }
    } catch {
      warnings.add('Unreadable directory skipped');
      return;
    }
    if (!remaining) { warnings.add('Directory traversal limit reached'); return; }
    const rules = [...inherited];
    try {
      for (const name of ignoreFiles) {
        const file = entries.find(entry => entry.name === name);
        if (!file) continue;
        if (!file.isFile()) throw new Error('Invalid ignore file');
        const contents = readBounded(join(base, parent, name), 64 * 1024);
        if (contents === null) throw new Error('Unreadable ignore file');
        rules.push(...parseIgnore(parent, contents));
        if (rules.length > 512) throw new Error('Ignore rule limit reached');
      }
    } catch {
      warnings.add('Directory skipped because ignore rules could not be evaluated safely');
      return;
    }
    const capabilities = !parent && entries.find(entry => entry.name === 'capabilities.json');
    if (capabilities) capabilitiesText = metadata(parent, capabilities, rules);
    // Never inherit a parent module across a linked, ignored or unreadable manifest.
    let goModule = enclosing;
    const manifest = entries.find(entry => entry.name === 'go.mod');
    if (manifest) {
      const text = metadata(parent, manifest, rules);
      goModule = text === undefined ? undefined : parseGoModule(posix.dirname(parent + manifest.name), text);
      if (text !== undefined && !goModule) warnings.add('Invalid go.mod limits Go package resolution');
    }
    let jsPackage = nearest;
    const pkg = entries.find(entry => entry.name === 'package.json');
    if (pkg) {
      jsPackage = undefined;
      const text = metadata(parent, pkg, rules);
      if (text !== undefined) {
        try { jsPackage = parseJsPackage(posix.dirname(parent + pkg.name), text); }
        catch { warnings.add('Invalid package.json limits package resolution'); }
      }
    }
    const swiftManifest = entries.some(entry => entry.name === 'Package.swift') ? parent + 'Package.swift' : swiftParent;
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      const { name } = entry;
      const file = parent + name;
      if (!entry.isDirectory()) expectGoMember(file);
      if (entry.isDirectory() && /^(?:\.build|\.swiftpm)$/iu.test(name)) continue;
      if (!entry.isDirectory() && /^Package@swift-.*\.swift$/iu.test(name)) {
        warnings.add('Unsupported version-specific SwiftPM manifest skipped');
        continue;
      }
      const swift = name === 'Package.swift' || (!entry.isDirectory() && /\.swift$/iu.test(name));
      if (swift && (!entry.isFile() || excludedPath(name) || /\.generated\.swift$/iu.test(name))) {
        warnings.add('Skipped or linked Swift source limits analysis');
        continue;
      }
      if ((options.skipHidden && name.startsWith('.')) || entry.isSymbolicLink()
        || /[\x00-\x1f\\]/u.test(name) || file.length > 512 || ignored(file, entry.isDirectory(), rules)) {
        if (swiftManifest && (entry.isDirectory() || entry.isSymbolicLink())) skippedDirectories.push(file);
        if (swift) warnings.add('Skipped or linked Swift source limits analysis');
        continue;
      }
      if (excludedPath(name)) {
        if (swiftManifest && entry.isDirectory() && !name.startsWith('.')) skippedDirectories.push(file);
        if (entry.isDirectory() && depth < maxDepth && protectedFolder.test(name)) {
          try {
            const stat = lstatSync(join(base, file));
            if (stat.isDirectory()) folders.set(file, { path: file, device: stat.dev, inode: stat.ino, scope: goModule, jsPackage, rules });
          } catch { /* Do not infer a target if the directory vanished. */ }
        } else if (entry.isFile() && !name.startsWith('.')) {
          const language = pins.has(file) ? extensions.get(posix.extname(name)) : undefined;
          if (language) admit(file, language, goModule, jsPackage);
          if (codeFile.test(name) && regular(file)) protectedFiles.add(file);
        }
        continue;
      }
      if (entry.isDirectory()) { walk(file + '/', rules, depth + 1, goModule, jsPackage, swiftManifest); continue; }
      if (!entry.isFile() || /(?:\.min\.[cm]?js|\.d\.[cm]?ts|\.generated\.[^.]+)$/iu.test(name)) continue;
      const language = extensions.get(posix.extname(name).toLowerCase());
      if (!language) {
        if (isAssetPath(name) && regular(file)) assets.add(file);
        continue;
      }
      admit(file, language, goModule, jsPackage, swiftManifest);
    }
  }
  walk('', [], 0);
  for (const dir of [...reviewedDirectories].sort()) inspectFolder(dir, true);
  for (const source of sources) goMembers.delete(source.path);
  if (goMembers.size) warnings.add('Incomplete review of a protected Go package');
  if (accepted.size !== pins.size) warnings.add('Reviewed source missing, ineligible, unreadable or changed. Verify approved paths and SHA-256 digests');
  return {
    sources, targets, skippedDirectories, warnings: [...warnings], truncated: warnings.size > 0,
    ...(capabilitiesText !== undefined ? { capabilitiesText } : {}),
  };
}
