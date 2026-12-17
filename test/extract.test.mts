import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { definitions, validateSpec } from '../lib/blueprint.mts';
import { extract } from '../lib/extract.mts';
import { digest, Workspace } from '../lib/workspace.mts';

const args = { name: 'calculate-total', symbol: 'total', source: 'src/order.mts' };

function project(t: TestContext, source: string): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'spi-extract-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, args.source), source);
  return new Workspace(root);
}

test('extracts a private draft with line evidence, import hints and synthetic placeholders only', t => {
  const source = [
    "throw new Error('source must never execute');",
    'export interface Cart {',
    '  readonly amount: number',
    '  currency: string;',
    '}',
    'type Price = { total: number, valid: boolean };',
    'export async function total(cart: Cart): Promise<Price> {',
    '  return { total: cart.amount / 2, valid: true };',
    '}',
  ].join('\r\n');
  const ws = project(t, source);
  writeFileSync(join(ws.root, 'page.ts'), "// browser\nimport { total } from './src/order.mts';");
  writeFileSync(join(ws.root, 'ignored.ts'), "import { total } from './src/order.mts';");
  writeFileSync(join(ws.root, '.harness-spiignore'), 'ignored.ts\n');
  const before = readdirSync(ws.root);
  const draft = extract(ws, args);
  assert.deepEqual(extract(ws, args), draft);
  assert.equal(draft.evidence.sha256, digest(source));
  assert.equal(draft.evidence.line, 7);
  assert.equal(draft.evidence.parameter, 'cart');
  assert.equal(draft.evidence.input.kind, 'interface');
  assert.equal(draft.evidence.input.line, 2);
  assert.equal(draft.evidence.input.fields[0]?.line, 3);
  assert.equal(draft.evidence.output.name, 'Price');
  assert.equal(draft.evidence.output.kind, 'type');
  assert.deepEqual(draft.evidence.imports, [{ file: 'page.ts', line: 2 }]);
  assert.deepEqual(draft.consumers, ['page.ts']);
  assert.deepEqual(draft.spec.consumers, []);
  assert.equal(draft.truncated, false);
  assert.equal(draft.requiresReview, true);
  assert.equal(draft.placeholders, true);
  assert.deepEqual(draft.spec.fixtures, [{
    input: { amount: 0, currency: 'REVIEW_ME' }, output: { total: 0, valid: false },
  }]);
  assert.equal(draft.contract.id, 'local/calculate-total@1');
  assert.equal(draft.contract.namespace, 'local');
  assert.deepEqual(draft.contract.operations.total?.inputSchema, {
    type: 'object', properties: { amount: { type: 'number' }, currency: { type: 'string' } },
    additionalProperties: false, required: ['amount', 'currency'],
  });
  assert.deepEqual(definitions(validateSpec(draft.spec)), { contract: draft.contract, tck: draft.tck });
  assert.doesNotMatch(JSON.stringify(draft), /must never execute/);
  assert.deepEqual(before, readdirSync(ws.root));
  assert.equal(existsSync(join(ws.root, '.harness-spi')), false);
});

test('handles inline shapes, line breaks and quotes while skipping decoy declarations', t => {
  const ws = project(t, [
    '/* export async function total(p: Unknown): Promise<Other> {} */',
    'const s = "export async function total(x: P): Promise<P> {}";',
    '// function total(p: Empty): Bad {}',
    'export async function total(',
    '  input: { readonly cents: number; /* note */ enabled: boolean },',
    '): Promise<{ text: string }> {',
    '  return { text: "private data" };',
    '}',
  ].join('\n'));
  const draft = extract(ws, args);
  assert.equal(draft.evidence.line, 4);
  assert.equal(draft.evidence.input.kind, 'inline');
  assert.equal(draft.evidence.output.kind, 'inline');
  assert.deepEqual(draft.spec.fixtures[0]?.input, { cents: 0, enabled: false });
  assert.doesNotMatch(JSON.stringify(draft), /private data/);
});

test('extracts nested objects, optional fields, nullable fields, arrays, and string-literal unions', t => {
  const source = [
    'interface LineItem { sku: string; qty: number; }',
    'export interface OrderInput {',
    '  readonly customerId: string;',
    '  currency: "usd" | "eur";',
    '  items: readonly LineItem[];',
    '  coupon?: string;',
    '  note: string | null;',
    '}',
    'export interface OrderOutput {',
    '  totalCents: number;',
    '  tags: Array<string>;',
    '  breakdown: { subtotal: number; discount?: number };',
    '  warning: string | null;',
    '}',
    'export async function priceOrder(order: OrderInput): Promise<OrderOutput> {',
    '  return { totalCents: 0, tags: [], breakdown: { subtotal: 0 }, warning: null };',
    '}',
  ].join('\n');
  const ws = project(t, source);
  const draft = extract(ws, { name: 'price-order', symbol: 'priceOrder', source: args.source });
  assert.equal(draft.spec.fixtures.length, 2);
  assert.deepEqual(draft.spec.fixtures[0]?.input, {
    customerId: 'REVIEW_ME',
    currency: 'usd',
    items: [{ sku: 'REVIEW_ME', qty: 0 }],
    coupon: 'REVIEW_ME',
    note: 'REVIEW_ME',
  });
  assert.deepEqual(draft.spec.fixtures[1]?.input, {
    customerId: 'REVIEW_ME',
    currency: 'usd',
    items: [{ sku: 'REVIEW_ME', qty: 0 }],
    note: null,
  });
  const inSchema = draft.contract.operations.priceOrder?.inputSchema;
  assert.deepEqual(inSchema?.required, ['currency', 'customerId', 'items', 'note']);
  assert.deepEqual(inSchema?.properties?.note, { type: ['string', 'null'] });
  assert.equal(inSchema?.properties?.items?.type, 'array');
  assert.deepEqual(definitions(validateSpec(draft.spec)), { contract: draft.contract, tck: draft.tck });
});

