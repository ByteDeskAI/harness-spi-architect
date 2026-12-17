import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, checkGovernance } from '../lib/analysis.mts';
import { execute } from '../lib/commands.mts';
import { parseJsPackage } from '../lib/analysis-js.mts';
import { Workspace } from '../lib/workspace.mts';
import { FixtureRepo } from './fixture-repo.mts';
import fs from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { inventory } from '../lib/analysis-scan.mts';
import { digest } from '../lib/workspace.mts';
import { extract } from '../lib/extract.mts';

test('the reference and violation ceilings preserve a failing gate and the rule reason', (t) => {
  const r = new FixtureRepo(t);
  for (let i = 0; i < 12; i++) r.put('caller' + i + '.ts', "import 'external';\n".repeat(960));
  const scan = analyze(r.root);
  assert.match(scan.warnings.join(' '), /Reference limit/);
  const rule = { from: '**', to: 'external', reason: 'forbidden' };
  assert.throws(
    () =>
      checkGovernance(
        scan,
        Array.from({ length: 129 }, () => rule)
      ),
    /128/
  );
  const report = execute('govern', { rules: [rule] }, new Workspace(r.root));
  assert.ok('violations' in report && report.truncated);
  assert.equal(report.violations.length, 1000);
  assert.equal(report.violations[0]?.reason, 'forbidden');
});
test('mixed package keys and unsupported import expressions never claim local targets', (t) => {
  const r = new FixtureRepo(t);
  for (const config of [{ name: 'bad name' }, { name: 'pkg', exports: { '.': './x.js', import: './y.js' } }])
    assert.throws(() => parseJsPackage('.', JSON.stringify(config)));
  assert.ok(parseJsPackage('.', JSON.stringify({ name: 'valid' })));
  r.put('package.json', { name: 'tools', exports: 'outside' });
  r.put(
    'main.ts',
    [
      "import 'tools'",
      "import 'https://sample.invalid'",
      "import '/root'",
      "import '..//x'",
      "const key='contains whitespace';",
    ].join('\n')
  );
  r.put('main.py', 'from . import x,\nimport y,\nimport ' + 'a'.repeat(201));
  r.put('main.go', 'package main\nimport "./peer"');
  r.put('src/lib.rs', 'use crate::tools;\npub fn entry() {}');
  r.put('src/tools.rs', '');
  const report = analyze(r.root);
  assert.ok(report.edges.some((e) => e.to === 'src/tools.rs' && e.kind === 'local'));
  assert.ok(!report.edges.some((e) => e.to.includes('://') || e.to === 'outside' || e.to.length > 200));
});
test('SwiftPM ambiguity, missing products and excessive unsupported imports stay visible', (t) => {
  const r = new FixtureRepo(t);
  r.put(
    'Package.swift',
    `import PackageDescription
 let package = Package(name:"App", dependencies:[
 .package(path:"A/Lib"), .package(path:"B/Lib"), .package(path:"Missing"), .package(path:"Good")],
 targets:[.target(name:"Core",dependencies:[.product(name:"None",package:"Missing"),.product(name:"None",package:"Good")]),
 .target(name:"Core",path:"Copy"),.target(name:"Shared",path:"Copy"),.testTarget(name:"Spec")])`
  );
  r.put(
    'Good/Package.swift',
    'let package = Package(name:"Good",products:[.library(name:"Multi",targets:["A","B"])],targets:[.target(name:"A"),.target(name:"B")])'
  );
  r.put('Tests/Spec/T.swift', 'import Core');
  for (let i = 0; i < 36; i++) r.put('Extra' + i + '.swift', 'import\n');
  const report = analyze(r.root);
  assert.match(report.warnings.join(' '), /Ambiguous/);
  assert.match(report.warnings.join(' '), /omitted/);
  assert.ok(report.truncated);
});
test('Go evidence discards incomplete receiver expressions, skipped plans and unbounded references', (t) => {
  const r = new FixtureRepo(t);
  r.put('capabilities.json', {
    spiVersion: '0.2',
    plugin: 'sample',
    version: '1.0.0',
    consumes: [{ contract: 'agent-messaging@1' }],
  });
  r.put(
    'caller.go',
    [
      'package sample',
      'const Mail = "agent-messaging@1"',
      'const Other = "ignored"',
      'var a = []string{"agent-messaging@1","agent-messaging@1"}',
      'InvokeSingleton[X](ctx(), c, Mail, "send")',
      'InvokeSingleton[X](',
      'ctx,',
      ...Array.from({ length: 10 }, () => ''),
      'c, Mail, "send")',
      'p := c.ResolveCandidates(Mail, makeOptions())',
      'p := c.ResolveCandidates(Mail, opts)',
      'invokeResolved[X](',
      '// skipped',
      'ctx, c, p, "send")',
      'p := ResolutionPlan{}',
      'invokeResolved[X](ctx, c, p, "send")',
    ].join('\n')
  );
  r.put('caller_test.go', 'package sample\n' + ('check[Mail];'.repeat(300) + '\n').repeat(6));
  const result = analyze(r.root);
  assert.ok(result.contractSites?.some((site) => site.kind === 'test'));
  assert.ok(!result.contractSites?.some((site) => site.symbol === 'send'));
});

