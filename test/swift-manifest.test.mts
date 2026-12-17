import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSwiftManifest, type SwiftManifest } from '../lib/swift-manifest.mts';
import { swiftTokens } from '../lib/swift-syntax.mts';

interface Parsed { readonly manifest: SwiftManifest; readonly warnings: readonly string[] }
function read(text: string): Parsed {
  const warnings = new Set<string>();
  const manifest = parseSwiftManifest(swiftTokens(text, warnings), warnings);
  return { manifest, warnings: [...warnings] };
}

test('SwiftPM maps literal targets, packages and products with dependency line evidence', () => {
  const parsed = read(`// swift-tools-version: 6.0
import PackageDescription
import CompilerPluginSupport
let package = Package(
  name: "Utility",
  platforms: [.macOS(.v14)],
  products: [
    .library(name: "Library", type: .dynamic, targets: ["Core", "Driver"]),
    Product.executable(name: "Example", targets: ["CLI"]),
  ],
  dependencies: [
    .package(url: "https://example.invalid/org/remote-lib.git", from: "1.0.0"),
    .package(name: "Other", url: "git@example.invalid:org/sdk", branch: "main"),
    .package(path: "Packages/Local/"),
    .package(name: "Neighbor", path: "../Sibling"),
    Package.Dependency.package(id: "org.database", exact: "2.0.0"),
  ],
  targets: [
    .target(name: "Core"),
    .target(name: "Driver", dependencies: [
      "Core", .product(name: "Provider", package: "remote-lib"),
      .target(name: "Extension", condition: .when(platforms: [.macOS])),
      .byName(name: "Helpers"),
    ], path: "Custom/Driver", resources: [.copy("fixtures")]),
    .executableTarget(name: "CLI", dependencies: ["Driver"]),
    .testTarget(name: "DriverTests", dependencies: [.product(name: "Tests")]),
    .macro(name: "Extension", dependencies: ["Core"]),
    Target.target(name: "Helpers", plugins: [.plugin(name: "Lint"), .plugin(name: "Doc", package: "Other")]),
    .plugin(name: "Lint", capability: .buildTool(), dependencies: ["CLI"]),
  ]
)`);
  assert.deepEqual(parsed, {
    warnings: [],
    manifest: {
      name: 'Utility',
      products: [{ name: 'Library', targets: ['Core', 'Driver'] }, { name: 'Example', targets: ['CLI'] }],
      packages: [
        { name: 'remote-lib', line: 12 }, { name: 'Other', line: 13 }, { name: 'Local', path: 'Packages/Local/', line: 14 },
        { name: 'Neighbor', path: '../Sibling', line: 15 }, { name: 'org.database', line: 16 },
      ],
      targets: [
        { name: 'Core', kind: 'target', line: 19, dependencies: [] },
        { name: 'Driver', kind: 'target', line: 20, path: 'Custom/Driver', dependencies: [
          { name: 'Core', line: 21, kind: 'byName' }, { name: 'Provider', line: 21, kind: 'product', package: 'remote-lib' },
          { name: 'Extension', line: 22, kind: 'target' }, { name: 'Helpers', line: 23, kind: 'byName' },
        ] },
        { name: 'CLI', kind: 'executableTarget', line: 25, dependencies: [{ name: 'Driver', line: 25, kind: 'byName' }] },
        { name: 'DriverTests', kind: 'testTarget', line: 26, dependencies: [{ name: 'Tests', line: 26, kind: 'product' }] },
        { name: 'Extension', kind: 'macro', line: 27, dependencies: [{ name: 'Core', line: 27, kind: 'byName' }] },
        { name: 'Helpers', kind: 'target', line: 28, dependencies: [
          { name: 'Lint', line: 28, kind: 'target' }, { name: 'Doc', line: 28, kind: 'product', package: 'Other' },
        ] },
        { name: 'Lint', kind: 'plugin', line: 29, dependencies: [{ name: 'CLI', line: 29, kind: 'byName' }] },
      ],
    },
  });
});

test('SwiftPM ignores fake declarations and extracts only safe repository identities', () => {
  const parsed = read(`/* Package(name: "Fake") */
    let package: Package = PackageDescription.Package(name: "Demo", dependencies: [
      .package(url: "https://user:credential@example.invalid/secure/public-kit.git?token=private#secret", from: "1.0"),
      .package(url: "git@example.invalid:secure/libs/other.git", .upToNextMajor(from: "1.0")),
      .package(url: "ssh://example.invalid/nested/Third.git/", revision: "unrelated"),
    ], targets: [.target(name: "Demo", swiftSettings: [.define(")"), .define(",")])]);`);
  assert.deepEqual(parsed.warnings, []);
  assert.deepEqual(parsed.manifest.packages, [
    { name: 'public-kit', line: 3 }, { name: 'other', line: 4 }, { name: 'Third', line: 5 },
  ]);
  assert.doesNotMatch(JSON.stringify(parsed), /Fake|user|credential|example|secure|private|secret|unrelated/u);
  assert.equal(read('var package: Package = .init(name: "Library")').manifest.name, 'Library');
});

