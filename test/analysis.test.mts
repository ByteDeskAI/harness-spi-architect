import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyze, checkGovernance } from '../lib/analysis.mts';

interface Fixture { readonly root: string; write(file: string, data: string): void }
function project(t: TestContext): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'architect-analysis-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(file, data) {
      const path = join(root, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
    },
  };
}

test('analyzes source without execution and ranks contract opportunities using import evidence', t => {
  const { root, write } = project(t);
  write('src/domain/cart.ts', [
    'import { store } from "../adapters/store.js";',
    'import express from "express";',
    'const integration = import("axios");',
    '/* fetch("sensitive") */',
    'const note = "require(\'pg\')";',
    'const key = process.env.MY_SECRET;',
    'fetch("https://example.test/?private=unsafe");',
    'throw Error("must not run");',
    'const example = `',
    'import "next";',
    '`;',
  ].join('\n'));
  write('src/adapters/store.ts', 'export * from "../domain/cart";\nconst db = require("pg");');
  write('src/entry.mjs', 'import "./adapters/store";');
  const result = analyze(root);
  assert.deepEqual(result, analyze(root));
  assert.deepEqual(result.languages, ['JavaScript', 'TypeScript']);
  assert.deepEqual(result.frameworks, ['Express']);
  assert.deepEqual(result.cycles, [['src/adapters/store.ts', 'src/domain/cart.ts']]);
  assert.equal(result.integrations.find(item => item.kind === 'database')?.evidence.length, 1);
  assert.equal(result.integrations.find(item => item.kind === 'http')?.evidence.length, 2);
  assert.equal(result.evidence.find(item => item.symbol === 'fetch')?.line, 7);
  assert.ok(result.recommendations.some(item => item.id === 'policy-guard@1'));
  assert.ok(result.recommendations.some(item => item.title === 'src/adapters/store.ts' && item.evidence.length === 2));
  assert.ok(result.recommendations.every((item, i, all) => item.score <= (all[i - 1]?.score ?? 100)));
  assert.match(result.diagrams.dependencies, /src\/adapters\/store\.ts/u);
  assert.match(result.diagrams.context, /Persistence/u);
  assert.doesNotMatch(JSON.stringify(result), /sensitive|private=unsafe|MY_SECRET|must not run/u);
  assert.equal(existsSync(join(root, '.harness-spi')), false);
});

test('separates static subcycles from dynamic and type-only cycles without hiding edges from governance', t => {
  const { root, write } = project(t);
  write('a.js', 'import "./b";\nimport("./c");');
  write('b.js', 'import "./a";');
  write('c.js', 'import "./b";');
  write('d.js', 'import("./e");');
  write('e.js', 'import "./d";');
  write('f.ts', 'import type { T } from "./g";');
  write('g.ts', 'import "./f";');
  const result = analyze(root);
  assert.deepEqual([...result.cycleReviews].sort((a, b) => a.members.join().localeCompare(b.members.join())), [
    { members: ['a.js', 'b.js', 'c.js'], containsStaticCycle: true,
      dynamicImports: [{ file: 'a.js', line: 2, symbol: 'c.js' }], typeImports: [] },
    { members: ['d.js', 'e.js'], containsStaticCycle: false,
      dynamicImports: [{ file: 'd.js', line: 1, symbol: 'e.js' }], typeImports: [] },
    { members: ['f.ts', 'g.ts'], containsStaticCycle: false,
      dynamicImports: [], typeImports: [{ file: 'f.ts', line: 1, symbol: 'g.ts' }] },
  ]);
  assert.match(result.diagrams.dependencies, /-->\|dynamic\|/u);
  assert.match(result.diagrams.dependencies, /-->\|type only\|/u);
  assert.match(result.recommendations.find(c => c.title === 'g.ts')?.rationale ?? '', /type-only/u);
  assert.match(result.recommendations.find(c => c.title === 'd.js')?.rationale ?? '', /dynamic/u);
  assert.equal(checkGovernance(result, [{ from: 'f.ts', to: 'g.ts' }]).violations.length, 1);
});

