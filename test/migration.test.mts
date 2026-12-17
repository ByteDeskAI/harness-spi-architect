import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Workspace } from '../lib/workspace.mts';
import { apply, plan, status, rollback, switchProvider, check } from '../lib/migration.mts';
import { generate, validateSpec } from '../lib/blueprint.mts';
import example from '../examples/quote/plan.json' with { type: 'json' };

function exampleWorkspace(t: TestContext): Workspace {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'architect-case-'));
  t.after(() => fs.rmSync(temp, { force: true, recursive: true }));
  fs.cpSync(new URL('../examples/quote/', import.meta.url), temp, { recursive: true });
  return new Workspace(temp);
}
function checkout(ws: Workspace): number {
  return Number(
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import {checkout} from './checkout.mts'; console.log(await checkout(6))",
      ],
      { cwd: ws.root, encoding: 'utf8' },
    ),
  );
}
function setup(ws: Workspace): void {
  const result = plan(ws, example);
  assert.equal(result.changes[0]?.to, './.harness-spi/pricing/port.mts');
  assert.ok(!fs.existsSync(path.join(ws.root, '.harness-spi')));
  apply(ws, { spec: example, planId: result.planId });
}
test('real caller follows baseline, switches, and returns byte-for-byte to its old import', (t) => {
  const ws = exampleWorkspace(t);
  const before = ws.read('checkout.mts');
  assert.equal(checkout(ws), 750);
  setup(ws);
  assert.equal(checkout(ws), 750);
  assert.ok(check(ws, 'pricing', 'verify').ok);
  assert.ok(switchProvider(ws, 'pricing', 'candidate').ok);
  assert.equal(status(ws, 'pricing').binding, 'candidate');
  assert.equal(checkout(ws), 750);
  assert.ok(switchProvider(ws, 'pricing', 'baseline').ok);
  assert.ok(rollback(ws, 'pricing').ok);
  assert.equal(ws.read('checkout.mts'), before);
  assert.equal(checkout(ws), 750);
  assert.ok(!fs.existsSync(ws.path('.harness-spi/pricing')));
});
test('drift and missing or replayed plan IDs cannot overwrite a workspace', (t) => {
  const ws = exampleWorkspace(t),
    other = exampleWorkspace(t);
  const { planId } = plan(ws, example);
  assert.throws(() => apply(ws, { spec: example }), /planId/);
  assert.throws(() => apply(other, { spec: example, planId }), /planId/);
  fs.appendFileSync(ws.path('checkout.mts'), '\n');
  assert.throws(() => apply(ws, { spec: example, planId }), /stale/);
  setup(ws);
  fs.appendFileSync(ws.path('checkout.mts'), '// changed\n');
  assert.deepEqual(status(ws, 'pricing').drift, ['checkout.mts']);
  assert.throws(() => rollback(ws, 'pricing'), /drift/);
  assert.throws(() => switchProvider(ws, 'pricing', 'candidate'), /drift/);
  assert.ok(ws.read('checkout.mts').endsWith('// changed\n'));
});
test('a wrong implementation leaves the baseline and caller intact', (t) => {
  const ws = exampleWorkspace(t);
  fs.writeFileSync(ws.path('replacement.mts'), ws.read('replacement.mts').replace('125', '99'));
  setup(ws);
  assert.equal(switchProvider(ws, 'pricing', 'candidate').ok, false);
  assert.equal(status(ws, 'pricing').binding, 'baseline');
  assert.equal(checkout(ws), 750);
});
test('external generation refuses in-process modules and requires a host to wire isolated transport', (t) => {
  const ws = exampleWorkspace(t);
  assert.throws(() => plan(ws, { ...example, boundary: 'external' }), /External/);
  const spec = { name: 'prices', symbol: 'quote', boundary: 'external', fixtures: example.fixtures };
  const preview = plan(ws, spec);
  assert.equal(preview.requiresHost, true);
  apply(ws, { spec, planId: preview.planId });
  assert.equal(check(ws, 'prices', 'verify').ok, false);
  assert.equal(ws.current('.harness-spi/prices/port.mts'), null);
  assert.ok(rollback(ws, 'prices').ok);
});
test('reject traversal, links, ambiguous rewrites, malformed schemas and injected names', (t) => {
  const ws = exampleWorkspace(t);
  for (const bad of [
    { source: '../legacy.mts' },
    { symbol: 'f(){}' },
    { name: './x' },
    { consumers: ['legacy.mts'] },
    { fixtures: [{ input: { password: 'sample' }, output: { ok: true } }] },
  ]) {
    assert.throws(() => plan(ws, { ...example, ...bad }));
  }
  fs.appendFileSync(ws.path('checkout.mts'), ws.read('checkout.mts'));
  assert.throws(() => plan(ws, example), /standalone/);
  fs.symlinkSync(ws.path('legacy.mts'), ws.path('linked.mts'));
  assert.throws(() => plan(ws, { ...example, source: 'linked.mts' }), /link/);
  fs.symlinkSync(ws.root, ws.path('.harness-spi'), 'dir');
  assert.throws(() => plan(ws, example), /link/);
});
test('generated TCK covers required behavior and unknown operations', () => {
  const files = generate(validateSpec(example), 'baseline');
  const suite = files.find((item) => item.file.endsWith('tck.json'))!;
  assert.match(suite.content, /UNSUPPORTED_OP/);
  assert.match(suite.content, /"enum"/);
});

