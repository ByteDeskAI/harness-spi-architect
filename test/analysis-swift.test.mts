import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyze, checkGovernance } from '../lib/analysis.mts';
import { processLine } from '../lib/mcp.mts';
import { object, type Fields } from '../lib/workspace.mts';
import { dependencyGraph, isSnapshot } from '../studio/model.ts';

interface Fixture { readonly root: string; write(path: string, text: string): void }
function project(t: TestContext): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'architect-swift-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, write(path, text) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  } };
}
const plugin = 'Sources/Plugin/Plugin.swift';
const manifest = 'Package.swift';
function packageText(targets: string): string {
  return 'import PackageDescription\nlet package = Package(name: "Sample", targets: [' + targets + '])';
}

test('CLI and inspect MCP enforce Swift imports with identical file coverage and map evidence', async t => {
  const { root, write } = project(t);
  write(manifest, packageText('.target(name: "Plugin")'));
  write(plugin, 'import ExampleContracts\nimport ExampleKernel\n');
  const cases: readonly { command: string; args: Fields; status: number }[] = [
    { command: 'analyze', args: {}, status: 0 },
    { command: 'map', args: {}, status: 0 },
    { command: 'assess', args: {}, status: 0 },
    { command: 'govern', args: { rules: [{ from: 'Sources/**', to: 'ExampleKernel' }] }, status: 1 },
  ];
  for (const { command, args, status } of cases) {
    const cli = spawnSync(process.execPath, [join(import.meta.dirname, '../scripts/architect.mts'), command,
      '--root', root, '--json', JSON.stringify(args)], { encoding: 'utf8', timeout: 15000 });
    assert.equal(cli.status, status, cli.stdout + cli.stderr);
    const result: unknown = JSON.parse(cli.stdout);
    assert.ok(object(result));
    const reply = await processLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'architect_' + command, arguments: args } }), { root, access: 'inspect', reviewedSources: [] });
    assert.ok(object(reply?.result));
    assert.deepEqual(reply.result.structuredContent, result);
    assert.equal(result.truncated, false);
    if (command === 'analyze') {
      assert.ok(isSnapshot(result));
      assert.deepEqual(result.files.map(file => [file.path, file.language, file.lines]), [[manifest, 'Swift', 2], [plugin, 'Swift', 2]]);
      assert.deepEqual(result.edges.map(e => [e.kind, e.to, e.line]), [
        ['external', 'PackageDescription', 1], ['external', 'ExampleContracts', 1], ['external', 'ExampleKernel', 2],
      ]);
    } else if (command === 'map') assert.match(String(result.dependencies), /ExampleKernel/u);
    else if (command === 'assess') assert.equal(result.fileCount, 2);
    else assert.ok(result.ok === false && Array.isArray(result.violations) && result.violations.length === 1);
  }
  assert.equal(existsSync(join(root, '.harness-spi')), false);
});