test('attributes forbidden local and package imports without confusing unresolved paths with installed modules', t => {
  const { root, write } = project(t);
  write('core/handler.mts', 'import "../external/index.mjs";\nimport "./missing";\nimport "node:fs";');
  write('external/index.mts', 'export {};');
  const result = analyze(root);
  const report = checkGovernance(result, [
    { from: 'core/**', to: 'external/**', reason: 'Use the port' },
    { from: '**/*.mts', to: 'node:*' },
  ]);
  assert.equal(report.ok, false);
  assert.deepEqual(report.violations.map(edge => [edge.line, edge.kind, edge.reason]), [
    [1, 'local', 'Use the port'], [3, 'external', 'Forbidden direct dependency'],
  ]);
  assert.equal(result.edges[1]?.kind, 'unresolved');
  assert.ok(result.recommendations.some(candidate => candidate.title === 'external/index.mts'));
  const inverse = [{ from: 'external/**', to: 'core/**' }];
  assert.deepEqual(checkGovernance(result, inverse), { ok: false, truncated: true, violations: [] });
  write('core/missing.mjs', 'export {};');
  assert.equal(checkGovernance(analyze(root), inverse).ok, true);
  assert.throws(() => checkGovernance(result, [{ from: '../*', to: '**' }]), /Invalid dependency rule/u);
});

test('distinguishes package imports across Python, Go, Java, Kotlin, Rust and C#', t => {
  const { root, write } = project(t);
  write('src/mail/main.py', "from . import send\nfrom fastapi import FastAPI\n# import requests\n'''\nimport flask\n'''");
  write('src/mail/send.py', 'import requests\nfrom mail.main import app');
  write('main.go', 'package main\nimport (\n  "net/http"\n  db "database/sql"\n)');
  write('src/main/java/io/Remote.java', 'import org.springframework.stereotype.Service;');
  write('Controller.kt', 'import io.Remote');
  write('src/lib.rs', 'mod interface;');
  write('src/interface.rs', 'use reqwest;');
  write('Store.cs', 'using System.IO;');
  const result = analyze(root);
  assert.deepEqual(result.frameworks, ['FastAPI', 'Spring']);
  assert.deepEqual(result.cycles, [['src/mail/main.py', 'src/mail/send.py']]);
  assert.deepEqual(result.integrations.find(item => item.kind === 'http')?.evidence.map(item => item.symbol).sort(),
    ['net/http', 'requests', 'reqwest']);
  assert.equal(result.edges.find(edge => edge.from === 'src/lib.rs')?.to, 'src/interface.rs');
  assert.equal(result.edges.find(edge => edge.from === 'Store.cs')?.to, 'System.IO');
  assert.equal(result.edges.find(edge => edge.from === 'main.go' && edge.to === 'database/sql')?.line, 4);
});

test('Go imports resolve once per package while retaining import paths and caller locations', t => {
  const { root, write } = project(t);
  write('go.mod', '// project\nmodule example.org/app/v2 // current major\n');
  write('app.go', 'package app');
  write('internal/store/reader.go', 'package store');
  write('internal/store/writer.go', 'package store');
  write('driver/init.go', 'package driver');
  write('cmd/main.go', [
    'package main',
    'import (',
    '  "fmt"',
    '  db "example.org/app/v2/internal/store"',
    '  _ "example.org/app/v2/driver"',
    '  "example.org/app/v20/driver"',
    ')',
    'import . "example.org/app/v2"',
  ].join('\n'));
  const result = analyze(root);
  assert.deepEqual(result.edges.map(e => [e.line, e.kind, e.to]), [
    [3, 'external', 'fmt'],
    [4, 'local', 'internal/store'],
    [5, 'local', 'driver'],
    [6, 'external', 'example.org/app/v20/driver'],
    [8, 'local', '.'],
  ]);
  assert.ok(result.evidence.some(e => e.file === 'cmd/main.go' && e.line === 4 && e.symbol === 'example.org/app/v2/internal/store'));
  assert.equal(result.edges[1]?.specifier, 'example.org/app/v2/internal/store');
  assert.equal(result.recommendations.find(c => c.title === 'internal/store')?.id, 'local/module-internal-store@1');
  assert.equal(checkGovernance(result, [{ from: 'cmd/**', to: '.' }]).violations[0]?.line, 8);
  for (const to of ['internal/**', 'internal/store/**', 'example.org/app/v2/internal/store', 'example.org/app/v2/internal/store/**']) {
    const report = checkGovernance(result, [{ from: 'cmd/**', to }]);
    assert.deepEqual(report.violations.map(e => [e.from, e.line]), [['cmd/main.go', 4]]);
  }
});

