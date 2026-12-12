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
  assert.equal(checkGovernance(result, [{ from: 'external/**', to: 'core/**' }]).ok, true);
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
