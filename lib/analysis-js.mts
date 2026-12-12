import { posix } from 'node:path';
import { object, parse, type Json } from './workspace.mts';
import type { Reference } from './analysis-languages.mts';

type Condition = 'import' | 'require' | 'types';
type Targets = Readonly<Record<Condition, string | undefined>>;
export interface JsPackage {
  readonly name: string;
  readonly exports: ReadonlyMap<string, Targets>;
}

// Keep only literal paths inside the declaring package. Resolution never opens a target.
function target(dir: string, value: Json, condition: Condition, depth = 0): string | undefined {
  if (typeof value === 'string') {
    if (!value.startsWith('./') || value.length > 512) return undefined;
    const parts = value.slice(2).split('/');
    if (parts.some(part => !/^[\w@.+~-]+$/u.test(part) || part === '.' || part === '..')) return undefined;
    return posix.join(dir, value);
  }
  if (!object(value) || depth >= 8) return undefined;
  for (const [key, entry] of Object.entries(value)) {
    if (key === condition || key === 'default' || key === 'node' || (condition === 'types' && key === 'import')) {
      return target(dir, entry, condition, depth + 1);
    }
  }
  return undefined;
}

/** Exact self references only. A nameless package still interrupts the enclosing scope. */
export function parseJsPackage(dir: string, text: string): JsPackage | undefined {
  const { name, exports } = parse(text);
  if (name === undefined) return undefined;
  if (typeof name !== 'string' || name.length > 214 || !/^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/u.test(name)) {
    throw new Error('Invalid package name');
  }
  const entries = new Map<string, Targets>();
  function add(key: string, value: Json): void {
    entries.set(key, {
      import: target(dir, value, 'import'),
      require: target(dir, value, 'require'),
      types: target(dir, value, 'types'),
    });
  }
  if (object(exports) && Object.keys(exports).some(key => key.startsWith('.'))) {
    for (const [key, value] of Object.entries(exports)) {
      if (!key.startsWith('.')) throw new Error('Mixed package export keys');
      if (key === '.' || (key.startsWith('./') && !key.includes('*'))) add(name + key.slice(1), value);
    }
  } else if (exports !== undefined) add(name, exports);
  return { name, exports: entries };
}

export function* jsImports(line: string, lineNumber: number): Generator<Reference> {
  for (const found of line.matchAll(/(?:\bfrom\s*|\bimport\s*|\b(require|import)\s*\(\s*)["']([^"'\s]{1,200})["']/gu)) {
    const specifier = found[2];
    if (!specifier || specifier.includes('://') || specifier.includes('..//') || specifier.startsWith('/')) continue;
    const typeOnly = !found[1] && /(?:^|;)\s*(?:import|export)\s+type\s[^;]*$/u.test(line.slice(0, found.index));
    yield { specifier, line: lineNumber, call: false, condition: found[1] === 'require' ? 'require' : typeOnly ? 'types' : 'import' };
  }
}