test('Go module boundaries prevent matching a nested module or a test-only directory by path', t => {
  const { root, write } = project(t);
  write('go.mod', 'module example.org/app');
  write('app.go', [
    'package app',
    'import "example.org/app/tools/helper"',
    'import "example.org/app/missing"',
    'import "example.org/app/fixtures"',
  ].join('\n'));
  write('fixtures/only_test.go', 'package fixtures');
  write('tools/go.mod', 'module example.org/tools');
  write('tools/main.go', 'package main\nimport "example.org/tools/helper"');
  write('tools/helper/util.go', 'package helper');
  const result = analyze(root);
  assert.deepEqual(result.edges.filter(e => e.from === 'app.go').map(e => e.kind),
    ['unresolved', 'unresolved', 'unresolved']);
  assert.ok(result.edges.some(e => e.from === 'tools/main.go' && e.kind === 'local' && e.to === 'tools/helper'));
  assert.equal(result.truncated, true);
  assert.equal(checkGovernance(result, []).ok, false);
});

test('Go cycles span package files and exclude test-only back edges without dropping their evidence', t => {
  const { root, write } = project(t);
  write('go.mod', 'module example.org/app');
  write('a/api.go', 'package a');
  write('a/use.go', 'package a\nimport "example.org/app/b"');
  write('b/api.go', 'package b');
  write('b/api_test.go', 'package b_test\nimport "example.org/app/b"\nimport "example.org/app/a"');
  const before = analyze(root);
  assert.deepEqual(before.cycles, []);
  assert.equal(before.edges.filter(e => e.from === 'b/api_test.go' && e.kind === 'local').length, 2);
  write('b/use.go', 'package b\nimport "example.org/app/a"');
  assert.deepEqual(analyze(root).cycles, [['a', 'b']]);
});

test('Go metadata cannot cross a linked, ignored or malformed module boundary', t => {
  const { root, write } = project(t);
  const outside = project(t);
  outside.write('go.mod', 'module outside.example/app');
  write('go.mod', 'module example.org/app');
  write('.gitignore', 'ignored/go.mod\nhidden/\n');
  write('ignored/go.mod', 'module example.org/ignored');
  write('invalid/go.mod', 'module ../invalid');
  write('duplicate/go.mod', 'module a\nmodule b');
  write('large/go.mod', 'module large\n' + ' '.repeat(400 * 1024));
  const dirs = ['soft', 'hard', 'ignored', 'invalid', 'duplicate', 'large', 'hidden', 'secrets'];
  for (const dir of dirs) write(dir + '/api.go', 'package api');
  // Never open ignore rules under a protected directory to infer package membership.
  write('secrets/.harness-spiignore', '*.go\n');
  symlinkSync(join(outside.root, 'go.mod'), join(root, 'soft/go.mod'));
  linkSync(join(outside.root, 'go.mod'), join(root, 'hard/go.mod'));
  write('app.go', ['package app', ...dirs.map(dir => 'import "example.org/app/' + dir + '"')].join('\n'));
  const result = analyze(root);
  assert.equal(result.edges.length, dirs.length);
  assert.ok(result.edges.every(edge => edge.kind === 'unresolved'));
  assert.ok(result.warnings.some(message => message.includes('go.mod')));
  assert.equal(result.files.some(file => file.path.endsWith('go.mod')), false);
  assert.doesNotMatch(JSON.stringify(result), /outside\.example/u);
  assert.equal(checkGovernance(result, []).ok, false);
});

