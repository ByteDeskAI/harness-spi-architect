import type { Reference } from './analysis-languages.mts';

export interface SwiftToken {
  readonly value: string;
  readonly line: number;
  readonly kind: 'identifier' | 'string' | 'symbol' | 'opaque';
}

const tokenLimit = 65_536;
const regexPrefixes = new Set(['', '=', '(', '[', ',', ':', 'return']);

// One pass for both SwiftPM and imports. Never treat the inside of a comment,
// string, regex or interpolation as a declaration. Preserve literal arguments
// only when their value needs no decoding or evaluation.
export function swiftTokens(text: string, warnings: Set<string>): readonly SwiftToken[] {
  const source = text.replace(/\r\n?/gu, '\n');
  const tokens: SwiftToken[] = [];
  const identifier = /[\p{ID_Start}_]\p{ID_Continue}*|`[\p{ID_Start}_]\p{ID_Continue}*`/uy;
  // Consume stray # runs together so a missing quote never causes quadratic retries.
  const opening = /(#*)("""|"|\/)|#+/uy;
  let cursor = 0;
  let line = 1;

  function advance(): void {
    if (source[cursor++] === '\n') line++;
  }

  function blockComment(): void {
    cursor += 2;
    let nested = 1;
    while (nested && cursor < source.length) {
      if (source.startsWith('/*', cursor)) { cursor += 2; nested++; }
      else if (source.startsWith('*/', cursor)) { cursor += 2; nested--; }
      else advance();
    }
    if (nested) warnings.add('Incomplete Swift block comment');
  }

  function literal(hashes: string, quote: string, depth: number): string | undefined {
    const end = quote + hashes;
    const escape = '\\' + hashes;
    cursor += end.length;
    const begin = cursor;
    let plain = quote === '"';
    while (cursor < source.length) {
      if (source.startsWith(end, cursor)) {
        const value = plain ? source.slice(begin, cursor) : undefined;
        cursor += end.length;
        return value;
      }
      if (source.startsWith(escape, cursor)) {
        plain = false;
        cursor += escape.length;
        if (quote !== '/' && source[cursor] === '(') {
          cursor++;
          scan(depth + 1);
        } else advance();
      } else if (source[cursor] === '\n' && (quote === '"' || (quote === '/' && !hashes))) break;
      else advance();
    }
    warnings.add('Incomplete Swift literal');
    cursor = source.length;
    return undefined;
  }

  function scan(depth: number): void {
    let parentheses = 1;
    let previous = '';
    while (cursor < source.length) {
      if (depth > 32 || tokens.length >= tokenLimit) {
        warnings.add('Swift token or nesting limit reached');
        cursor = source.length;
        return;
      }
      const char = source.charAt(cursor);
      if (/\s/u.test(char)) { advance(); continue; }
      if (source.startsWith('//', cursor)) {
        while (cursor < source.length && source[cursor] !== '\n') cursor++;
        continue;
      }
      if (source.startsWith('/*', cursor)) { blockComment(); continue; }
      if (depth && char === '(') parentheses++;
      if (depth && char === ')' && --parentheses === 0) { cursor++; return; }
      const start = line;
      identifier.lastIndex = opening.lastIndex = cursor;
      const name = identifier.exec(source)?.[0];
      const delimiter = opening.exec(source);
      let kind: SwiftToken['kind'];
      let value: string;
      if (name) {
        kind = 'identifier';
        value = name;
        cursor += name.length;
      } else if (delimiter?.[2] && (delimiter[0] !== '/'
        || (regexPrefixes.has(previous) && !/[\s)\]]/u.test(source[cursor + 1] ?? ' ')))) {
        const plain = literal(delimiter[1] ?? '', delimiter[2], depth);
        kind = plain === undefined ? 'opaque' : 'string';
        value = plain ?? '';
      } else if (delimiter && delimiter[0].length > 1) {
        warnings.add('Unsupported Swift delimiter');
        cursor += delimiter[0].length;
        kind = 'opaque';
        value = '';
      } else {
        kind = 'symbol';
        value = char;
        cursor++;
      }
      if (!depth) tokens.push({ kind, value, line: start });
      previous = kind === 'string' || kind === 'opaque' ? '"' : value;
    }
    if (depth) warnings.add('Incomplete Swift interpolation');
  }
  scan(0);
  return tokens;
}

const scopes = new Set(['typealias', 'struct', 'class', 'enum', 'protocol', 'var', 'let', 'func', 'actor', 'macro']);
function moduleName(token: SwiftToken | undefined): string | undefined {
  if (token?.kind !== 'identifier' || token.value === 'import') return undefined;
  const name = token.value.startsWith('`') ? token.value.slice(1, -1) : token.value;
  return name.length <= 200 ? name : undefined;
}

// A conditional import is direct evidence in every configuration where its
// branch is active. Scan all branches without trying to evaluate #if.
export function* swiftImports(tokens: readonly SwiftToken[], warnings: Set<string>): Generator<Reference> {
  for (const [index, keyword] of tokens.entries()) {
    if (keyword.kind !== 'identifier' || keyword.value !== 'import') continue;
    const prior = tokens[index - 1];
    if (prior?.kind === 'symbol' && prior.value === '.' && prior.line === keyword.line) continue;
    let cursor = index + 1;
    const first = tokens[cursor];
    const scoped = first?.kind === 'identifier' && scopes.has(first.value);
    if (scoped) cursor++;
    const root = cursor;
    const specifier = moduleName(tokens[cursor]);
    while (tokens[cursor + 1]?.kind === 'symbol' && tokens[cursor + 1]?.value === '.' && moduleName(tokens[cursor + 2])) {
      cursor += 2;
    }
    const next = tokens[cursor + 1];
    const ended = !next || (next.kind === 'symbol' && next.value === ';')
      || (next.line !== tokens[cursor]?.line && !(next.kind === 'symbol' && next.value === '.'));
    if (!specifier || !ended || (scoped && cursor === root)) {
      warnings.add('Unsupported Swift import syntax skipped');
      continue;
    }
    yield { specifier, line: keyword.line, call: false };
  }
}
