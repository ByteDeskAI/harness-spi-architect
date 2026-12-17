import type { SwiftToken } from './swift-syntax.mts';

export interface SwiftDependency {
  readonly name: string;
  readonly line: number;
  readonly kind: 'target' | 'product' | 'byName';
  readonly package?: string;
}
export interface SwiftTarget {
  readonly name: string;
  readonly line: number;
  readonly path?: string;
  readonly kind: string;
  readonly dependencies: readonly SwiftDependency[];
}
export interface SwiftPackage { readonly name: string; readonly line: number; readonly path?: string }
export interface SwiftProduct { readonly name: string; readonly targets: readonly string[] }
export interface SwiftManifest {
  readonly name?: string;
  readonly targets: readonly SwiftTarget[];
  readonly packages: readonly SwiftPackage[];
  readonly products: readonly SwiftProduct[];
}

interface Group { readonly kind: 'group'; readonly value: string; readonly line: number; readonly items: Node[] }
type Node = SwiftToken | Group;
type Expression = readonly Node[];
type Fields = ReadonlyMap<string, Expression>;
interface Call { readonly kind: string; readonly line: number; readonly fields: Fields }

function symbol(node: Node | undefined, value: string): boolean {
  return node?.kind === 'symbol' && node.value === value;
}

// Fold balanced delimiters once. A nested call, closure or array is opaque to
// its parent's comma splitting, even when a string contains punctuation.
function grouped(tokens: readonly SwiftToken[]): Expression {
  const stack: Group[] = [];
  const top: Node[] = [];
  for (const token of tokens) {
    const parent = stack.at(-1);
    const items = parent?.items ?? top;
    if (token.kind === 'symbol' && '([{'.includes(token.value)) {
      if (stack.length >= 64) return [];
      const group: Group = { ...token, kind: 'group', items: [] };
      items.push(group);
      stack.push(group);
    } else if (token.kind === 'symbol' && ')]}'.includes(token.value)) {
      if (!parent || '([{'.indexOf(parent.value) !== ')]}'.indexOf(token.value)) return [];
      stack.pop();
    } else items.push(token);
  }
  return stack.length ? [] : top;
}

function* argumentsOf(group: Group): Generator<Expression> {
  let start = 0;
  for (const [index, node] of group.items.entries()) {
    if (!symbol(node, ',')) continue;
    yield group.items.slice(start, index);
    start = index + 1;
  }
  if (start < group.items.length) yield group.items.slice(start);
}

function literal(expr: Expression | undefined): string | undefined {
  return expr?.length === 1 && expr[0]?.kind === 'string' ? expr[0].value : undefined;
}

function identity(value: string | undefined): string | undefined {
  return value && /^[\p{L}\p{N}_][\p{L}\p{N}_.+-]{0,199}$/u.test(value) ? value : undefined;
}

