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

const typeDeclaration = /^\s*(?:(?:import|export)\s+type\s*[{*]|import\s+type\s+[\w$]+)/u;

export function continuesTypeDeclaration(line: string, previous: boolean): boolean {
  const separator = line.lastIndexOf(';');
  const tail = line.slice(separator + 1);
  return (typeDeclaration.test(tail) || (previous && separator < 0)) && !/\bfrom\s*["']/u.test(tail);
}

// Keep only known asset suffixes with flag-only queries. Arbitrary query strings never enter reports.
export function jsLiteral(value: string): string {
  if (/^["'][\w:@./+-]+["']$/u.test(value)) return value;
  const asset = /^(["'])([\w@./+-]+\.(?:txt|svg|png|jpe?g|webp|woff2?|css|json))\?(?:url(?:&(?:no-)?inline)?|raw)\1$/u.exec(value);
  return asset ? '"' + asset[2] + '"' : ' ';
}

function importType(prefix: string, suffix: string): boolean {
  // In a value expression, even "typeof import(...)" starts a real import.
  const start = prefix.slice(prefix.lastIndexOf(';') + 1);
  if (/^\s*(?:export\s+)?type\s+[\w$]+(?:\s*<[^;=]+>)?\s*=\s*(?:typeof\s+)?$/u.test(start)) return true;
  return /[\w$.)]\s*<\s*(?:typeof\s+)?$/u.test(start)
    && /^\s*\)(?:\s*\.[\w$]+)*\s*[,>]/u.test(suffix);
}

export function* jsImports(line: string, lineNumber: number, pendingType = false, typescript = false): Generator<Reference> {
  for (const found of line.matchAll(/(?<![\w$.])(?<!\.\s*)(?:from\s*|import\s*|(require|import)\s*\(\s*)["']([^"'\s]{1,200})["']/gu)) {
    const specifier = found[2];
    if (!specifier || specifier.includes('://') || specifier.includes('..//') || specifier.startsWith('/')) continue;
    // A literal prefix in import("./prefix" + id) is not an import target.
    const suffix = line.slice(found.index + found[0].length);
    if (found[1] && !/^\s*[,)]/u.test(suffix)) continue;
    const prefix = line.slice(0, found.index);
    const typeOnly = typescript && (found[1] ? found[1] === 'import' && importType(prefix, suffix)
      : continuesTypeDeclaration(prefix, pendingType));
    yield {
      specifier, line: lineNumber, call: false, condition: found[1] === 'require' ? 'require' : typeOnly ? 'types' : 'import',
      ...(found[1] === 'import' && !typeOnly ? { dynamic: true } : {}),
    };
  }
}
