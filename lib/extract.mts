// Deliberately narrow declaration reader. Target files are never imported,
// transpiled or executed. Shapes are proposals for review, not inferred behavior.
import { analyze } from './analysis.mts';
import { definitions, slug, validateSpec, type Definitions, type FixtureValue, type Spec } from './blueprint.mts';
import { digest, fields, word, type Fields, type Workspace } from './workspace.mts';

export type Primitive = 'boolean' | 'number' | 'string';
export type ExtractedType =
  | { readonly kind: 'primitive'; readonly primitive: Primitive }
  | { readonly kind: 'null' }
  | { readonly kind: 'union'; readonly values: readonly string[] }
  | { readonly kind: 'nullable'; readonly inner: ExtractedType }
  | { readonly kind: 'array'; readonly item: ExtractedType }
  | { readonly kind: 'object'; readonly name?: string; readonly fields: readonly FieldEvidence[] };

export interface FieldEvidence {
  readonly name: string;
  readonly type: Primitive | 'null' | 'array' | 'object' | 'union' | 'nullable';
  readonly detail?: ExtractedType;
  readonly optional?: boolean;
  readonly line: number;
}
export interface ShapeEvidence {
  readonly kind: 'inline' | 'interface' | 'type';
  readonly name?: string;
  readonly line: number;
  readonly fields: readonly FieldEvidence[];
}
interface ConsumerEvidence { readonly file: string; readonly line: number }
interface SignatureEvidence {
  readonly source: string;
  readonly sha256: string;
  readonly line: number;
  readonly symbol: string;
  readonly parameter: string;
  readonly input: ShapeEvidence;
  readonly output: ShapeEvidence;
  readonly imports: readonly ConsumerEvidence[];
}
export interface Extraction extends Definitions {
  readonly ok: true;
  readonly spec: Spec;
  readonly evidence: SignatureEvidence;
  /** Possible module consumers. No automatic authorization to rewrite imports. */
  readonly consumers: readonly string[];
  readonly truncated: boolean;
  readonly placeholders: true;
  readonly requiresReview: true;
  readonly review: string;
}

interface Token {
  readonly text: string;
  readonly literal?: string;
  readonly line: number;
  readonly depth: number;
}
const MAX_TYPE_DEPTH = 6;
const SAFE_LITERAL = /^[A-Za-z0-9._:@/-]{1,64}$/u;

function unsupported(reason: string): never {
  throw new Error('Unsupported TypeScript declaration: ' + reason);
}

function tokens(source: string): Token[] {
  const out: Token[] = [];
  const stack: string[] = [];
  const pairs = new Map([['{', '}'], ['[', ']'], ['(', ')']]);
  const scan = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|[A-Za-z_$][\w$]*|\d+|./gyu;
  const text = source.replace(/\r\n?|\u2028|\u2029/gu, '\n');
  let line = 1;
  for (let match = scan.exec(text); match; match = scan.exec(text)) {
    const item = match[0];
    if (/^\s/u.test(item) || item.startsWith('//') || item.startsWith('/*')) {
      line += item.split('\n').length - 1;
      continue;
    }
    if (out.length >= 100_000) unsupported('token limit reached');
    if (item === '"' || item === "'" || item.charCodeAt(0) === 96) {
      const start = scan.lastIndex;
      let end = start;
      for (; end < text.length && text[end] !== item; end++) {
        if (text[end] === '\\') end++;
        else if (item.charCodeAt(0) === 96 && text[end] === '$' && text[end + 1] === '{') {
          unsupported('interpolated templates require manual review');
        }
        if (text[end] === '\n') line++;
      }
      if (end >= text.length) unsupported('unclosed string');
      const raw = item !== '`' ? text.slice(start, end) : undefined;
      const literal = raw !== undefined && SAFE_LITERAL.test(raw) ? raw : undefined;
      out.push({ text: '<literal>', ...(literal !== undefined ? { literal } : {}), depth: stack.length, line });
      scan.lastIndex = end + 1;
      continue;
    }
    // A slash in an expression-start position may introduce a regexp. Its
    // contents cannot be read as source tokens by this declaration reader.
    if (item === '/') {
      const last = out.at(-1)?.text ?? '';
      if (text[scan.lastIndex] === '*' || !/^[\w$]+$/u.test(last) ||
          ['return', 'case', 'throw', 'yield', 'await'].includes(last)) unsupported('ambiguous slash');
    }
    if (['}', ')', ']'].includes(item) && stack.pop() !== item) unsupported('unbalanced delimiters');
    out.push({ text: item, depth: stack.length, line });
    const close = pairs.get(item);
    if (close) stack.push(close);
  }
  if (stack.length) unsupported('unbalanced delimiters');
  return out;
}

