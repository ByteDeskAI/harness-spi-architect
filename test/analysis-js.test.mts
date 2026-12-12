import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyze, checkGovernance } from '../lib/analysis.mts';
import { inventory } from '../lib/analysis-scan.mts';
import { references } from '../lib/analysis-languages.mts';

interface Fixture {
  readonly root: string;
  write(file: string, text: string): void;
}

function project(t: TestContext): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'architect-js-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(file, text) {
      const target = join(root, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    },
  };
}

test('resolves literal self exports by condition, retaining the original import and file evidence', t => {
  const { root, write } = project(t);
  write('package.json', JSON.stringify({
    name: '@team/app', exports: {
      '.': { types: './src/types.ts', import: './src/main.mjs', require: './src/main.cjs' },
      './lib': { default: './src/lib.ts' },
      './extra': './src/extra.ts',
    },
  }));
  for (const file of ['types.ts', 'main.mjs', 'main.cjs', 'lib.ts', 'extra.ts']) write('src/' + file, '');
  write('test/sdk.ts', [
    'import type { Item } from "@team/app";',
    'const api = await import("@team/app");',
    'const legacy = require("@team/app");',
    'export * from "@team/app/lib";',
    'import "@team/app/extra";',
    'import "@team/application";',
    'import { h } from "preact";',
    'import "preact/hooks";',
    'import "@preact/signals";',
  ].join('\n'));
  const report = analyze(root);
  assert.deepEqual(report.frameworks, ['Preact']);
  assert.deepEqual(report.edges.filter(edge => edge.kind === 'local').map(edge => [edge.line, edge.to, edge.specifier]), [
    [1, 'src/types.ts', '@team/app'], [2, 'src/main.mjs', '@team/app'], [3, 'src/main.cjs', '@team/app'],
    [4, 'src/lib.ts', '@team/app/lib'], [5, 'src/extra.ts', '@team/app/extra'],
  ]);
  assert.equal(report.edges[5]?.kind, 'external');
  assert.deepEqual(report.edges.filter(edge => edge.typeOnly).map(edge => edge.line), [1]);
  assert.deepEqual(report.edges.filter(edge => edge.dynamic).map(edge => edge.line), [2]);
  assert.equal(report.truncated, false);
  for (const to of ['@team/app/lib', 'src/lib.ts']) {
    const result = checkGovernance(report, [{ from: 'test/**', to }]);
    assert.deepEqual(result.violations.map(edge => edge.line), [4]);
  }
});

test('explicit TypeScript type imports and exports stay distinct from runtime and mixed imports', t => {
  const { root, write } = project(t);
  write('models.ts', 'export interface Item {}');
  write('consumer.ts', [
    'import type { Item } from "./models";',
    'export type * from "./models";',
    'import type {',
    '  Shape,',
    '} from "external";',
    'import { type Item, useItem } from "./models";',
    'import type from "./models";',
    'export type Alias = Item;',
    'import "./models";',
    'import { useItem } from "./models"; export type { Item } from "./models";',
  ].join('\n'));
  const report = analyze(root);
  assert.deepEqual(report.edges.filter(edge => edge.typeOnly).map(edge => edge.line), [1, 2, 5, 10]);
  assert.deepEqual(report.edges.filter(edge => !('typeOnly' in edge)).map(edge => edge.line), [6, 7, 9, 10]);
  assert.ok(report.edges.every(edge => !edge.dynamic));
  assert.equal(checkGovernance(report, [{ from: 'consumer.ts', to: 'models.ts' }]).violations[0]?.typeOnly, true);
});

test('inline TypeScript import expressions choose type exports without treating runtime typeof as type-only', t => {
  const { root, write } = project(t);
  write('package.json', JSON.stringify({ name: 'demo', exports: { types: './types.ts', import: './runtime.js' } }));
  write('types.ts', 'export interface X {}');
  write('runtime.js', 'export const value = 1;');
  write('m.ts', 'export interface X {}');
  write('client.ts', [
    'loader<typeof import("node:child_process")>();',
    'type X = import("./m").X;',
    'type Local = import("demo").X;',
    'loader<typeof import("demo")>();',
    'const x = typeof import("demo");',
  ].join('\n'));
  write('client.js', 'const x = typeof import("demo");');
  const result = analyze(root);
  assert.deepEqual(result.edges.map(edge => [edge.from, edge.line, edge.to, edge.typeOnly, edge.dynamic]), [
    ['client.js', 1, 'runtime.js', undefined, true],
    ['client.ts', 1, 'node:child_process', true, undefined],
    ['client.ts', 2, 'm.ts', true, undefined],
    ['client.ts', 3, 'types.ts', true, undefined],
    ['client.ts', 4, 'types.ts', true, undefined],
    ['client.ts', 5, 'runtime.js', undefined, true],
  ]);
  const rule = checkGovernance(result, [{ from: 'client.ts', to: 'demo' }]);
  assert.deepEqual(rule.violations.map(edge => edge.line), [3, 4, 5]);
  assert.equal(checkGovernance(result, [{ from: 'client.ts', to: 'node:child_process' }]).violations[0]?.typeOnly, true);
});