test('reject oversized receipts, generated TCK files and unsupported path lengths before writing', (t) => {
  const ws = exampleWorkspace(t);
  const huge = { ...example, fixtures: [{ input: { units: 2 }, output: { body: 'x'.repeat(540000) } }] };
  assert.throws(() => plan(ws, huge), /1 MiB/);
  assert.throws(() => validateSpec({ ...example, source: 'a'.repeat(237) + '.mts' }), /source path/);
  assert.equal(ws.current('.harness-spi/pricing/receipt.json'), null);
});

test('planning cannot target exports that exist only inside comments or strings', (t) => {
  const ws = exampleWorkspace(t);
  const source = ws.read('legacy.mts');
  for (const fake of ['/*\n' + source + '\n*/', '`\n' + source + '\n`']) {
    fs.writeFileSync(ws.path('legacy.mts'), fake);
    assert.throws(() => plan(ws, example), /expected one exported async function/);
  }
});

test('supports nested, optional, nullable, and array fixtures through plan, apply, verify, switch, and rollback', (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'architect-rich-'));
  t.after(() => fs.rmSync(temp, { force: true, recursive: true }));
  const ws = new Workspace(temp);
  fs.writeFileSync(
    path.join(temp, 'legacy.mts'),
    `export interface Line { sku: string; qty: number; }
export interface Cart { items: Line[]; coupon?: string; note: string | null; }
export interface Summary { total: number; meta: { discounted: boolean }; tags: string[]; }
export async function price(cart: Cart): Promise<Summary> {
  const base = cart.items.reduce((acc, item) => acc + item.qty * 100, 0);
  const discounted = Boolean(cart.coupon);
  return { total: discounted ? base - 50 : base, meta: { discounted }, tags: cart.items.map((i) => i.sku) };
}
`,
  );
  fs.writeFileSync(
    path.join(temp, 'replacement.mts'),
    `export interface Line { sku: string; qty: number; }
export interface Cart { items: Line[]; coupon?: string; note: string | null; }
export interface Summary { total: number; meta: { discounted: boolean }; tags: string[]; }
export async function price(cart: Cart): Promise<Summary> {
  let total = 0;
  const tags: string[] = [];
  for (const item of cart.items) { total += item.qty * 100; tags.push(item.sku); }
  const discounted = cart.coupon !== undefined;
  if (discounted) total -= 50;
  return { total, meta: { discounted }, tags };
}
`,
  );
  fs.writeFileSync(
    path.join(temp, 'app.mts'),
    `import { price } from './legacy.mts';
export async function run(): Promise<number> {
  return (await price({ items: [{ sku: 'pro', qty: 2 }], coupon: 'SAVE', note: null })).total;
}
`,
  );
  const spec = {
    name: 'cart-pricing',
    symbol: 'price',
    source: 'legacy.mts',
    candidate: 'replacement.mts',
    consumers: ['app.mts'],
    fixtures: [
      {
        input: { items: [{ sku: 'pro', qty: 2 }], coupon: 'SAVE', note: 'vip' },
        output: { total: 150, meta: { discounted: true }, tags: ['pro'] },
      },
      {
        input: { items: [{ sku: 'std', qty: 1 }], note: null },
        output: { total: 100, meta: { discounted: false }, tags: ['std'] },
      },
    ],
  };
  const preview = plan(ws, spec);
  apply(ws, { spec, planId: preview.planId });
  assert.equal(check(ws, 'cart-pricing', 'verify').ok, true);
  assert.equal(switchProvider(ws, 'cart-pricing', 'candidate').ok, true);
  const out = Number(
    execFileSync(process.execPath, ['--input-type=module', '-e', "import { run } from './app.mts'; console.log(await run());"], {
      cwd: temp,
      encoding: 'utf8',
    }),
  );
  assert.equal(out, 150);
  assert.equal(rollback(ws, 'cart-pricing').ok, true);
});

test('rewrites multi-symbol and aliased named imports with leading block comments and restores byte-for-byte on rollback', (t) => {
  const ws = exampleWorkspace(t);
  fs.appendFileSync(ws.path('legacy.mts'), '\nexport function formatCents(c: number): string { return "$" + c; }\n');
  const consumerBefore = [
    '/*',
    ' * Leading block comment',
    ' */',
    "import { formatCents, quote as calcQuote } from './legacy.mts';",
    'export async function checkout(units: number): Promise<string> {',
    '  const result = await calcQuote({ units });',
    '  return formatCents(result.cents);',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(ws.path('checkout.mts'), consumerBefore);

  const preview = plan(ws, example);
  apply(ws, { spec: example, planId: preview.planId });
  const after = ws.read('checkout.mts');
  assert.match(after, /import \{ formatCents \} from '\.\/legacy\.mts';/);
  assert.match(after, /import \{ quote as calcQuote \} from '\.\/\.harness-spi\/pricing\/port\.mts';/);

  const runCheckout = (): string =>
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', "import { checkout } from './checkout.mts'; console.log(await checkout(6));"],
      { cwd: ws.root, encoding: 'utf8' },
    ).trim();
  assert.equal(runCheckout(), '$750');
  assert.equal(switchProvider(ws, 'pricing', 'candidate').ok, true);
  assert.equal(runCheckout(), '$750');
  assert.equal(rollback(ws, 'pricing').ok, true);
  assert.equal(ws.read('checkout.mts'), consumerBefore);
  assert.equal(runCheckout(), '$750');
});