class Reader {
  readonly #tokens: readonly Token[];
  #index: number;
  constructor(stream: readonly Token[], start: number) {
    this.#tokens = stream;
    this.#index = start;
  }

  peek(offset = 0): Token | undefined { return this.#tokens[this.#index + offset]; }
  take(expected?: string): Token {
    const next = this.#tokens[this.#index++];
    if (!next || (expected && next.text !== expected)) unsupported('expected ' + (expected ?? 'a token'));
    return next;
  }

  identifier(): Token {
    const item = this.take();
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(item.text)) unsupported('expected a simple identifier');
    return item;
  }

  private resolveLocalShape(name: string, depth: number, visited: ReadonlySet<string>): ShapeEvidence {
    if (visited.has(name)) unsupported('cyclic type reference: ' + name);
    if (depth > MAX_TYPE_DEPTH) unsupported('maximum type nesting depth exceeded');
    const declarations = this.#tokens.flatMap((item, index, stream) =>
      item.depth === 0 && (item.text === 'interface' || item.text === 'type') &&
        stream[index + 1]?.text === name ? [index] : []);
    const index = declarations[0];
    if (index === undefined || declarations.length !== 1) unsupported('expected a single local interface or object type');
    const declaration = new Reader(this.#tokens, index);
    const keyword = declaration.take();
    const kind = keyword.text === 'interface' ? 'interface' : 'type';
    declaration.take(name);
    if (kind === 'type') declaration.take('=');
    const nextVisited = new Set(visited);
    nextVisited.add(name);
    const properties = declaration.properties(depth, nextVisited);
    const after = declaration.peek();
    if (kind === 'type' && after && ![';', 'interface', 'type', 'export', 'import', 'function', 'const', 'let', 'async', 'class'].includes(after.text)) {
      unsupported('compound type aliases');
    }
    return { kind, name, line: keyword.line, fields: properties };
  }

  shape(depth = 0, visited: ReadonlySet<string> = new Set()): ShapeEvidence {
    const line = this.peek()?.line;
    if (line && this.peek()?.text === '{') return { kind: 'inline', line, fields: this.properties(depth, visited) };
    const name = this.identifier().text;
    return this.resolveLocalShape(name, depth, visited);
  }

  private typeAtom(depth: number, visited: ReadonlySet<string>): ExtractedType {
    if (depth > MAX_TYPE_DEPTH) unsupported('maximum type nesting depth exceeded');
    let readonlyArray = false;
    if (this.peek()?.text === 'readonly') {
      this.take('readonly');
      readonlyArray = true;
    }
    let base: ExtractedType;
    const next = this.peek();
    if (!next) unsupported('expected a type');
    if (next.text === '{') {
      if (readonlyArray) unsupported('readonly modifier only applies to array types');
      base = { kind: 'object', fields: this.properties(depth + 1, visited) };
    } else if (next.text === '<literal>') {
      const lit = this.take('<literal>');
      if (lit.literal === undefined) unsupported('only simple string literal union members are supported');
      base = { kind: 'union', values: [lit.literal] };
    } else if (next.text === 'string' || next.text === 'number' || next.text === 'boolean') {
      this.take();
      base = { kind: 'primitive', primitive: next.text };
    } else if (next.text === 'null') {
      this.take();
      base = { kind: 'null' };
    } else if ((next.text === 'Array' || next.text === 'ReadonlyArray') && this.peek(1)?.text === '<') {
      if (readonlyArray) unsupported('duplicate readonly array modifier');
      this.take();
      this.take('<');
      const item = this.typeExpr(depth + 1, visited);
      this.take('>');
      base = { kind: 'array', item };
    } else if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(next.text)) {
      const name = this.take().text;
      if (this.peek()?.text === '<') unsupported('generic type references');
      const resolved = this.resolveLocalShape(name, depth + 1, visited);
      base = { kind: 'object', name, fields: resolved.fields };
    } else {
      unsupported('unsupported type token ' + next.text);
    }