test('SwiftPM resolves scoped imports and declared target edges without counting fictitious source files', t => {
  const { root, write } = project(t);
  write(manifest, [
    'import PackageDescription',
    'let package = Package(name: "Sample",',
    '  dependencies: [.package(url: "https://example.invalid/team/widgets.git", from: "2.1.0")],',
    '  targets: [',
    '    .executableTarget(name: "Plugin", dependencies: [',
    '      "Core", .target(name: "Util"), .product(name: "Gadgets", package: "widgets")]),',
    '    .target(name: "Core", path: "Modules/Shared"), .target(name: "Util"),',
    '    .testTarget(name: "CoreTests", dependencies: [.byName(name: "Core")])])',
  ].join('\n'));
  write(plugin, '#if canImport(Core)\r\n@testable import struct Core.Item\r\n#else\r\nimport Gadgets\r\n#endif\r\n');
  write('Sources/Plugin/Sub/More.swift', 'import Core');
  write('Modules/Shared/Sub/Item.swift', 'import Plugin');
  write('Tests/CoreTests/Test.swift', '@_spi(Test) import Core');
  write('Sources/Util/Utils.swift', 'import Foundation');
  write('other.py', 'import os');
  write('.build/checkouts/Other/Foreign.swift', 'import NotOurs');
  write('.swiftpm/config/Settings.swift', 'import NotOurs');
  const report = analyze(root);
  assert.deepEqual(report, analyze(root));
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(report.languages, ['Python', 'Swift']);
  assert.equal(report.files.length, 7);
  assert.equal(report.files.find(f => f.path === plugin)?.lines, 5);
  assert.deepEqual(report.files.find(f => f.path === plugin)?.swiftTarget, { name: 'Plugin', path: 'Sources/Plugin' });
  assert.equal(report.files.find(f => f.path === manifest)?.swiftPackage, 'Sample');
  assert.deepEqual(report.edges.filter(e => e.from === manifest).map(e => [e.line, e.kind, e.to]), [
    [1, 'external', 'PackageDescription'], [3, 'external', 'widgets'], [6, 'local', 'Modules/Shared'],
    [6, 'local', 'Sources/Util'], [6, 'external', 'Gadgets'], [8, 'local', 'Modules/Shared'],
  ]);
  assert.deepEqual(report.cycles, [['Modules/Shared', 'Sources/Plugin']]);
  assert.match(report.diagrams.dependencies, /Sources\/Plugin/u);
  assert.doesNotMatch(JSON.stringify(report), /NotOurs|example.invalid/u);
  const file = checkGovernance(report, [{ from: plugin, to: 'Core' }]);
  assert.deepEqual(file.violations.map(e => [e.from, e.line, e.to]), [[plugin, 2, 'Modules/Shared']]);
  assert.deepEqual(checkGovernance(report, [{ from: manifest, to: 'widgets' }]).violations.map(e => [e.line, e.to]),
    [[3, 'widgets'], [6, 'Gadgets']]);
  assert.equal(checkGovernance(report, [{ from: 'Sources/Plugin/**', to: 'Modules/Shared/**' }]).violations.length, 3);
  assert.equal(checkGovernance(report, [{ from: 'Plugin', to: 'Util' }]).violations.length, 1);
  assert.equal(checkGovernance(report, [{ from: 'Tests/**', to: 'Other' }]).ok, true);
  assert.ok(isSnapshot(report));
  const graph = dependencyGraph(report);
  const module = graph.get('Sources/Plugin');
  assert.ok(module?.kind === 'package');
  assert.equal(module.members.length, 2);
  assert.equal(module.outgoing.length, 6);
  assert.equal(graph.get('Modules/Shared')?.incoming.length, 5);
  assert.equal(isSnapshot({ ...report, files: [{ ...report.files[0], swiftTarget: 'x' }] }), false);
  assert.equal(isSnapshot({ ...report, edges: [{ ...report.edges[0], swiftTarget: { name: 0 } }] }), false);
});

test('SwiftPM local package products resolve only through declared inventory paths and stay scoped', t => {
  const { root, write } = project(t);
  write('App/Package.swift', 'let package = Package(name: "Client", dependencies: [.package(path: "../Library")], targets: [' +
    '.target(name: "Plugin", dependencies: [.product(name: "StoreKitExample", package: "Library")])])');
  write('App/' + plugin, 'import Store\nimport Foundation');
  write('Library/Package.swift', 'let package = Package(name: "Library", products: [' +
    '.library(name: "StoreKitExample", targets: ["Store"])], targets: [.target(name: "Store")])');
  write('Library/Sources/Store/Item.swift', 'import Plugin');
  write('Third/' + plugin, 'import Store');
  const scan = analyze(root);
  assert.deepEqual(scan.warnings, []);
  assert.deepEqual(scan.edges.map(e => [e.kind, e.to]), [
    ['local', 'Library/Package.swift'], ['local', 'Library/Sources/Store'], ['local', 'Library/Sources/Store'],
    ['external', 'Foundation'], ['external', 'Plugin'], ['external', 'Store'],
  ]);
});