test('migration accepts only import preambles and refuses corrupt rollback instructions', (t) => {
  const ws = exampleWorkspace(t);
  const file = ws.path('checkout.mts');
  const original = ws.read('checkout.mts');
  for (const prefix of ['/* start\n*/ run()', '/* ok */ run()', 'const live=true', 'import bad']) {
    fs.writeFileSync(file, prefix + '\n' + original);
    assert.throws(() => plan(ws, example), /leading/);
  }
  for (const names of ['', 'quote as 1', 'other']) {
    fs.writeFileSync(file, original.replace('quote', names));
    assert.throws(() => plan(ws, example), /import/);
  }
  const preamble = [
    '#!/usr/bin/env node',
    '/* header',
    ' */ // end',
    "'use strict';",
    '// utilities',
    '',
    "import './side.mts';",
    'import {',
    ' more',
    "} from './utils.mts';",
    '',
  ].join('\n');
  const text = preamble + original.replace('{ quote }', '{ other, quote }');
  fs.writeFileSync(file, text);
  setup(ws);
  assert.throws(() => plan(ws, example), /exists|installed|migration/i);
  assert.throws(() => switchProvider(ws, 'pricing', 'other'), /Select/);
  assert.deepEqual(switchProvider(ws, 'pricing', 'baseline').files, []);
  const record = '.harness-spi/pricing/receipt.json';
  const raw = ws.read(record);
  const receipt: unknown = JSON.parse(raw);
  assert.ok(receipt && typeof receipt === 'object' && 'slots' in receipt && Array.isArray(receipt.slots));
  for (const update of [
    { version: 2 },
    { binding: 'invalid' },
    { slots: {} },
    { inputs: {} },
    { slots: [{ index: -1 }] },
    { original: [] },
  ]) {
    fs.writeFileSync(ws.path(record), JSON.stringify({ ...receipt, ...update }, null, 2) + '\n');
    assert.throws(() => status(ws, 'pricing'), /receipt|slot/i);
  }
  const slot: unknown = receipt.slots[0];
  assert.ok(slot && typeof slot === 'object');
  for (const change of [{ index: 5 }, { before: 'modified' }]) {
    fs.writeFileSync(
      ws.path(record),
      JSON.stringify({ ...receipt, slots: [{ ...slot, ...change }] }, null, 2) + '\n'
    );
    assert.deepEqual(status(ws, 'pricing').drift, ['checkout.mts']);
  }
  fs.writeFileSync(ws.path(record), raw);
  fs.appendFileSync(ws.path('legacy.mts'), '\n');
  fs.appendFileSync(ws.path('.harness-spi/pricing/port.mts'), '\n');
  fs.writeFileSync(file, ws.read('checkout.mts').replace("import { other } from './legacy.mts';", ''));
  assert.deepEqual(status(ws, 'pricing').drift, [
    'provider sources',
    '.harness-spi/pricing/port.mts',
    'checkout.mts',
  ]);
});

test('generated validators handle nullable array elements inferred from successive samples', () => {
  const spec = validateSpec({
    ...example,
    fixtures: [[], [], [1, null], [null, 2], [3]].map((values) => ({ input: { values }, output: { ok: true } })),
  });
  const files = generate(spec, 'baseline');
  assert.match(files.map((f) => f.content).join('\n'), /number \| null/);
  for (const inputs of [[{}], [{ a: 1 }, { b: 2 }]]) {
    assert.throws(
      () => validateSpec({ ...example, fixtures: inputs.map((input) => ({ input, output: { ok: true } })) }),
      /field|shapes/
    );
  }
  const baseline = validateSpec({
    name: 'pricing',
    symbol: 'quote',
    source: 'legacy.mts',
    fixtures: example.fixtures,
  });
  assert.throws(() => generate(baseline, 'candidate'), /candidate/);
});

test('nested fixture merging preserves null-only fields and rejects incompatible leaf types', () => {
  const fixtures = [
    { values: [1], empty: null },
    { values: [2, null], empty: null },
  ].map((input) => ({ input, output: { ok: true } }));
  const source = generate(validateSpec({ ...example, fixtures }), 'baseline')
    .map((f) => f.content)
    .join('\n');
  assert.match(source, /=== null/);
  assert.match(source, /number \| null/);
  for (const value of ['text', [1], { n: 2 }]) {
    assert.throws(
      () =>
        validateSpec({ ...example, fixtures: [1, value].map((n) => ({ input: { n }, output: { ok: true } })) }),
      /shapes/
    );
  }
});