test('declines unsupported, ambiguous and sensitive shapes instead of guessing', t => {
  const ws = project(t, '');
  const plain = 'export async function total(p: Cart): Promise<{ result: number }> { return p; }';
  for (const source of [
    'type Cart = { id: string } & { extra: string };' + plain,
    'interface Cart extends Parent { id: string }' + plain,
    'interface Cart { x: string } interface Cart { y: string }' + plain,
    'interface Cart { x: string, x: number }' + plain,
    'interface Cart { value: string | number }' + plain,
    'interface Cart { self: Cart }' + plain,
    'interface Cart { apiKey: string }' + plain,
    'interface Cart { nested: { password: string } }' + plain,
    'interface Cart { constructor: string }' + plain,
    "import type { Cart } from './other';" + plain,
    'export async function total(p: Cart): Promise<Cart>;' + plain,
    'export async function total<T>(p: T): Promise<T> {return p;}',
    'export async function total(a:{n:number}, b:{n:number}): Promise<{n:number}> { return b; }',
    'export async function total(p: {n:number}): {n:number} {return p;}',
    "const placeholder = '" + plain + "';",
    'namespace Example { ' + plain + ' }',
    '/* ' + plain,
  ]) {
    writeFileSync(join(ws.root, args.source), source);
    assert.throws(() => extract(ws, args), /Unsupported|non-sensitive|Invalid field/u, source);
  }
});

test('honors workspace paths, linked sources and ignored files', t => {
  const ws = project(t, 'export async function total(p:{n:number}):Promise<{n:number}>{return p;}');
  for (const source of ['../src/order.mts', 'src/order.mjs', '/tmp/x.ts', 'src/absent.ts']) {
    assert.throws(() => extract(ws, { ...args, source }));
  }
  if (process.platform !== 'win32') {
    symlinkSync('order.mts', join(ws.root, 'src/link.mts'));
    assert.throws(() => extract(ws, { ...args, source: 'src/link.mts' }), /link/u);
  }
  writeFileSync(join(ws.root, '.gitignore'), 'src/order.mts\n');
  assert.throws(() => extract(ws, args), /excluded/u);
});

test('rejects ambiguous signatures, unsafe literals and excessive complexity before drafting', (t) => {
  const ws = project(t, '');
  const declare = (fields: string) => 'export async function total(p: {' + fields + '}): Promise<{ok:boolean}> {}';
  for (const text of [
    ...[
      'readonly {}',
      'readonly Array<number>',
      'readonly number',
      'Box<number>',
      '42',
      'number[][][][][][][]',
      'number & string',
      'null | null',
      "'has spaces'",
      'Array<'.repeat(9) + 'number' + '>'.repeat(9),
      'string b:string',
    ].map((type) => declare('a:' + type)),
    declare(''),
    declare('1:number'),
    declare(Array.from({ length: 129 }, (_, i) => 'f' + i + ':string').join(';')),
    declare('a:number').replace('p:', 'this:'),
    declare('a:string').replace('async ', 'async\n'),
    '}',
    '(',
    "'unfinished",
    '`dynamic ${value}`',
    'x;'.repeat(50001),
  ]) {
    writeFileSync(ws.path(args.source), text);
    assert.throws(() => extract(ws, args), /Unsupported TypeScript declaration/, text.slice(0, 80));
  }
});
test('nested and nullable types produce distinct synthetic examples', (t) => {
  const ws = project(t, '');
  for (const type of [
    "| 'yes' | 'no' | null",
    '{key:string,choice?:string}',
    '{key:string,choice?:string}[]',
    'Array<number|null>',
  ]) {
    writeFileSync(
      ws.path(args.source),
      'const escaped = "a\\"b"; export async function total(p: {field:' + type + '}): Promise<{ok:boolean}> {}'
    );
    const result = extract(ws, args);
    assert.equal(result.spec.fixtures.length, 2);
    assert.notDeepEqual(result.spec.fixtures[0], result.spec.fixtures[1]);
  }
});