    let arrayCount = 0;
    while (this.peek()?.text === '[' && this.peek(1)?.text === ']') {
      this.take('[');
      this.take(']');
      arrayCount++;
      if (depth + arrayCount > MAX_TYPE_DEPTH) unsupported('maximum type nesting depth exceeded');
      base = { kind: 'array', item: base };
    }
    if (readonlyArray && arrayCount === 0) unsupported('readonly modifier requires array suffix []');
    return base;
  }

  private typeExpr(depth: number, visited: ReadonlySet<string>): ExtractedType {
    if (this.peek()?.text === '|') this.take('|');
    const parts: ExtractedType[] = [this.typeAtom(depth, visited)];
    while (this.peek()?.text === '|') {
      this.take('|');
      parts.push(this.typeAtom(depth, visited));
    }
    if (this.peek()?.text === '&') unsupported('intersection types');
    if (parts.length === 1) return parts[0]!;

    const hasNull = parts.some(p => p.kind === 'null');
    const nonNull = parts.filter(p => p.kind !== 'null');
    if (nonNull.length === 0) unsupported('redundant null union');
    if (nonNull.every(p => p.kind === 'union')) {
      const values = [...new Set(nonNull.flatMap(p => p.values))];
      const unionType: ExtractedType = { kind: 'union', values };
      return hasNull ? { kind: 'nullable', inner: unionType } : unionType;
    }
    if (hasNull && nonNull.length === 1) {
      return { kind: 'nullable', inner: nonNull[0]! };
    }
    unsupported('only string-literal unions and T | null are supported');
  }

  private properties(depth: number, visited: ReadonlySet<string>): FieldEvidence[] {
    this.take('{');
    const properties: FieldEvidence[] = [];
    const seen = new Set<string>();
    while (this.peek()?.text !== '}') {
      if (this.peek()?.text === 'readonly') this.take();
      const key = this.identifier();
      if (seen.has(key.text)) unsupported('duplicate property');
      if (seen.size >= 128) unsupported('more than 128 properties');
      seen.add(key.text);
      let optional = false;
      if (this.peek()?.text === '?') {
        this.take('?');
        optional = true;
      }
      this.take(':');
      const parsed = this.typeExpr(depth, visited);
      const endLine = this.#tokens[this.#index - 1]?.line ?? key.line;
      const summaryType: FieldEvidence['type'] =
        parsed.kind === 'primitive' ? parsed.primitive : parsed.kind;
      properties.push({
        name: key.text,
        type: summaryType,
        ...(parsed.kind !== 'primitive' ? { detail: parsed } : {}),
        ...(optional ? { optional: true } : {}),
        line: key.line,
      });
      const delimiter = this.peek();
      if (delimiter?.text === ';' || delimiter?.text === ',') this.take();
      else if (delimiter?.text !== '}' && delimiter?.line === endLine) unsupported('expected a field separator');
    }
    this.take('}');
    if (!properties.length) unsupported('empty object');
    return properties;
  }
}

interface Signature {
  readonly line: number;
  readonly parameter: string;
  readonly input: ShapeEvidence;
  readonly output: ShapeEvidence;
}
interface ExportHead { readonly reader: Reader; readonly line: number }
function exportHead(source: string, symbol: string): ExportHead {
  const stream = tokens(source);
  const matches = stream.flatMap((item, index) =>
    item.depth === 0 && item.text === 'function' && stream[index + 1]?.text === symbol ? [index] : []);
  const index = matches[0];
  if (index === undefined || index < 2 || matches.length !== 1) unsupported('expected one exported async function without overloads');
  const reader = new Reader(stream, index - 2);
  const { line } = reader.take('export');
  const modifier = reader.take('async');
  if (reader.take('function').line !== modifier.line) unsupported('newline after async');
  reader.take(symbol);
  reader.take('(');
  return { reader, line };
}
export function requireAsyncExport(source: string, symbol: string): void {
  exportHead(source, symbol);
}
function signature(source: string, symbol: string): Signature {
  const { reader, line } = exportHead(source, symbol);
  const parameter = reader.identifier().text;
  if (parameter === 'this') unsupported('explicit this parameters');
  reader.take(':');
  const input = reader.shape();
  if (reader.peek()?.text === ',') reader.take();
  reader.take(')');
  reader.take(':');
  reader.take('Promise');
  reader.take('<');
  const output = reader.shape();
  reader.take('>');
  reader.take('{');
  return { line, parameter, input, output };
}