test('Go package ranking counts importing packages and keeps raw, grouped and test imports inspectable', t => {
  const { root, write } = project(t);
  write('go.mod', 'module "example.org/app"\r\nreplace example.org/lib => ../lib\r\n');
  write('pkg.v2/db.go', 'package db');
  write('api/a.go', 'package api\nimport (db "example.org/app/pkg.v2"; "example.org/lib")');
  write('api/b.go', 'package api\nimport `example.org/app/pkg.v2`');
  write('api/fake_test.go', 'package api_test\nimport "example.org/app/pkg.v2"');
  const result = analyze(root);
  assert.deepEqual(result.edges.map(e => e.to), ['pkg.v2', 'example.org/lib', 'pkg.v2', 'pkg.v2']);
  assert.equal(result.edges[1]?.kind, 'external');
  const candidate = result.recommendations.find(c => c.id === 'local/module-pkg-v2@1');
  assert.equal(candidate?.evidence.length, 1);
  assert.equal(candidate?.score, 50);
  assert.equal(result.truncated, false);
  assert.equal(checkGovernance(result, [{ from: '**/*.go', to: '**' }]).violations.length, 4);
});

test('Go import clauses keep package identity distinct from an identically named standard library', t => {
  const { root, write } = project(t);
  write('go.mod', 'module example.org/app');
  write('log/output.go', 'package log');
  write('main.go', [
    'package main',
    'import "log"; import _"example.org/app/log"',
    'import',
    '( /* first */ . "example.org/app/log"',
    '  local"example.org/app/log")',
    'var message = `import "example.org/app/nope"`',
  ].join('\n'));
  const result = analyze(root);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.edges.map(e => [e.kind, e.to, e.line]), [
    ['external', 'log', 2], ['local', 'log', 2], ['local', 'log', 4], ['local', 'log', 5],
  ]);
  assert.equal(result.diagrams.dependencies.match(/\["log"\]/gu)?.length, 2);
  const report = checkGovernance(result, [{ from: 'main.go', to: 'example.org/app/log/**' }]);
  assert.deepEqual(report.violations.map(e => e.line), [2, 4, 5]);
});

test('unsupported Go literals and unfinished groups cannot silently pass governance', t => {
  const { root, write } = project(t);
  write('go.mod', 'module example.org/app');
  for (const statement of ['import "example.org/app/\\x6cog"', 'import (\n  "fmt"']) {
    write('main.go', 'package main\n' + statement);
    const result = analyze(root);
    assert.equal(result.truncated, true);
    assert.equal(checkGovernance(result, [{ from: 'main.go', to: 'log' }]).ok, false);
  }
});

test('respects subtree rules, nested ignores, secret paths and symlink boundaries', t => {
  const { root, write } = project(t);
  const outside = project(t);
  outside.write('unsafe.js', 'require("pg");');
  symlinkSync(outside.root, join(root, 'linked'), 'dir');
  symlinkSync(join(outside.root, 'unsafe.js'), join(root, 'linked.js'), 'file');
  write('.gitignore', 'tmp/\n**/fixture-*\n/root-only.py\n');
  write('.harness-spiignore', 'more.js\n');
  write('src/.gitignore', '*.ts\n!keep.ts\n');
  write('src/keep.ts', 'export {};');
  write('src/root-only.py', 'pass');
  for (const path of ['src/skip.ts', 'root-only.py', 'nested/fixture-test.js', '.hidden/fixture-test.js', 'src/tmp/nested.js',
    'more.js', 'credentials.py', '.env.js', '.harness-spi/policy.ts', 'node_modules/pkg/main.js', '.git/hooks/pre-commit.js']) {
    write(path, 'require("pg");');
  }
  const result = analyze(root);
  assert.deepEqual(result.files.map(file => file.path), ['src/keep.ts', 'src/root-only.py']);
  assert.equal(result.truncated, false);
  assert.throws(() => analyze(join(root, 'linked')), /directory/u);
});

test('incomplete scans fail a governance gate, malformed ignore rules skip that subtree', t => {
  const { root, write } = project(t);
  write('binary.ts', 'x\u0000x');
  const other = project(t);
  other.write('linked.js', 'import "pg";');
  linkSync(join(other.root, 'linked.js'), join(root, 'alias.js'));
  write('huge.mts', 'x'.repeat(400 * 1024));
  write('ignored/.ignore', '../outside');
  write('ignored/no-read.js', 'require("pg");');
  write('src/normal.js', 'import "react";');
  const result = analyze(root);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.files.map(file => file.path), ['src/normal.js']);
  assert.ok(result.warnings.length >= 2);
  assert.deepEqual(checkGovernance(result, []), { ok: false, violations: [], truncated: true });
});