test('empty, unsupported, manifest-only and unresolvable SwiftPM scans cannot clear a gate', t => {
  const { root, write } = project(t);
  const rules = [{ from: '**', to: 'Unrelated' }];
  for (const path of ['', 'config.txt', manifest]) {
    if (path) write(path, packageText(''));
    const report = analyze(root);
    assert.match(report.warnings.join(' '), /no .*source/iu);
    assert.equal(checkGovernance(report, rules).ok, false);
  }
  write(manifest, packageText('.target(name: "Plugin", dependencies: [.target(name: "Gone"), "AlsoMissing"]), ' +
    '.target(name: "Gone"), .target(name: "Hidden", path: "secrets")'));
  write(plugin, 'import Gone\nimport Hidden');
  write('secrets/Core.swift', 'import Sensitive');
  const scan = analyze(root);
  assert.deepEqual(scan.unresolved, { missing: 3, excluded: 1, unsupported: 0 });
  assert.equal(scan.truncated, true);
  assert.doesNotMatch(JSON.stringify(scan), /Sensitive/u);
  assert.equal(checkGovernance(scan, rules).ok, false);
});

test('read-only analysis reports dynamic declarations, invalid paths, ignored and linked Swift inputs', t => {
  const { root, write } = project(t);
  const other = project(t);
  other.write('Outside.swift', 'import OutsideOnly');
  other.write(manifest, packageText('.target(name: "OutsideOnly")'));
  write(manifest, 'let package = Package(name: "Sample", dependencies: [.package(path: "../Escape")], targets: [' +
    '.target(name: "Plugin", dependencies: makeDependencies()), .target(name: "Foreign", path: "Link"), ' +
    '.target(name: "Escape", path: "../Escape"), .target(name: "Absolute", path: "/etc")])\n' +
    'FileManager.default.createFile(atPath: "executed", contents: nil)');
  write(plugin, 'import Foreign; import Escape; import Absolute');
  write('Nested/' + plugin, 'import Plugin');
  write('.gitignore', 'Ignored.swift\n');
  write('Ignored.swift', 'import IgnoredOnly');
  symlinkSync(other.root, join(root, 'Link'));
  symlinkSync(join(other.root, manifest), join(root, 'Nested', manifest));
  symlinkSync(join(other.root, 'Outside.swift'), join(root, 'Linked.swift'));
  linkSync(join(other.root, 'Outside.swift'), join(root, 'Alias.swift'));
  const report = analyze(root);
  assert.equal(existsSync(join(root, 'executed')), false);
  assert.equal(report.truncated, true);
  assert.match(report.warnings.join(' '), /dynamic/iu);
  assert.match(report.warnings.join(' '), /path/iu);
  assert.ok(report.unresolved.unsupported >= 2);
  assert.ok(report.unresolved.missing >= 1);
  assert.doesNotMatch(JSON.stringify(report), /OutsideOnly|IgnoredOnly|executed|\.\.\/Escape|\/etc/u);
  assert.ok(!report.edges.some(e => e.from === 'Nested/' + plugin && e.kind === 'local'));
  assert.equal(checkGovernance(report, [{ from: '**', to: 'Other' }]).ok, false);
});

test('SwiftPM fails closed on ambiguous modules, missing products, unknown package identities and unsupported targets', t => {
  const { root, write } = project(t);
  write(manifest, 'let package = Package(name: "App", dependencies: [.package(path: "Lib")], targets: [' +
    '.target(name: "Plugin", dependencies: [.product(name: "Unknown", package: "Lib"), ' +
    '.product(name: "Remote", package: "undeclared")]), .target(name: "Core"), .target(name: "Core"), ' +
    '.systemLibrary(name: "Native")])');
  write(plugin, 'import Unknown; import Remote; import Core; import Native');
  write('Sources/Core/File.swift', 'struct Item {}');
  write('Lib/Package.swift', packageText('.target(name: "Other")'));
  write('Lib/Sources/Other/File.swift', 'struct Item {}');
  const report = analyze(root);
  assert.equal(report.truncated, true);
  assert.ok(report.edges.filter(e => e.from === plugin).every(e => e.kind === 'unresolved'));
  assert.ok(report.unresolved.unsupported >= 2);
  assert.ok(report.unresolved.missing >= 2);
});

test('CLI rejects a linked analysis root before canonicalization', t => {
  const { root } = project(t);
  const other = project(t);
  other.write('Outside.swift', 'import OutsideOnly');
  const link = join(root, 'Linked');
  symlinkSync(other.root, link);
  const cli = spawnSync(process.execPath, [join(import.meta.dirname, '../scripts/architect.mts'), 'analyze',
    '--root', link], { encoding: 'utf8', timeout: 15000 });
  assert.equal(cli.status, 1);
  assert.match(cli.stdout, /link/iu);
  assert.doesNotMatch(cli.stdout, /OutsideOnly/u);
});