function placeholderValue(detail: ExtractedType, variant: 'full' | 'minimal'): FixtureValue {
  switch (detail.kind) {
    case 'primitive':
      return detail.primitive === 'string' ? 'REVIEW_ME' : detail.primitive === 'number' ? 0 : false;
    case 'null':
      return null;
    case 'union':
      return detail.values[0] ?? 'REVIEW_ME';
    case 'nullable':
      return variant === 'minimal' ? null : placeholderValue(detail.inner, variant);
    case 'array':
      return [placeholderValue(detail.item, variant)];
    case 'object':
      return placeholderObject(detail.fields, variant);
  }
}

function fieldType(field: FieldEvidence): ExtractedType {
  if (field.detail) return field.detail;
  if (field.type === 'string' || field.type === 'number' || field.type === 'boolean') {
    return { kind: 'primitive', primitive: field.type };
  }
  return { kind: 'null' };
}

function placeholderObject(list: readonly FieldEvidence[], variant: 'full' | 'minimal'): Record<string, FixtureValue> {
  const requiredCount = list.filter(f => !f.optional).length;
  const out: Record<string, FixtureValue> = {};
  for (const field of list) {
    if (variant === 'minimal' && field.optional && requiredCount > 0) continue;
    out[field.name] = placeholderValue(fieldType(field), variant);
  }
  return out;
}

function hasVariantFields(list: readonly FieldEvidence[]): boolean {
  const requiredCount = list.filter(f => !f.optional).length;
  for (const field of list) {
    if (field.optional && requiredCount > 0) return true;
    const t = fieldType(field);
    if (t.kind === 'nullable') return true;
    if (t.kind === 'object' && hasVariantFields(t.fields)) return true;
    if (t.kind === 'array' && t.item.kind === 'object' && hasVariantFields(t.item.fields)) return true;
    if (t.kind === 'array' && t.item.kind === 'nullable') return true;
  }
  return false;
}

export function extract(ws: Workspace, args: Fields): Extraction {
  const request = fields(args, ['source', 'symbol', 'name']);
  const name = slug(request.name);
  const source = word(request.source, /^[A-Za-z0-9_@-][\w.@/-]{0,238}\.m?ts$/u, 'TypeScript source path');
  const symbol = word(request.symbol, /^[a-z][a-zA-Z0-9_]{0,62}$/u, 'function name');
  ws.path(source);
  const analysis = analyze(ws.root);
  if (!analysis.files.some(file => file.path === source)) {
    throw new Error('Source is absent, excluded or outside analysis limits');
  }
  const text = ws.read(source);
  const shape = signature(text, symbol);
  const needsVariant = hasVariantFields(shape.input.fields) || hasVariantFields(shape.output.fields);
  const fixtures = needsVariant
    ? [
        { input: placeholderObject(shape.input.fields, 'full'), output: placeholderObject(shape.output.fields, 'full') },
        { input: placeholderObject(shape.input.fields, 'minimal'), output: placeholderObject(shape.output.fields, 'minimal') },
      ]
    : [{ input: placeholderObject(shape.input.fields, 'full'), output: placeholderObject(shape.output.fields, 'full') }];
  const spec = validateSpec({ name, source, symbol, fixtures });
  const direct = analysis.edges.filter(edge => edge.kind === 'local' && edge.to === source && edge.from !== source);
  const imports = direct.slice(0, 100).map(edge => ({ file: edge.from, line: edge.line }));
  const consumers = [...new Set(imports.map(item => item.file))];
  return {
    ok: true, spec, ...definitions(spec),
    evidence: { source, sha256: digest(text), symbol, ...shape, imports },
    consumers, truncated: analysis.truncated || direct.length > imports.length,
    placeholders: true, requiresReview: true,
    review: 'Replace synthetic input and output placeholders with reviewed cases before planning. Check each module import for actual use of this function before adding consumers to the spec.',
  };
}
