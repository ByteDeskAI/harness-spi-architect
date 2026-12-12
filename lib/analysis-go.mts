import type { DependencyEdge, Reference } from './analysis-languages.mts';
import type { Source } from './analysis-scan.mts';

export interface GoModule {
  readonly dir: string;
  readonly name: string;
}

// Import paths are lookup keys only. Never interpret a replace directive or open an imported path.
function validPath(path: string): boolean {
  return path.split('/').every(part => /^[\w.~+-]+$/u.test(part) && part !== '.' && part !== '..');
}

export function parseGoModule(dir: string, text: string): GoModule | undefined {
  const directives = text.split(/\r?\n/u).filter(line => /^\s*module(?:\s|$)/u.test(line));
  if (directives.length !== 1) return undefined;
  const match = /^\s*module\s+(["`]?)([^\s"`]+)\1\s*$/u.exec(directives[0]?.split('//', 1)[0] ?? '');
  const name = match?.[2];
  return name && validPath(name) ? { dir, name } : undefined;
}

// Shared by the scanner and the browser view. Paths in both are workspace-relative with '/' separators.
export function goPackagePath(file: string): string | undefined {
  if (!file.endsWith('.go') || file.endsWith('_test.go')) return undefined;
  const slash = file.lastIndexOf('/');
  if (/^[._]/u.test(file.slice(slash + 1))) return undefined;
  return slash < 0 ? '.' : file.slice(0, slash);
}

/** Consume comment-stripped lines. Go permits a newline after import or a semicolon between specs. */
export class GoImports {
  #state: 'idle' | 'single' | 'group' = 'idle';

  read(line: string, warnings: Set<string>): string[] {
    const result: string[] = [];
    for (const part of line.split(';')) {
      let item = part.trim();
      if (!item) continue;
      if (this.#state === 'idle') {
        if (!/^import\b/u.test(item)) continue;
        this.#state = 'single';
        item = item.slice(6).trim();
      }
      if (this.#state === 'single' && item.startsWith('(')) {
        this.#state = 'group';
        item = item.slice(1).trim();
      }
      if (this.#state === 'group' && item.endsWith(')')) {
        this.#state = 'idle';
        item = item.slice(0, -1).trim();
      }
      if (!item) continue;
      const name = /^(?:[\p{L}_][\p{L}\p{Nd}_]*|\.)?\s*"([^"]+)"$/u.exec(item)?.[1];
      if (name && name.length <= 200 && validPath(name)) result.push(name);
      else warnings.add('Unsupported Go import syntax skipped');
      if (this.#state === 'single') this.#state = 'idle';
    }
    return result;
  }

  get incomplete(): boolean {
    return this.#state !== 'idle';
  }
}

/** Index only packages admitted by the bounded source walk, scoped to their nearest go.mod. */
export class GoPackages {
  readonly #modules = new Map<GoModule, Map<string, string>>();

  constructor(sources: readonly Source[]) {
    for (const source of sources) {
      const mod = source.goModule;
      const dir = goPackagePath(source.path);
      if (!mod || !dir) continue;
      const relative = mod.dir === '.' ? dir : dir.slice(mod.dir.length + 1);
      const name = dir === mod.dir ? mod.name : mod.name + '/' + relative;
      if (!this.#modules.has(mod)) this.#modules.set(mod, new Map());
      this.#modules.get(mod)?.set(name, dir);
    }
  }

  resolve(source: Source, ref: Reference): DependencyEdge {
    const { specifier, line } = ref;
    const from = source.path;
    const mod = source.goModule;
    if (!mod || (specifier !== mod.name && !specifier.startsWith(mod.name + '/'))) {
      return { from, line, to: specifier, kind: specifier.startsWith('.') ? 'unresolved' : 'external' };
    }
    const dir = this.#modules.get(mod)?.get(specifier);
    if (dir) return { from, line, to: dir, kind: 'local', specifier };
    return { from, line, to: specifier, kind: 'unresolved' };
  }
}