test('SwiftPM normalizes static target paths, keeps dependencies local and isolates nested packages', t => {
  const { root, write } = project(t);
  write(manifest, packageText('.target(name: "Plugin", dependencies: ["My-Core"]), .target(name: "My-Core", path: "./Common/")'));
  write(plugin, 'import My_Core\rimport Foundation\r');
  write('Common/Sub/Core.swift', 'import Foundation');
  write('Common/Nested/Package.swift', packageText('.target(name: "Nested")'));
  write('Common/Nested/Sources/Nested/main.swift', 'import My_Core');
  const scan = analyze(root);
  assert.deepEqual(scan.warnings, []);
  assert.equal(scan.files.find(f => f.path === plugin)?.lines, 2);
  assert.equal(scan.edges.find(e => e.from === plugin && e.line === 1)?.to, 'Common');
  assert.equal(scan.edges.find(e => e.from.endsWith('main.swift'))?.kind, 'external');
  assert.ok(isSnapshot(scan));
});

test('SwiftPM does not guess between competing product and module names or overlapping target directories', t => {
  const { root, write } = project(t);
  write(manifest, 'let package = Package(name: "Client", dependencies: [.package(url: "https://example.invalid/Remote.git", from: "1.0.0")], ' +
    'targets: [.target(name: "Plugin", dependencies: [.product(name: "Core", package: "Remote")]), .target(name: "Core")])');
  write(plugin, 'import Core');
  write('Sources/Core/File.swift', 'struct Item {}');
  const conflict = analyze(root);
  assert.equal(conflict.edges.find(e => e.from === plugin)?.resolutionReason, 'unsupported');
  assert.equal(conflict.truncated, true);
  write(manifest, packageText('.target(name: "Plugin"), .target(name: "Core", path: "Sources")'));
  const overlap = analyze(root);
  assert.match(overlap.warnings.join(' '), /overlap/iu);
  assert.equal(overlap.edges.find(e => e.from === plugin)?.kind, 'unresolved');
  assert.ok(overlap.files.every(file => !file.swiftTarget));
});

test('SwiftPM warns when Swift sources lose their target association or share their graph node with Go', t => {
  const { root, write } = project(t);
  write(manifest, packageText('.target(name: "Plugin")'));
  write(plugin, 'import Foundation');
  write('Sources/Stray/Other.swift', 'import Plugin');
  assert.match(analyze(root).warnings.join(), /outside.*target/iu);
  write(manifest, packageText('.target(name: "Plugin"), .target(name: "Stray")'));
  write('Sources/Plugin/service.go', 'package service');
  const mixed = analyze(root);
  assert.equal(mixed.truncated, true);
  assert.match(mixed.warnings.join(), /Go package/iu);
  assert.equal(mixed.edges.find(e => e.from.endsWith('Other.swift'))?.resolutionReason, 'unsupported');
});

test('SwiftPM keeps product resolution conservative for duplicate, multi-target or missing product declarations', t => {
  const { root, write } = project(t);
  write(manifest, 'let package = Package(name: "App", dependencies: [.package(path: "Pkg")], targets: [' +
    '.target(name: "Plugin", dependencies: [.product(name: "Thing", package: "Pkg")])])');
  write(plugin, 'import Thing');
  write('Pkg/Sources/Thing/Thing.swift', 'struct Item {}');
  for (const products of ['.library(name: "Thing", targets: ["Thing", "Extra"])',
    '.library(name: "Thing", targets: ["Thing"]), .library(name: "Thing", targets: ["Thing"])']) {
    write('Pkg/Package.swift', 'let package = Package(name: "Pkg", products: [' + products + '], targets: [.target(name: "Thing")])');
    const scan = analyze(root);
    assert.equal(scan.truncated, true);
    assert.equal(scan.unresolved.unsupported, 2);
  }
  write('Pkg/Package.swift', 'let package = Package(name: "Pkg", products: [' +
    '.library(name: "Thing", targets: ["Missing"])], targets: [.target(name: "Thing")])');
  assert.equal(analyze(root).unresolved.missing, 2);
});

