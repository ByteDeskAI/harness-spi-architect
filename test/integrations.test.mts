import assert from 'node:assert/strict';
import test from 'node:test';
import { integration, references } from '../lib/analysis-languages.mts';

interface Signal { readonly kind: string; readonly label: string; readonly line: number }
function signals(language: string, lines: readonly string[]): Signal[] {
  const source = { language, path: 'fixture', text: lines.join('\n') };
  const result: Signal[] = [];
  for (const ref of references(source, lines, new Set())) {
    const match = integration(ref);
    if (match) result.push({ kind: match.kind, label: ref.specifier, line: ref.line });
  }
  return result;
}

test('file access calls use language-specific evidence and omit arguments', () => {
  const go = signals('Go', [
    'db.open("ignored")', 'cipher.Open(nil)', 'open("ignored")',
    'os.OpenFile("hidden", flag, mode)', 'os.ReadFile("hidden")', 'os.WriteFile("hidden", data, mode)',
    'os.Create("hidden")', 'os.MkdirAll("hidden", mode)', 'os.Open("hidden")', 'os.ReadDir("hidden")',
  ]);
  assert.deepEqual(go.map(item => item.line), [4, 5, 6, 7, 8, 9, 10]);
  assert.ok(go.every(item => item.kind === 'filesystem'));
  assert.doesNotMatch(JSON.stringify(go), /hidden|ignored/u);
  const python = signals('Python', [
    'def open(name):', '    return db.open(name)', 'with open("hidden") as f:', '    text = f.read()',
  ]);
  assert.deepEqual(python, [{ kind: 'filesystem', label: 'open', line: 3 }]);
  const dotnet = signals('C#', [
    'cache.open("ignored");', 'File.ReadAllText("hidden");', 'System.IO.File.WriteAllBytesAsync("hidden", data);',
  ]);
  assert.deepEqual(dotnet.map(item => item.line), [2, 3]);
  assert.ok(dotnet.every(item => item.kind === 'filesystem'));
});

test('Node file imports survive without treating UI, key-value or crypto operations as file access', () => {
  const found = signals('JavaScript', [
    'window.open("hidden");', 'open("hidden");', 'cipher.open(blob);', 'kv.open();',
    'const fs = require("node:fs");', 'import { open } from "node:fs/promises";',
    'await open(file);', 'File.ReadAllText(path);', 'os.ReadFile(path);',
  ]);
  assert.deepEqual(found, [
    { kind: 'filesystem', label: 'node:fs', line: 5 },
    { kind: 'filesystem', label: 'node:fs/promises', line: 6 },
  ]);
});

test('browser HTTP and streaming constructors omit object methods, strings, comments and URLs', () => {
  const found = signals('TypeScript', [
    'db.fetch();', 'db?.fetch();', 'db . fetch();', 'function fetch(url) {}',
    '/* new EventSource("hidden") */', 'const note = "new WebSocket(hidden)";',
    'await fetch("hidden");', 'window.fetch("hidden");', 'globalThis.fetch("hidden");',
    'new WebSocket("hidden");', 'new window.EventSource("hidden");', 'new EventSource("hidden");',
    'socket.WebSocket();', 'new mock.EventSource();',
  ]);
  assert.deepEqual(found.map(item => [item.kind, item.label, item.line]), [
    ['http', 'fetch', 7], ['http', 'fetch', 8], ['http', 'fetch', 9],
    ['network', 'WebSocket', 10], ['network', 'EventSource', 11], ['network', 'EventSource', 12],
  ]);
  assert.deepEqual(signals('Go', ['func fetch() {}', 'client.fetch()', 'EventSource()']), []);
});

test('NATS module and scoped SDK imports are messaging evidence only for matching package paths', () => {
  const found = signals('JavaScript', [
    'import "@nats-io/jetstream";', 'import "@nats-io/transport-node";', 'import "@nats-io/kv";',
    'import "@nats-io-extra/kv";', 'import "nats";',
  ]);
  assert.deepEqual(found.map(item => item.line), [1, 2, 3, 5]);
  assert.ok(found.every(item => item.kind === 'messaging'));
  assert.deepEqual(signals('Go', ['import "github.com/nats-io/nats.go"', 'import "github.com/nats-io/natsXgo"']),
    [{ kind: 'messaging', label: 'github.com/nats-io/nats.go', line: 1 }]);
});
