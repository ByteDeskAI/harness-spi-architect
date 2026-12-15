import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyze, checkGovernance } from '../lib/analysis.mts';
import { execute } from '../lib/commands.mts';
import { Workspace } from '../lib/workspace.mts';
import { isSnapshot } from '../studio/model.ts';

interface Fixture {
  readonly root: string;
  write(file: string, text: string): void;
}

function project(t: TestContext): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'architect-ranking-'));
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

test('declarations take precedence over generic suggestions without inventing a runtime binding', t => {
  const { root, write } = project(t);
  write('capabilities.json', JSON.stringify({
    provides: [
      { contract: 'agent-messaging@1', id: 'mail', contractVersion: '1.3.0', features: ['status', 'send'], args: ['hidden'] },
      { contract: 'pricing@1', id: 'price', contractVersion: '1.1.0', enabled: false },
      { contract: 'stock@1', contractVersion: '1.0.0' },
      { contract: 'ledger@1', contractVersion: '1.0.0', features: ['read'] },
      { contract: 'policy-guard@1', contractVersion: '1.0.0', features: ['extra'] },
    ],
    consumes: [
      { contract: 'agent-messaging@1', contractRange: '^1.2.0' },
      { contract: 'ledger@1', requiredFeatures: ['write'] },
      { contract: 'stock@1', contractRange: '^1.2.0' },
      { contract: 'harness-discovery@1', required: false },
    ],
  }, null, 2));
  write('app.mjs', 'import "nats";\nimport "node:fs";');
  const report = analyze(root);
  const top = report.recommendations[0];
  assert.equal(top?.id, 'agent-messaging@1');
  assert.equal(top.action, 'reuse');
  assert.equal(top.evidence[0]?.line, 4);
  assert.equal(top.evidence.length, 2);
  assert.ok(report.recommendations.slice(1, 6).every(item => item.action === 'review'));
  assert.equal(report.recommendations.filter(item => item.id === 'policy-guard@1').length, 1);
  assert.ok(!report.recommendations.some(item => item.id === 'local/messaging-port@1'));
  assert.doesNotMatch(JSON.stringify(report), /hidden/);
  assert.ok(isSnapshot(report));
  const ws = new Workspace(root);
  for (const command of ['analyze', 'studio', 'assess', 'design']) {
    const result = execute(command, {}, ws);
    const view = 'assessment' in result ? result.assessment : result;
    assert.ok('recommendations' in view && 'declarations' in view);
    assert.deepEqual(view.recommendations, report.recommendations);
    assert.deepEqual(view.declarations, report.declarations);
  }
});

test('cycles and operational signals outrank a widely shared pure helper and test-only imports', t => {
  const { root, write } = project(t);
  write('a.js', 'import "./b.js";');
  write('b.js', 'import "./a.js";');
  write('net.js', 'import "node:net";');
  write('plain.js', 'export {};');
  write('fake.js', 'export {};');
  write('lib/testing/index.js', 'export * from "../../fake.js";');
  for (let n = 0; n < 24; n++) {
    write('source/' + n + '.js', 'import "../plain.js";\nimport "../net.js";');
    write('test/' + n + '.js', 'import "../fake.js";\nimport "pg";');
  }
  const report = analyze(root);
  const names = report.recommendations.map(r => r.title);
  assert.ok(names.includes('plain.js') && names.includes('a.js') && names.includes('net.js'));
  assert.ok(names.indexOf('a.js') < names.indexOf('plain.js'));
  assert.ok(names.indexOf('net.js') < names.indexOf('plain.js'));
  assert.ok(!names.includes('fake.js') && !names.includes('Persistence'));
  assert.equal(checkGovernance(report, [{ from: 'test/**', to: 'fake.js' }]).violations.length, 24);
  assert.match(report.diagrams.dependencies, /"b.js"/u);
});

test('invalid declarations fail closed and unsupported declarations stay distinct from missing source', t => {
  const { root, write } = project(t);
  write('capabilities.json', '{"provides":[{"contract":"invalid raw value"}]}');
  write('app.ts', 'import "./types.d.ts";\nimport "./credentials";\nimport "./missing";');
  const result = analyze(root);
  assert.equal(result.declarations, null);
  assert.deepEqual(result.unresolved, { excluded: 1, unsupported: 1, missing: 1 });
  assert.ok(result.warnings.some(w => w.includes('capabilities.json')));
  assert.doesNotMatch(JSON.stringify(result), /invalid raw value/u);
  assert.equal(checkGovernance(result, []).ok, false);
  assert.equal(isSnapshot({ ...result, recommendations: [{ ...result.recommendations[0], action: 'wrong' }] }), false);
});
