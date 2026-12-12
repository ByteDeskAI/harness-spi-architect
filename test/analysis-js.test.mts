import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyze, checkGovernance } from '../lib/analysis.mts';
import { inventory } from '../lib/analysis-scan.mts';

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
  assert.equal(report.truncated, false);
  for (const to of ['@team/app/lib', 'src/lib.ts']) {
    const result = checkGovernance(report, [{ from: 'test/**', to }]);
    assert.deepEqual(result.violations.map(edge => edge.line), [4]);
  }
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