function localPath(expr: Expression | undefined): string | undefined {
  const value = literal(expr);
  return value !== undefined && value.length <= 512 && !/[\x00-\x1f:#?\\]/u.test(value) ? value : undefined;
}

// Keep only repository identities. Neither credentials nor query data belong
// in a dependency report. Local paths are lookup keys for the inventory only.
function packageName(path: string | undefined, url: string | undefined): string | undefined {
  const location = path ?? /^(?:(?:https?|ssh|git):\/\/[^/?#\s]+\/|[\w.-]+@[\w.-]+:)([^?#\s]+)/u.exec(url ?? '')?.[1];
  return identity(location?.split('/').filter(Boolean).at(-1)?.replace(/\.git$/iu, ''));
}

export function parseSwiftManifest(tokens: readonly SwiftToken[], warnings: Set<string>): SwiftManifest {
  function unsupported(subject: string): undefined {
    warnings.add('Dynamic or unsupported SwiftPM ' + subject + ' limits analysis');
    return undefined;
  }

  function fields(group: Group, positionalVersion = false): Fields {
    const result = new Map<string, Expression>();
    for (const arg of argumentsOf(group)) {
      const key = arg[0];
      if (key?.kind !== 'identifier' || key.value.startsWith('`') || !symbol(arg[1], ':') || arg.length < 3 || result.has(key.value)) {
        if (!positionalVersion || !symbol(key, '.')) unsupported('argument');
        continue;
      }
      result.set(key.value, arg.slice(2));
    }
    return result;
  }

  function call(expr: Expression, qualifier: string, kinds: readonly string[]): Call | undefined {
    const args = expr.at(-1);
    const method = expr.at(-2);
    const prefix = expr.slice(0, -3).map(item => item.kind === 'identifier' || symbol(item, '.') ? item.value : '?').join('');
    if (args?.kind !== 'group' || args.value !== '(' || method?.kind !== 'identifier' || !kinds.includes(method.value)
      || !symbol(expr.at(-3), '.') || (prefix && prefix !== qualifier && prefix !== 'PackageDescription.' + qualifier)) {
      return unsupported('declaration');
    }
    return { kind: method.value, line: method.line, fields: fields(args, method.value === 'package') };
  }

  function list<T>(expr: Expression | undefined, decode: (item: Expression) => T | undefined): T[] {
    if (!expr) return [];
    const array = expr[0];
    if (expr.length !== 1 || array?.kind !== 'group' || array.value !== '[') {
      unsupported('array');
      return [];
    }
    const values: T[] = [];
    for (const item of argumentsOf(array)) {
      const value = decode(item);
      if (value !== undefined) values.push(value);
    }
    return values;
  }

  function dependency(item: Expression, plugin = false): SwiftDependency | undefined {
    const first = item[0];
    if (!plugin && first?.kind === 'string') {
      const name = identity(literal(item));
      return name ? { name, line: first.line, kind: 'byName' } : unsupported('dependency');
    }
    const entry = plugin ? call(item, 'Target.PluginUsage', ['plugin'])
      : call(item, 'Target.Dependency', ['byName', 'product', 'target']);
    if (!entry) return undefined;
    const { fields, kind, line } = entry;
    const name = identity(literal(fields.get('name')));
    const pkg = identity(literal(fields.get('package')));
    if (!name || (fields.has('package') && (!pkg || (kind !== 'plugin' && kind !== 'product')))) return unsupported('dependency');
    if (fields.has('moduleAliases')) unsupported('module alias');
    if (pkg) return { name, line, kind: 'product', package: pkg };
    return { name, line, kind: kind === 'plugin' || kind === 'target' ? 'target' : kind === 'product' ? 'product' : 'byName' };
  }

  function target(item: Expression): SwiftTarget | undefined {
    const entry = call(item, 'Target', ['target', 'executableTarget', 'testTarget', 'macro', 'plugin', 'binaryTarget', 'systemLibrary']);
    if (!entry) return undefined;
    const { fields, kind, line } = entry;
    const name = identity(literal(fields.get('name')));
    const path = localPath(fields.get('path'));
    if (!name || (fields.has('path') && path === undefined)) return unsupported('target name or path');
    if (fields.has('exclude') || fields.has('sources')) unsupported('source selection');
    if (kind === 'binaryTarget' || kind === 'systemLibrary') unsupported('non-source target');
    const dependencies = [...list(fields.get('dependencies'), dependency), ...list(fields.get('plugins'), expr => dependency(expr, true))];
    return { name, line, kind, dependencies, ...(path !== undefined ? { path } : {}) };
  }

  function packageDependency(item: Expression): SwiftPackage | undefined {
    const entry = call(item, 'Package.Dependency', ['package']);
    if (!entry) return undefined;
    const { fields, line } = entry;
    const path = localPath(fields.get('path'));
    const url = literal(fields.get('url'));
    const id = identity(literal(fields.get('id')));
    const location = id ?? packageName(path, url);
    const name = fields.has('name') ? identity(literal(fields.get('name'))) : location;
    if (!name || !location || ['path', 'url', 'id'].filter(key => fields.has(key)).length !== 1) return unsupported('package dependency');
    return { name, line, ...(path !== undefined ? { path } : {}) };
  }

  function product(item: Expression): SwiftProduct | undefined {
    const entry = call(item, 'Product', ['library', 'executable', 'plugin']);
    if (!entry) return undefined;
    const name = identity(literal(entry.fields.get('name')));
    const targets = list(entry.fields.get('targets'), expr => identity(literal(expr)) ?? unsupported('product target'));
    return name && targets.length ? { name, targets } : unsupported('product');
  }

  const top = grouped(tokens);
  const start = top.findIndex((node, i) => node.kind === 'identifier' && (node.value === 'Package'
    || (node.value === 'init' && symbol(top[i - 1], '.') && symbol(top[i - 2], '=') && top[i - 3]?.value === 'Package'))
    && top[i + 1]?.kind === 'group' && top[i + 1]?.value === '(');
  const args = top[start + 1];
  if (start < 0 || args?.kind !== 'group') {
    unsupported('manifest');
    return { targets: [], packages: [], products: [] };
  }
  const preamble = top.slice(0, start).map(node => node.kind === 'identifier' || node.kind === 'symbol' ? node.value : '?').join(' ');
  if (!/^(?:import \w+ (?:; )?)*(?:let|var) package (?:: Package )?= (?:PackageDescription \. |\. )?$/u.test(preamble + ' ')
    || top.slice(start + 2).some(node => !symbol(node, ';'))) unsupported('manifest statement');
  const root = fields(args);
  const known = new Set(['name', 'defaultLocalization', 'platforms', 'pkgConfig', 'providers', 'products', 'traits',
    'dependencies', 'targets', 'swiftLanguageVersions', 'swiftLanguageModes', 'cLanguageStandard', 'cxxLanguageStandard']);
  for (const key of root.keys()) if (!known.has(key)) unsupported('package argument');
  const name = identity(literal(root.get('name')));
  if (!name) unsupported('package name');
  return {
    ...(name ? { name } : {}),
    targets: list(root.get('targets'), target),
    packages: list(root.get('dependencies'), packageDependency),
    products: list(root.get('products'), product),
  };
}