test('static asset imports accept only known modifiers and preserve scan exclusions without exposing queries', t => {
  const { root, write } = project(t);
  write('app.js', [
    'import font from "@example/ui/font.txt?url&no-inline";',
    'import logo from "./brand.svg?url";',
    'import data from "./credentials.txt?raw";',
    'import unsafe from "./ignored.svg?url&mode=private-value";',
    'import unknown from "unknown/icon.svg?unrecognized";',
  ].join('\n'));
  write('entry.ts', [
    'import svg from "icons/flag.svg?url";',
    'import readme from "./notes.txt?raw";',
    'import picture from "./picture.svg?url&no-inline";',
    'import secret from "./secrets/icon.svg?url";',
    'import ignored from "./ignored.txt?raw=private-value";',
  ].join('\n'));
  const result = analyze(root);
  assert.deepEqual(result.edges.map(edge => [edge.line, edge.to, edge.kind, edge.resolutionReason]), [
    [1, '@example/ui/font.txt', 'external', undefined],
    [2, './brand.svg', 'unresolved', 'unsupported'],
    [3, './credentials.txt', 'unresolved', 'excluded'],
    [1, 'icons/flag.svg', 'external', undefined],
    [2, './notes.txt', 'unresolved', 'unsupported'],
    [3, './picture.svg', 'unresolved', 'unsupported'],
    [4, './secrets/icon.svg', 'unresolved', 'excluded'],
  ]);
  assert.equal(checkGovernance(result, [{ from: 'app.js', to: '@example/ui/font.txt' }]).violations[0]?.line, 1);
  assert.doesNotMatch(JSON.stringify(result), /private-value|unrecognized|ignored\.|\?(?:url|raw)/u);
});

test('literal dynamic imports retain cycles and line evidence without changing static edge shapes', t => {
  const { root, write } = project(t);
  write('a.ts', [
    'export * from "./b";',
    'const local = require("./b");',
    'const optional = await import ( /* loader */ "./b" );',
    'const remote = import("other", { with: { type: "json" } });',
    'const missing = import("./lost");',
    'const computed = import("./prefix" + id);',
    'const note = "import(\'decoy\')";',
    'adapter.import("not-a-module");',
    '/* await import("comment") */',
  ].join('\n'));
  write('b.ts', 'export const load = () => import("./a");');
  const report = analyze(root);
  assert.deepEqual(report.cycles, [['a.ts', 'b.ts']]);
  assert.equal(report.cycleReviews[0]?.containsStaticCycle, false);
  assert.deepEqual(report.cycleReviews[0]?.dynamicImports.map(item => item.line), [3, 1]);
  assert.ok(report.diagrams.dependencies.includes('-->|dynamic|'));
  assert.deepEqual(report.edges.map(edge => [edge.to, edge.line, edge.dynamic]), [
    ['b.ts', 1, undefined], ['b.ts', 2, undefined], ['b.ts', 3, true],
    ['other', 4, true], ['./lost', 5, true], ['a.ts', 1, true],
  ]);
  assert.ok(report.edges.every(edge => !('dynamic' in edge) || edge.dynamic === true));
  assert.equal(checkGovernance(report, [{ from: 'b.ts', to: 'a.ts' }]).violations[0]?.dynamic, true);
});

test('process call sites are distinct from imports without retaining argument values', t => {
  const { root, write } = project(t);
  write('child.mjs', 'import { spawn } from "node:child_process";\nspawn("private-command", ["hidden"]);');
  write('main.go', 'package main\nimport "os/exec"\nfunc run() { exec.CommandContext(ctx, "hidden") }');
  const report = analyze(root);
  assert.deepEqual(report.processCalls, [
    { file: 'child.mjs', line: 2, symbol: 'spawn' },
    { file: 'main.go', line: 3, symbol: 'exec.CommandContext' },
  ]);
  assert.doesNotMatch(JSON.stringify(report), /private-command|hidden/u);
});

