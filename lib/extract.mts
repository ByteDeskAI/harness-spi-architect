// Deliberately narrow declaration reader. Target files are never imported,
// transpiled or executed. Shapes are proposals for review, not inferred behavior.
import { analyze } from './analysis.mts';
import { definitions, slug, validateSpec, type Definitions, type Spec } from './blueprint.mts';
import { digest, fields, word, type Fields, type Workspace } from './workspace.mts';

type Primitive = 'boolean' | 'number' | 'string';
interface FieldEvidence {
  readonly name: string;
  readonly type: Primitive;
  readonly line: number;
}
interface ShapeEvidence {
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

interface Token { readonly text: string; readonly line: number; readonly depth: number }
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
      out.push({ text: '<literal>', depth: stack.length, line });
      let end = scan.lastIndex;
      for (; end < text.length && text[end] !== item; end++) {
        if (text[end] === '\\') end++;
        else if (item.charCodeAt(0) === 96 && text[end] === '$' && text[end + 1] === '{') {
          unsupported('interpolated templates require manual review');
        }
        if (text[end] === '\n') line++;
      }
      if (end >= text.length) unsupported('unclosed string');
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

  peek(): Token | undefined { return this.#tokens[this.#index]; }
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

  shape(): ShapeEvidence {
    const line = this.peek()?.line;
    if (line && this.peek()?.text === '{') return { kind: 'inline', line, fields: this.properties() };
    const name = this.identifier().text;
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
    const properties = declaration.properties();
    const after = declaration.peek();
    if (kind === 'type' && after && ![';', 'interface', 'type', 'export', 'import', 'function', 'const', 'let', 'async', 'class'].includes(after.text)) {
      unsupported('compound type aliases');
    }
    return { kind, name, line: keyword.line, fields: properties };
  }

  private properties(): FieldEvidence[] {
    this.take('{');
    const properties: FieldEvidence[] = [];
    const seen = new Set<string>();
    while (this.peek()?.text !== '}') {
      if (this.peek()?.text === 'readonly') this.take();
      const key = this.identifier();
      if (seen.has(key.text)) unsupported('duplicate property');
      if (seen.size >= 128) unsupported('more than 128 properties');
      seen.add(key.text);
      this.take(':');
      const { text, line } = this.take();
      if (text !== 'string' && text !== 'number' && text !== 'boolean') unsupported('only string, number and boolean fields are supported');
      properties.push({ name: key.text, type: text, line: key.line });
      const delimiter = this.peek();
      if (delimiter?.text === ';' || delimiter?.text === ',') this.take();
      else if (delimiter?.text !== '}' && delimiter?.line === line) unsupported('expected a field separator');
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
  const {reader,line}=exportHead(source,symbol);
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

function placeholder(shape: ShapeEvidence): Fields {
  return Object.fromEntries(shape.fields.map(field =>
    [field.name, field.type === 'string' ? 'REVIEW_ME' : field.type === 'number' ? 0 : false]));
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
  const spec = validateSpec({
    name, source, symbol,
    fixtures: [{ input: placeholder(shape.input), output: placeholder(shape.output) }],
  });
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
