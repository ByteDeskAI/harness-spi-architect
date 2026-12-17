import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyze } from '../lib/analysis.mts';
import { swiftImports, swiftTokens } from '../lib/swift-syntax.mts';

test('Swift analysis retains file and import lines for conditional, attributed and scoped declarations', t => {
  const root = mkdtempSync(join(tmpdir(), 'swift-imports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'main.swift'), [
    '#if canImport(Platform)',
    '  @preconcurrency public import struct Platform.View',
    '#elseif DEBUG',
    '  @_spi(Testing) @testable import DebugKit; import enum Core.Status',
    '#else',
    '  @_exported import',
    '    Fallback',
    '#endif',
  ].join('\r\n'));
  const result = analyze(root);
  assert.deepEqual(result.edges.map(edge => [edge.from, edge.line, edge.to]), [
    ['main.swift', 2, 'Platform'], ['main.swift', 4, 'DebugKit'],
    ['main.swift', 4, 'Core'], ['main.swift', 6, 'Fallback'],
  ]);
});

function imports(text: string, warnings = new Set<string>()): string[] {
  return [...swiftImports(swiftTokens(text, warnings), warnings)].map(ref => ref.specifier);
}

test('SwiftPM tokens separate static literals and punctuation from dynamic values', () => {
  const warnings = new Set<string>();
  const text = [
    '#if canImport(Core)',
    '.target(name: #"Client"#, dependencies: ["Core", "\\(module)", "a\\"b"])',
    '#endif',
  ].join('\r');
  assert.deepEqual(swiftTokens(text, warnings).map(t => [t.line, t.kind, t.value]), [
    [1, 'symbol', '#'], [1, 'identifier', 'if'], [1, 'identifier', 'canImport'],
    [1, 'symbol', '('], [1, 'identifier', 'Core'], [1, 'symbol', ')'],
    [2, 'symbol', '.'], [2, 'identifier', 'target'], [2, 'symbol', '('],
    [2, 'identifier', 'name'], [2, 'symbol', ':'], [2, 'string', 'Client'],
    [2, 'symbol', ','], [2, 'identifier', 'dependencies'], [2, 'symbol', ':'],
    [2, 'symbol', '['], [2, 'string', 'Core'], [2, 'symbol', ','],
    [2, 'opaque', ''], [2, 'symbol', ','], [2, 'opaque', ''],
    [2, 'symbol', ']'], [2, 'symbol', ')'],
    [3, 'symbol', '#'], [3, 'identifier', 'endif'],
  ]);
  assert.deepEqual([...warnings], []);
});

test('Swift declarations allow access modifiers, attributes, scopes and escaped names', () => {
  const warnings = new Set<string>();
  const text = [
    '@_implementationOnly import Support; package import Database.Driver',
    '@_spi(Extras) import func Utility.transform',
    'import /* gap */ protocol',
    '  `class`.Interface',
    'internal import `import`',
    'private import Café',
    'fileprivate import typealias API.Value',
    'import class UI.Window; import let Constants.limit; import var Mutable.count',
    'import module_name',
  ].join('\n');
  assert.deepEqual(imports(text, warnings), [
    'Support', 'Database', 'Utility', 'class', 'import', 'Café', 'API', 'UI', 'Constants', 'Mutable', 'module_name',
  ]);
  assert.deepEqual([...warnings], []);
});

test('Swift comments, literals, nested interpolation, and escaped keywords cannot introduce imports', () => {
  const warnings = new Set<string>();
  const text = [
    '// import Hidden',
    '/* import A /* import B */',
    '   import C */ import Visible',
    '"."',
    'let simple = "import"',
    'func `import`() {}',
    'let text = "prefix \\(describe("import Hidden", /* ) */ fn())) suffix"',
    'let raw = ##"a "import Hidden" \\##(foo("import Hidden"))"##',
    'let longText = """',
    'import Hidden',
    '"""',
    'let rawText = #"""',
    '"""',
    'import Hidden',
    '"""#',
    'let pattern = #/',
    'import Hidden',
    '/#',
    'let plain = /import Hidden/',
    'let escaped = /\\(import Hidden/',
    'let ratio = numerator / divisor',
    'let divide = (/)',
    'object.import()',
    'import Actual // import D',
  ].join('\n');
  assert.deepEqual(imports(text, warnings), ['Visible', 'Actual']);
  assert.deepEqual([...warnings], []);
});

test('unsupported Swift imports fail closed without echoing source and retain subsequent evidence', () => {
  for (const start of [
    'import', 'import .Missing', 'import "private-value"', 'import dynamic()',
    'import struct Name', 'import X.', 'import X\n.', 'import X..member', 'import X as Y',
    'import 9invalid', 'import ' + 'a'.repeat(201),
  ]) {
    const warnings = new Set<string>();
    assert.deepEqual(imports(start + '\nimport OK', warnings), ['OK']);
    assert.match([...warnings].join(' '), /Unsupported Swift import/u);
    assert.doesNotMatch([...warnings].join(' '), /private-value/u);
  }
});

test('invalid runs of raw delimiters are skipped together and later evidence is retained', () => {
  const warnings = new Set<string>();
  assert.deepEqual(imports('#'.repeat(8_000) + '\nimport Later', warnings), ['Later']);
  assert.match([...warnings].join(' '), /Swift delimiter/u);
});

test('unfinished Swift lexical regions and resource limits cannot produce clean evidence', () => {
  for (const start of [
    '/* /* */', '"""', 'let s = "open', 'let s = "test \\(', 'let re = #/',
    '"\\('.repeat(100), ';'.repeat(100_000),
  ]) {
    const warnings = new Set<string>();
    assert.deepEqual(imports('import First\n' + start + '\nimport Hidden', warnings), ['First']);
    assert.match([...warnings].join(' '), /Swift/u);
  }
});
