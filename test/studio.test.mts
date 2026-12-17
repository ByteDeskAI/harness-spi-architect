import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analyze } from '../lib/analysis.mts';
import { embedAnalysis, placeholder } from '../studio/embed.mts';
import { dependencyGraph, isSnapshot, type Edge } from '../studio/model.ts';

const html = readFileSync(new URL('../studio/index.html', import.meta.url), 'utf8');

test('Studio accepts a real analysis and rejects malformed view models', () => {
  const sample = analyze(import.meta.dirname);
  assert.ok(sample.files.length > 0);
  assert.equal(isSnapshot(sample), true);
  assert.equal(isSnapshot({ ...sample, reviewedSources: ['lib/secrets.mjs'] }), true);
  assert.equal(isSnapshot({ ...sample, reviewedSources: [42] }), false);
  assert.equal(isSnapshot({ ...sample, reviewedSources: Array.from({ length: 65 }, () => 'x') }), false);
  assert.equal(isSnapshot({ ...sample, edges: [{ kind: 'local', from: 'a', to: 'b', line: 'wrong' }] }), false);
  assert.equal(isSnapshot({ ...sample, edges: [{ kind: 'local', from: 'a.go', to: 'b', line: 2, specifier: 0 }] }), false);
  assert.equal(isSnapshot({ ...sample, recommendations: [{ id: 'a', title: 'b', score: 1, rationale: '', evidence: [null] }] }), false);
  assert.equal(isSnapshot({ ...sample, files: [null] }), false);
  assert.equal(isSnapshot(null), false);
});

test('Studio accepts earlier reports and validates optional boundary and cycle evidence', () => {
  const sample = analyze(import.meta.dirname);
  const e = { file: 'app.js', line: 3, symbol: 'send' };
  const review = { members: ['app.js'], containsStaticCycle: false, dynamicImports: [e], typeImports: [] };
  const site = { ...e, kind: 'registration', contract: 'agent-messaging@1' };
  const edge = { from: e.file, to: e.file, line: 3, kind: 'local', dynamic: true };
  const data = { ...sample, contractSites: [site], processCalls: [e], cycleReviews: [review], edges: [edge] };
  assert.ok(isSnapshot(data));
  assert.ok(isSnapshot({ ...sample, contractSites: undefined, processCalls: undefined, cycleReviews: undefined }));
  assert.equal(isSnapshot({ ...data, contractSites: [{ ...site, kind: 'unknown' }] }), false);
  assert.equal(isSnapshot({ ...data, processCalls: [{ ...e, symbol: {} }] }), false);
  assert.equal(isSnapshot({ ...data, cycleReviews: [{ ...review, dynamicImports: [null] }] }), false);
  assert.equal(isSnapshot({ ...data, edges: [{ ...edge, dynamic: 'true' }] }), false);
  assert.equal(isSnapshot({ ...data, edges: [{ ...edge, typeOnly: 1 }] }), false);
  assert.equal(isSnapshot({ ...data, edges: [{ ...edge, targetOnly: 'asset' }] }), true);
  assert.equal(isSnapshot({ ...data, edges: [{ ...edge, targetOnly: 'protected' }] }), true);
  assert.equal(isSnapshot({ ...data, edges: [{ ...edge, targetOnly: 'unknown' }] }), false);
  assert.equal(isSnapshot({ ...data, edges: [{ ...edge, kind: 'external', targetOnly: 'asset' }] }), false);
});

test('Studio can focus Go package cycles and navigate to the importing files', () => {
  const files = ['main.go', 'pkg/api.go', 'pkg/client.go', 'pkg/api_test.go', 'pkg/.hidden.go', 'pkg/_ignored.go']
    .map(path => ({ path, language: 'Go', lines: 12 }));
  const entry: Edge = { from: 'main.go', to: 'pkg', kind: 'local', line: 3, specifier: 'example.org/app/pkg' };
  const back: Edge = { from: 'pkg/client.go', to: '.', kind: 'local', line: 8, specifier: 'example.org/app' };
  const unit: Edge = { from: 'pkg/api_test.go', to: 'testing', kind: 'external', line: 6 };
  const graph = dependencyGraph({ files, edges: [entry, back, unit] });
  const pkg = graph.get('pkg');
  assert.ok(pkg?.kind === 'package');
  assert.deepEqual(pkg.members.map(file => file.path), ['pkg/api.go', 'pkg/client.go']);
  assert.deepEqual(pkg.incoming, [entry]);
  assert.deepEqual(pkg.outgoing, [back]);
  assert.deepEqual(graph.get('.')?.incoming, [back]);
  assert.deepEqual(graph.get('pkg/client.go')?.outgoing, [back]);
  assert.deepEqual(graph.get('pkg/api_test.go')?.outgoing, [unit]);
  assert.equal(graph.has('testing'), false);
});