test('SwiftPM warns on computed dependency forms, keeps neighboring literal evidence and hides expressions', () => {
  const parsed = read(`let package = Package(name: "Demo", dependencies: [factory(), .package(url: endpoint)],
    targets: [.target(name: "Static", dependencies: [
      item, "Prefix" + suffix, .product(name: product, package: source), "Literal",
      .target(name: "Computed\\(suffix)"), .product(name: "Safe", package: variable),
    ]), .target(name: computeName())])`);
  assert.match(parsed.warnings.join(), /dynamic.*SwiftPM/iu);
  assert.deepEqual(parsed.manifest.packages, []);
  assert.deepEqual(parsed.manifest.targets, [
    { name: 'Static', line: 2, kind: 'target', dependencies: [{ name: 'Literal', line: 3, kind: 'byName' }] },
  ]);
  assert.doesNotMatch(JSON.stringify(parsed), /factory|endpoint|Prefix|suffix|variable|Computed|computeName/u);
});

test('SwiftPM preserves unsupported target declarations with explicit diagnostics', () => {
  const parsed = read(`let package = Package(name: "Helpers", targets: [
    .binaryTarget(name: "Archive", url: "https://example.invalid/binary", checksum: "private"),
    .systemLibrary(name: "CAPI", pkgConfig: "archive"),
  ])`);
  assert.match(parsed.warnings.join(), /unsupported.*SwiftPM/iu);
  assert.deepEqual(parsed.manifest.targets.map(target => target.name), ['Archive', 'CAPI']);
  assert.doesNotMatch(JSON.stringify(parsed), /example|private/u);
});

test('SwiftPM never treats dynamic, mutated, malformed or unsupported manifests as complete', () => {
  for (const source of [
    '', 'import PackageDescription', 'let package = compute()', 'let package = Package(name: "X")\npackage.targets += more',
    'let package = Package(name: "X")\n#if os(Linux)\npackage.dependencies.append(extra)\n#endif',
    'let package = Package(name: "X")\nlet alternate = Package(name: "Y")',
    'let package = Package(name: "X"', 'let package = Package(name: "X", targets: [)])',
    'let package = Package(name: "X") + other', 'let package = Package(name: "X", name: "Y")',
    'let package = Package(name: "X", , targets: [])', 'let package = Package(name: "X", targets: )',
    'let package = Package(name: value)', 'let package = Package(name: "Unsafe/identity")',
    'let package = Package(name: "X", targets: [' + '('.repeat(10000) + ')'.repeat(10000) + '])',
  ]) assert.ok(read(source).warnings.length, source.slice(0, 100));
  for (const field of [
    'dependencies: common + more', 'products: [.library(name: "X", targets: targetNames)]',
    'products: [.library(name: "X", targets: [name])]', 'products: [factory()]',
    'dependencies: [.package(url: "https://invalid.invalid")]', 'dependencies: [.package(name: "X")]',
    'dependencies: [.package(path: local)]', 'dependencies: [.package(url: "https://example.invalid/malicious%00")]',
    'dependencies: [.package(path: "Lib", url: "https://example.invalid/Lib")]',
    'targets: [.target(name: "X", dependencies: dependencies)]', 'targets: [.target(name: "X", path: dir)]',
    'targets: [.target(name: "X", exclude: ["Old"])]', 'targets: [.target(name: "X", sources: ["Selected"])]',
    'targets: [.target(name: "X", dependencies: [.product(name: "Mod", moduleAliases: ["Mod": "Alias"])])]',
    'targets: [.target(name: "X", dependencies: [.unknown(name: "Mod")])]',
    'targets: [.target(name: "X", plugins: pluginList)]', 'targets: [.target("X")]',
    'targets: [.target(name: "X").modified()]', 'targets: [.target(name: "X"), customTarget()]',
    'targets: [.target(name: "X", dependencies: ["../unsafe"])]',
  ]) assert.ok(read('let package = Package(name: "App", ' + field + ')').warnings.length, field);
});

test('SwiftPM does not mistake an unrelated initializer for the package declaration', () => {
  const parsed = read(`let helper: Tool = .init(name: "Unrelated")
    let package = Package(name: "App", targets: [.target(name: "Core")])`);
  assert.ok(parsed.warnings.length);
  assert.equal(parsed.manifest.name, 'App');
  assert.equal(parsed.manifest.targets[0]?.name, 'Core');
  assert.deepEqual(read('let helper: Tool = .init(name: "Unrelated")').manifest.targets, []);
  assert.equal(read('let helper: Tool = .init(name: "Unrelated")').manifest.name, undefined);
});

test('SwiftPM rejects misleading dependency labels and credentials in local path fields', () => {
  for (const field of [
    'target: [.target(name: "A")]',
    'targets: [.target(name: "A", `dependencies`: ["Hidden"])]',
    'targets: [.target(name: "A", dependencies: [.target(name: "Mod", package: "Alias")])]',
    'targets: [.target(name: "A", path: "ssh://user:credential@example.invalid/Lib")]',
    'dependencies: [.package(path: "https://user:credential@example.invalid/Lib")]',
  ]) {
    const parsed = read('let package = Package(name: "App", ' + field + ')');
    assert.ok(parsed.warnings.length, field);
    assert.doesNotMatch(JSON.stringify(parsed), /user|credential|example/u);
  }
});