test('protected target lookups reject replacement folders and regular files at a former directory path', (t) => {
  const r = new FixtureRepo(t);
  for (const dir of ['vendor', 'secrets']) r.put(dir + '/index.ts', '');
  const scan = inventory(r.root);
  for (const dir of ['vendor', 'secrets']) fs.renameSync(join(r.root, dir), join(r.root, dir + '-original'));
  r.put('vendor', 'moved');
  r.put('secrets/index.ts', 'replacement');
  for (const dir of ['vendor', 'secrets']) assert.equal(scan.targets.file(dir + '/index.ts'), undefined);
});

test('short reads and directory budget exhaustion cannot admit incomplete inventories', (t) => {
  const r = new FixtureRepo(t);
  r.put('index.ts', 'export const n=1;');
  const read = t.mock.method(fs, 'readSync', () => 0);
  syncBuiltinESMExports();
  try {
    const scan = inventory(r.root);
    assert.equal(scan.truncated, true);
    assert.equal(scan.sources.length, 0);
  } finally {
    read.mock.restore();
    syncBuiltinESMExports();
  }
  const entry = fs.readdirSync(r.root, { withFileTypes: true }).find((e) => e.name === 'index.ts');
  assert.ok(entry);
  const open = t.mock.method(fs, 'opendirSync', () => ({ readSync: () => entry, closeSync() {} }));
  syncBuiltinESMExports();
  try {
    assert.match(inventory(r.root).warnings.join(' '), /Directory traversal limit/);
  } finally {
    open.mock.restore();
    syncBuiltinESMExports();
  }
});

test('pinned source admission rechecks root and nested directories', (t) => {
  const r = new FixtureRepo(t);
  const path = 'src/secret.ts',
    text = 'export const n=1';
  r.put(path, text);
  const replacement = fs.statSync(join(r.root, path));
  const original = fs.lstatSync;
  for (const target of [r.root, join(r.root, 'src')]) {
    let calls = 0;
    const stat = t.mock.method(fs, 'lstatSync', (file: string) =>
      file === target && ++calls > (target === r.root ? 1 : 0) ? replacement : original(file)
    );
    syncBuiltinESMExports();
    try {
      const scan = inventory(r.root, { reviewedSources: [{ path, sha256: digest(text) }] });
      assert.equal(scan.sources.length, 0);
      assert.match(scan.warnings.join(' '), /Reviewed source/);
    } finally {
      stat.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test('extraction rejects truncated field declarations and excessive named type depth', (t) => {
  const r = new FixtureRepo(t);
  const args = { symbol: 'total', name: 'order', source: 'order.mts' };
  const signature = 'export async function total(input: Order): Promise<{total:number}> {return {total:1}}';
  for (const [body, reason] of [
    ['interface Order { n:', /unbalanced delimiters/],
    [
      'interface Order { n: T0 }' +
        Array.from({ length: 10 }, (_, i) => 'interface T' + i + ' { n:T' + (i + 1) + ' }').join('\n'),
      /nesting/,
    ],
  ] as const) {
    r.put(args.source, signature + '\n' + body);
    assert.throws(() => extract(new Workspace(r.root), args), reason);
  }
});

test('unqualified SwiftPM products cannot assume a missing or remote dependency is local', (t) => {
  const r = new FixtureRepo(t);
  r.put(
    'Package.swift',
    `let package = Package(name:"Main",dependencies:[
.package(path:"Other"),.package(url:"https://example.invalid/Remote.git",from:"1.0.0")],
targets:[.target(name:"Core",dependencies:["Unknown"]),.plugin(name:"Tools",capability:.buildTool())])`
  );
  r.put('Other/Package.swift', 'let package = Package(name:"Other",targets:[.target(name:"Lib")])');
  r.put('Plugins/Tools/main.swift', 'import Foundation');
  r.put('Sources/Core/a.swift', 'import Unknown');
  const result = analyze(r.root);
  assert.ok(
    result.edges.some((e) => e.kind === 'unresolved' && e.from === 'Package.swift'),
    JSON.stringify(result.edges)
  );
});

test('a changed root and an oversized protected directory cannot confirm import targets', (t) => {
  const r = new FixtureRepo(t);
  r.put('vendor/index.ts', '');
  const first = inventory(r.root);
  const moved = fs.statSync(join(r.root, 'vendor/index.ts'));
  const stat = t.mock.method(fs, 'lstatSync', () => moved);
  syncBuiltinESMExports();
  try {
    assert.equal(first.targets.file('vendor/index.ts'), undefined);
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
  }
  const second = inventory(r.root);
  const entry = fs.readdirSync(join(r.root, 'vendor'), { withFileTypes: true })[0];
  assert.ok(entry);
  const open = t.mock.method(fs, 'opendirSync', () => ({ readSync: () => entry, closeSync() {} }));
  syncBuiltinESMExports();
  try {
    assert.equal(second.targets.file('vendor/index.ts'), undefined);
  } finally {
    open.mock.restore();
    syncBuiltinESMExports();
  }
});