test('skipped, version-specific and nonregular manifests, protected Swift files and unsupported imports limit a mixed scan', t => {
  for (const path of ['Package@swift-6.swift', 'secrets.swift', 'Package.swift', 'Feature.generated.swift']) {
    const { root, write } = project(t);
    write('main.ts', 'export {};');
    if (path === manifest) mkdirSync(join(root, path));
    else write(path, 'import HiddenOnly');
    const scan = analyze(root);
    assert.equal(scan.truncated, true, path);
    assert.doesNotMatch(JSON.stringify(scan), /HiddenOnly/u);
  }
  const { root, write } = project(t);
  write('Example.swift', 'import "computed"');
  assert.equal(checkGovernance(analyze(root), []).ok, false);
});

test('a blocked directory inside an otherwise populated target never certifies outgoing coverage', t => {
  for (const folder of ['secrets', 'Ignored', 'Linked']) {
    const { root, write } = project(t);
    write(manifest, packageText('.target(name: "Plugin")'));
    write(plugin, 'import Foundation');
    write('.ignore', 'Ignored/\n');
    if (folder === 'Linked') {
      const outside = project(t);
      outside.write('Extra.swift', 'import Hidden');
      symlinkSync(outside.root, join(root, 'Sources/Plugin', folder));
    } else write('Sources/Plugin/' + folder + '/Extra.swift', 'import Hidden');
    const scan = analyze(root);
    assert.doesNotMatch(JSON.stringify(scan), /Hidden/u);
    assert.equal(scan.truncated, true, folder);
  }
});

test('Swift target dependency declarations require exact names and governance recognizes the module spelling too', t => {
  const { root, write } = project(t);
  write(manifest, packageText('.target(name: "Plugin", dependencies: [.target(name: "My_Core")]), .target(name: "My-Core")'));
  write(plugin, 'import My_Core');
  write('Sources/My-Core/Base.swift', 'import Foundation');
  const scan = analyze(root);
  assert.equal(scan.unresolved.missing, 1);
  assert.equal(checkGovernance(scan, [{ from: plugin, to: 'My-Core' }]).violations.length, 1);
  write(manifest, 'let package = Package(name: "App", products: [.library(name: "Shared", targets: ["Missing"])], ' +
    'targets: [.target(name: "Plugin"), .target(name: "My-Core")])');
  assert.match(analyze(root).warnings.join(), /product/iu);
});

test('incomplete Swift scans include the reason in governance and locate unsupported syntax without source text', t => {
  const { root, write } = project(t);
  assert.match(checkGovernance(analyze(root), []).warnings?.join() ?? '', /no .*source/iu);
  write(manifest, packageText('.target(name: "Plugin", dependencies: buildList())'));
  write(plugin, 'import "Hidden"');
  const gate = checkGovernance(analyze(root), []);
  assert.equal(gate.ok, false);
  assert.match(gate.warnings?.join() ?? '', /Package\.swift.*dynamic/iu);
  assert.match(gate.warnings?.join() ?? '', /Plugin\.swift.*unsupported/iu);
  assert.doesNotMatch(JSON.stringify(gate), /Hidden|buildList/u);
});

test('SwiftPM declaration budget applies across the workspace before materializing edges', t => {
  const { root, write } = project(t);
  for (const dir of ['A', 'B']) {
    write(dir + '/' + manifest, packageText('.target(name: "Plugin", dependencies: [' + '"Kit",\n'.repeat(5500) + ']), .target(name: "Kit")'));
    write(dir + '/' + plugin, 'import Kit');
    write(dir + '/Sources/Kit/Kit.swift', 'struct Item {}');
  }
  const scan = analyze(root);
  assert.match(scan.warnings.join(), /SwiftPM declaration limit/u);
  assert.ok(scan.edges.length <= 10000);
  assert.equal(scan.files.length, 6);
  assert.equal(checkGovernance(scan, []).ok, false);
});