test('Studio groups Swift target declarations and source imports once, preserving their file locations', () => {
  const swiftTarget = { name: 'Service', path: 'Modules/Backend' };
  const files = [
    { path: 'Package.swift', language: 'Swift', lines: 12, swiftPackage: 'Example' },
    ...['Handler', 'Store'].map(name => ({ path: 'Modules/Backend/' + name + '.swift', language: 'Swift', lines: 5, swiftTarget })),
    { path: 'Sources/Client/Main.swift', language: 'Swift', lines: 8 },
    { path: 'cmd/main.go', language: 'Go', lines: 2 },
  ];
  const declaration: Edge = { from: 'Package.swift', to: 'Logging', kind: 'external', line: 7, swiftTarget };
  const entry: Edge = { from: 'Sources/Client/Main.swift', to: swiftTarget.path, kind: 'local', line: 2 };
  const usage: Edge = { from: 'Modules/Backend/Handler.swift', to: 'Logging', kind: 'external', line: 1, swiftTarget };
  const absent: Edge = { ...declaration, swiftTarget: { name: 'Missing', path: 'Sources/Missing' } };
  const goDirectory: Edge = { ...declaration, swiftTarget: { name: 'Missing', path: 'cmd' } };
  const graph = dependencyGraph({ files, edges: [declaration, entry, usage, absent, goDirectory] });
  const target = graph.get(swiftTarget.path);
  assert.ok(target?.kind === 'package');
  assert.deepEqual(target.members, files.slice(1, 3));
  assert.deepEqual(target.incoming, [entry]);
  assert.deepEqual(target.outgoing, [declaration, usage]);
  assert.deepEqual(graph.get(declaration.from)?.outgoing, [declaration, absent, goDirectory]);
  assert.deepEqual(graph.get(usage.from)?.outgoing, [usage]);
  assert.equal(graph.get('cmd')?.kind, 'package');
  assert.deepEqual(graph.get('cmd')?.outgoing, []);
  assert.equal(graph.size, files.length + 2);
});

test('Studio validates optional Swift target and package metadata at the snapshot boundary', () => {
  const swiftTarget = { name: 'Service', path: 'Modules/Backend' };
  const file = { path: 'Modules/Backend/Handler.swift', language: 'Swift', lines: 1, swiftTarget };
  const manifest = { path: 'Package.swift', language: 'Swift', lines: 12, swiftPackage: 'Example' };
  const edge = { from: manifest.path, to: 'Logging', kind: 'external', line: 7, swiftTarget, swiftPackage: 'swift-log' };
  const sample = { ...analyze(import.meta.dirname), files: [manifest, file], edges: [edge] };
  assert.ok(isSnapshot(sample));
  for (const invalid of [null, 0, [], {}, { name: 1, path: '.' }, { name: 'X', path: false },
    { name: '', path: 'a' }, { name: 'X', path: '/a' }, { name: 'X', path: '../b' }]) {
    assert.equal(isSnapshot({ ...sample, files: [{ ...file, swiftTarget: invalid }] }), false);
    assert.equal(isSnapshot({ ...sample, edges: [{ ...edge, swiftTarget: invalid }] }), false);
  }
  assert.equal(isSnapshot({ ...sample, files: [{ ...manifest, swiftPackage: 42 }] }), false);
  assert.equal(isSnapshot({ ...sample, edges: [{ ...edge, swiftPackage: true }] }), false);
  assert.equal(isSnapshot({ ...sample, edges: [{ ...edge, swiftPackage: '../Lib' }] }), false);
  assert.equal(isSnapshot({ ...sample, edges: [{ ...edge, from: file.path }] }), false);
  assert.equal(isSnapshot({ ...sample, files: [{ ...file, language: 'Go' }] }), false);
});

test('Studio export treats embedded data as inert JSON, including script terminators and replacement tokens', () => {
  const hostile = { label: '</ScRiPt><script>throw 1</script> $& $1 & $\' <!--' };
  const rendered = embedAnalysis(html, hostile);
  assert.ok(!rendered.includes(hostile.label));
  assert.equal(rendered.match(/<\/script>/gi)?.length, 2);
  const contents = /<script id="snapshot" type="application\/json">([^<]*)<\/script>/.exec(rendered)?.[1];
  assert.ok(contents);
  assert.deepEqual(JSON.parse(contents), hostile);
  assert.throws(() => embedAnalysis(rendered, {}), /one empty/);
  assert.throws(() => embedAnalysis(placeholder + placeholder, {}), /one empty/);
});

test('published Studio asset is offline and its CSP hashes match exact executable and stylesheet bytes', () => {
  assert.ok(html.includes("default-src 'none'"));
  assert.doesNotMatch(html, /<(?:script|img|link)\s+[^>]*(?:src|href)=/i);
  for (const kind of ['script', 'style']) {
    const text = new RegExp('<' + kind + '>([\\s\\S]*?)</' + kind + '>').exec(html)?.[1];
    assert.ok(text);
    const digest = createHash('sha256').update(text).digest('base64');
    assert.ok(html.includes(kind + "-src 'sha256-" + digest + "'"));
  }
});
