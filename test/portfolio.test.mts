import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { portfolio } from '../lib/portfolio.mts';
import { Workspace, type Fields } from '../lib/workspace.mts';

function fixture(t: TestContext): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'architect-portfolio-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return new Workspace(root);
}
function checkout(ws: Workspace, name: string, manifest?: Fields): string {
  const root = join(ws.root, name);
  mkdirSync(root);
  if (manifest) writeFileSync(join(root, 'capabilities.json'), JSON.stringify(manifest));
  return root;
}

test('coalesces compatible contracts and shared candidates across explicitly selected checkouts', t => {
  const ws = fixture(t);
  const client = checkout(ws, 'checkout', { consumes: [
    { contract: '@team/pricing@1', contractRange: '^1.2.0' },
    { contract: 'stock@0.3', contractRange: '~0.3.1' },
  ] });
  const service = checkout(ws, 'pricing', { provides: [
    { id: 'primary', contract: '@team/pricing@1', contractVersion: '1.3.0', args: ['not-for-the-report'] },
    { id: 'available', contract: 'stock@0.3', contractVersion: '0.3.5' },
  ] });
  for (const path of [client, service]) {
    writeFileSync(join(path, 'index.ts'), 'import "axios";\nthrow Error("never execute");');
    mkdirSync(join(path, '.hidden'));
    writeFileSync(join(path, '.hidden/secret.ts'), 'import "pg";');
    writeFileSync(join(path, '.hidden/module.ts'), 'import "pg";');
  }
  checkout(ws, 'unselected');
  const report = portfolio(ws, { projects: ['pricing', 'checkout'] });
  assert.deepEqual(report, portfolio(ws, { projects: ['checkout', 'pricing'] }));
  assert.deepEqual(report.projects.map(project => [project.name, project.files]), [['checkout', 1], ['pricing', 1]]);
  const cli = execFileSync(process.execPath, [join(import.meta.dirname, '../scripts/architect.mts'),
    'portfolio', '--root', ws.root, '--json', '{"projects":["checkout","pricing"]}'], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(cli), report);
  assert.equal(report.dependencies.length, 2);
  assert.equal(report.dependencies[0]?.providerId, 'primary');
  assert.equal(report.mismatches.length, 0);
  assert.equal(report.gaps.length, 0);
  assert.equal(report.diagram.match(/-->/gu)?.length, 1);
  assert.match(report.diagram, /@team\/pricing@1, stock@0.3/u);
  assert.deepEqual(report.opportunities.find(item => item.id === 'local/http-port@1')?.projects, ['checkout', 'pricing']);
  assert.doesNotMatch(JSON.stringify(report), /never execute|not-for-the-report|unselected|database/u);
  assert.equal(existsSync(join(client, '.harness-spi')), false);
});

test('distinguishes incompatible, unknown, unavailable and project-local declarations', t => {
  const ws = fixture(t);
  checkout(ws, 'shop', { consumes: [
    { contract: 'pricing@1', contractRange: '>=1.2.0' }, { contract: 'stock@1' },
    { contract: 'mailer@1', required: false }, { contract: 'file-port@1' },
    { contract: 'local/quote@1' }, { contract: 'internal@1' },
  ], provides: [{ contract: 'internal@1', contractVersion: '1.0.0' }] });
  checkout(ws, 'backend', { provides: [
    { contract: 'pricing@1', contractVersion: '1.1.0' },
    { contract: 'pricing@2', contractVersion: '2.0.0' },
    { contract: 'stock@1', contractVersion: '2.0.0' },
    { contract: 'mailer@1', contractVersion: '1.0.0', enabled: false },
    { contract: 'file-port@1' }, { contract: 'local/quote@1', contractVersion: '1.0.0' },
  ] });
  checkout(ws, 'legacy');
  const report = portfolio(ws, { projects: ['shop', 'backend', 'legacy'] });
  assert.deepEqual(report.mismatches.map(item => item.status), ['range-mismatch', 'epoch-mismatch', 'invalid-channel']);
  assert.deepEqual(report.gaps.map(item => item.reason), ['incompatible', 'incompatible', 'missing-provider', 'unverified', 'missing-provider']);
  assert.equal(report.gaps[2]?.required, false);
  assert.equal(report.projects.find(project => project.name === 'legacy')?.manifest, 'absent');
  assert.match(report.diagram, /-\.->/u);
  assert.doesNotMatch(report.diagram, /internal|pricing@2/u);
});

test('refuses paths, hidden projects, duplicates, links and malformed declarations', t => {
  const ws = fixture(t);
  const outside = fixture(t);
  checkout(ws, 'plain');
  checkout(ws, '.private');
  const bad = checkout(ws, 'bad', { provides: [{ contract: 'not-a-contract' }] });
  assert.throws(() => portfolio(ws, { projects: ['bad'] }), /declarations/u);
  writeFileSync(join(bad, 'capabilities.json'), '{"token":"sensitive" malformed}');
  assert.throws(() => portfolio(ws, { projects: ['bad'] }), /Invalid or oversized contract declarations in bad/u);
  for (const projects of [[], ['plain', 'plain'], ['.private'], ['../plain'], ['plain/nested'], ['.'], [outside.root],
    ['plain\\nested'], ['absent'], Array.from({ length: 17 }, () => 'plain')]) {
    assert.throws(() => portfolio(ws, { projects }));
  }
  assert.throws(() => portfolio(ws, { projects: ['plain'], root: outside.root }), /Invalid field/u);
  if (process.platform !== 'win32') {
    symlinkSync(outside.root, join(ws.root, 'linked'));
    assert.throws(() => portfolio(ws, { projects: ['linked'] }), /link/u);
    symlinkSync(join(outside.root, 'missing.json'), join(ws.root, 'plain/capabilities.json'));
    assert.throws(() => portfolio(ws, { projects: ['plain'] }), /link/u);
  }
});

test('reports partial coverage without hiding a valid alternate provider', t => {
  const ws = fixture(t);
  const source = checkout(ws, 'consumer', { consumes: [{ contract: 'queue@1' }] });
  writeFileSync(join(source, 'big.ts'), 'x'.repeat(400 * 1024));
  checkout(ws, 'new', { provides: [{ contract: 'queue@2', contractVersion: '2.0.0' }] });
  checkout(ws, 'legacy', { provides: [{ contract: 'queue@1', contractVersion: '1.0.1' }] });
  const report = portfolio(ws, { projects: ['new', 'legacy', 'consumer'] });
  assert.equal(report.truncated, true);
  assert.equal(report.mismatches.length, 1);
  assert.equal(report.gaps.length, 0);
  assert.equal(report.dependencies[0]?.provider, 'legacy');
});