test('the line observer sees safe contract literals and preserves original line numbers', () => {
  const lines = [
    '/* hidden contract "decoy@1" */',
    '',
    'const name = "example@1" // hidden annotation',
    'const note = "hidden phrase!"',
    'const alias = `@example/demo@0.1`',
  ];
  const clean = new Map<number, string>();
  const source = { path: 'defs.go', language: 'Go', text: lines.join('\n') };
  const refs = [...references(source, lines, new Set(), (line, number) => clean.set(number, line))];
  assert.deepEqual(refs, []);
  assert.equal(clean.get(3)?.trim(), 'const name = "example@1"');
  assert.equal(clean.get(5), 'const alias = "@example/demo@0.1"');
  assert.doesNotMatch([...clean.values()].join('\n'), /hidden|decoy/u);
});

test('the nearest package interrupts inherited self references even if anonymous or malformed', t => {
  const { root, write } = project(t);
  write('package.json', '{"name":"demo","exports":"./outer.js"}');
  write('outer.js', '');
  write('nested/package.json', '{"name":"demo","exports":{"import":"./local.js"}}');
  write('nested/local.js', '');
  write('anonymous/package.json', '{}');
  write('invalid/package.json', '{');
  for (const folder of ['nested', 'anonymous', 'invalid']) write(folder + '/src/app.ts', 'import "demo";');
  const result = analyze(root);
  assert.deepEqual(result.edges.map(edge => edge.to), ['demo', 'demo', 'nested/local.js']);
  assert.ok(result.warnings.some(message => message.includes('package.json')));
});

test('self exports never escape the package or open targets excluded by the scanner', t => {
  const { root, write } = project(t);
  write('outside.js', '');
  write('lib/secrets.js', '');
  write('lib/package.json', JSON.stringify({
    name: 'demo', exports: {
      '.': './../outside.js', './encoded': './%2e%2e/outside.js', './unsafe': './secrets.js',
      './other': './missing.js', './*': './index.js', './array': ['./outside.js'],
    },
  }));
  write('lib/index.js', ['demo', 'demo/encoded', 'demo/unsafe', 'demo/other', 'demo/unknown', 'demo/array']
    .map(name => 'import "' + name + '";').join('\n'));
  const result = analyze(root);
  assert.ok(result.edges.every(edge => edge.kind === 'unresolved' && edge.specifier === edge.to));
  assert.equal(checkGovernance(result, []).ok, false);
  assert.deepEqual(result.edges.map(edge => edge.resolutionReason),
    ['unsupported', 'unsupported', 'excluded', 'missing', 'unsupported', 'unsupported']);
});

test('classifies exclusions and unsupported artifacts without reading their contents', t => {
  const { root, write } = project(t);
  write('go.mod', 'module example.org/demo');
  write('api.go', 'package api\nimport "example.org/demo/internal/secrets"');
  write('src/api.ts', ['../vendor/sdk.mjs', './credentials.ts', './site.css', './config.json', './unknown']
    .map(name => 'import "' + name + '";').join('\n'));
  const report = analyze(root);
  assert.deepEqual(report.edges.map(edge => edge.resolutionReason),
    ['excluded', 'excluded', 'excluded', 'unsupported', 'unsupported', 'missing']);
});

test('only the root capabilities file enters the bounded metadata inventory', t => {
  const { root, write } = project(t);
  write('child/capabilities.json', '{"name":"child"}');
  assert.equal(inventory(root).capabilitiesText, undefined);
  write('capabilities.json', '{"name":"root"}');
  assert.equal(inventory(root).capabilitiesText, '{"name":"root"}');
  assert.equal(inventory(root).sources.length, 0);
});

test('ignored, linked and oversized manifests cannot supply package or contract data', t => {
  for (const mode of ['ignored', 'symlink', 'hardlink', 'oversized']) {
    const { root, write } = project(t);
    const outside = project(t);
    if (mode === 'ignored') write('.gitignore', '*.json\n');
    for (const file of ['package.json', 'capabilities.json']) {
      const value = '{"name":"demo","exports":"./index.js"}';
      outside.write(file, value);
      if (mode === 'symlink') symlinkSync(join(outside.root, file), join(root, file));
      else if (mode === 'hardlink') linkSync(join(outside.root, file), join(root, file));
      else write(file, value + (mode === 'oversized' ? ' '.repeat(400 * 1024) : ''));
    }
    write('index.js', 'import "demo";');
    const data = inventory(root);
    assert.equal(data.capabilitiesText, undefined);
    assert.equal(data.sources[0]?.jsPackage, undefined);
    assert.equal(data.truncated, true);
    for (const file of ['package.json', 'capabilities.json']) {
      assert.ok(data.warnings.some(message => message.includes(file)));
    }
  }
});