test('SwiftPM links each product dependency to its declared package even when the product name differs', t => {
  const { root, write } = project(t);
  write(manifest, 'let package = Package(name: "App", dependencies: [.package(url: "https://example.invalid/wire.git", from: "1.0.0")], ' +
    'targets: [.target(name: "Plugin", dependencies: [.product(name: "Codec", package: "wire")])])');
  write(plugin, 'import Codec');
  const report = analyze(root);
  assert.equal(report.edges.find(e => e.from === manifest && e.to === 'Codec')?.swiftPackage, 'wire');
  assert.equal(report.truncated, false);
  assert.equal(checkGovernance(report, [{ from: 'Plugin', to: 'wire' }]).violations.length, 1);
});

test('an unqualified SwiftPM dependency can resolve one inventoried product but never an ambiguous provider', t => {
  const { root, write } = project(t);
  for (const pkg of ['First', 'Second']) {
    write(pkg + '/Package.swift', 'let package = Package(name: "' + pkg + '", products: [' +
      '.library(name: "Storage", targets: ["Database"])], targets: [.target(name: "Database")])');
    write(pkg + '/Sources/Database/main.swift', 'import Foundation');
  }
  write(plugin, 'import Database');
  for (const kind of ['"Storage"', '.byName(name: "Storage")', '.product(name: "Storage")']) {
    write(manifest, 'let package = Package(name: "App", dependencies: [.package(path: "First")], targets: [' +
      '.target(name: "Plugin", dependencies: [' + kind + '])])');
    const scan = analyze(root);
    assert.deepEqual(scan.warnings, []);
    assert.equal(scan.edges.find(edge => edge.from === plugin)?.to, 'First/Sources/Database');
  }
  write(manifest, 'let package = Package(name: "App", dependencies: [.package(path: "First"),.package(path: "Second")], targets: [' +
    '.target(name: "Plugin", dependencies: ["Storage"])])');
  assert.equal(analyze(root).unresolved.unsupported, 1);
});

test('a directory ending in .swift remains traversable for Swift and other languages', t => {
  const { root, write } = project(t);
  write('Library.swift/' + manifest, packageText('.target(name: "Plugin", path: ".")'));
  write('Library.swift/main.swift', 'import Foundation');
  write('Library.swift/entry.ts', 'import "react"');
  write('Library.swift/.gitignore', '.build/\n.swiftpm/\n');
  write('Library.swift/.build/checkout/Foreign.swift', 'import Hidden');
  write('Library.swift/.swiftpm/Sources/Other.swift', 'import Hidden');
  const report = analyze(root);
  assert.deepEqual(report.languages, ['Swift', 'TypeScript']);
  assert.equal(report.files.length, 3);
  assert.deepEqual(report.warnings, []);
  assert.equal(report.files.find(f => f.language === 'Swift' && f.swiftTarget)?.swiftTarget?.path, 'Library.swift');
});

test('external packages with the same product name are not interchangeable', t => {
  const { root, write } = project(t);
  write(manifest, 'let package = Package(name: "App", dependencies: [.package(id: "team.a", from: "1.0.0"),' +
    '.package(id: "team.b", from: "1.0.0")], targets: [.target(name: "Plugin", dependencies: [' +
    '.product(name: "Core", package: "team.a"), .product(name: "Core", package: "team.b")])])');
  write(plugin, 'import Core');
  const scan = analyze(root);
  assert.equal(scan.truncated, true);
  assert.equal(scan.edges.find(edge => edge.from === plugin)?.resolutionReason, 'unsupported');
});

test('governance follows the detected language for extension variants and explains fully skipped Swift coverage', t => {
  const { root, write } = project(t);
  write('main.ts', 'export {}');
  write('Feature.generated.swift', 'import Hidden');
  assert.match(checkGovernance(analyze(root), []).warnings?.join() ?? '', /Swift/u);
  rmSync(join(root, 'Feature.generated.swift'));
  write(manifest, packageText('.target(name: "Plugin"), .target(name: "My-Core")'));
  write('Sources/Plugin/Entry.SWIFT', 'import My_Core');
  write('Sources/My-Core/Value.swift', 'struct Value {}');
  const gate = checkGovernance(analyze(root), [{ from: 'Plugin', to: 'My-Core' }]);
  assert.equal(gate.truncated, false);
  assert.equal(gate.violations.length, 1);
});
