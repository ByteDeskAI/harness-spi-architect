import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { FixtureRepo } from './fixture-repo.mts';
import { quote } from '../examples/quote/replacement.mts';
import { checkout } from '../examples/quote/checkout.mts';
import { validateSpec, generate, definitions } from '../lib/blueprint.mts';
test('the sample binding preserves prices', async () => {
  for (const units of [0, 2, 6]) assert.equal((await quote({ units })).cents, await checkout(units));
});
test('isolated probe reports closed-shape violations, equality and time limits on its private descriptor', (t) => {
  const repo = new FixtureRepo(t);
  const base = { name: 'lookup', source: 'probe.mjs', candidate: 'other.mjs', symbol: 'lookup' };
  const normal = { list: [1, 2], nested: { label: 'x' }, flag: true, nothing: null };
  const input = { items: [{ label: 'a' }] };
  const run = (binding = 'baseline', mode = 'verify', spec: object = {}) => {
    const result = spawnSync(process.execPath, [resolve('lib/verify-child.mts'), binding, mode], {
      cwd: repo.root,
      env: repo.env,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      input: JSON.stringify({ ...base, fixtures: [{ input, output: normal }], ...spec }),
    });
    return { status: result.status, report: String(result.output[3]) };
  };
  for (const [binding, mode] of [
    ['other', 'verify'],
    ['baseline', 'other'],
  ] as const)
    assert.equal(run(binding, mode).status, 1);
  assert.equal(run('candidate', 'compare', { candidate: undefined }).status, 1);
  repo.put('other.mjs', 'export const lookup = 0');
  assert.match(run('candidate', 'compare').report, /MISSING_EXPORT/);
  const invalid = [
    'null',
    '[]',
    '{...v,extra:true}',
    '{...v,[Symbol()]:true}',
    '{...v,flag:undefined}',
    '{...v,flag:1}',
    '{...v,nothing:0}',
    '{...v,list:[Infinity]}',
    '{...v,list:[,]}',
    '{...v,list:null}',
    '{...v,list:new Proxy([],{})}',
    'new Proxy(v,{})',
    '{...v,nested:{}}',
    '{...v,get nested(){throw Error()}}',
    '{...v,list:Array(600).fill(1)}',
    '{...v,list:Object.setPrototypeOf([],null)}',
  ];
  const values = ['v', '{...v,flag:false}', ...invalid];
  repo.put(
    'probe.mjs',
    `const v=${JSON.stringify(normal)};export function lookup({i,items}){if(!Object.isFrozen(items[0]))throw Error();return [${values.join(',')}][i]}`
  );
  const report = run('baseline', 'verify', {
    fixtures: values.map((_, i) => ({ input: { ...input, i }, output: normal })),
  }).report;
  assert.deepEqual(
    [...report.matchAll(/"code":"(\w+)"/g)].map((x) => x[1]),
    ['PASS', 'WRONG_VALUE', ...invalid.map(() => 'INVALID_OUTPUT')]
  );
  repo.put(
    'probe.mjs',
    'export function lookup({i}) { if(i===3) throw Error(); return i===1 ? {n:1,opt:"ok"} : {n:null,...(i===2?{opt:undefined}:{})}; }'
  );
  const shapes = [{ n: null }, { n: 1, opt: 'ok' }, { n: null }, { n: 2 }];
  const fixtures = shapes.map((output, i) => ({ input: { i }, output }));
  const bench = run('baseline', 'benchmark', { fixtures }).report;
  assert.equal(bench.match(/PASS/g)?.length, 3);
  assert.match(bench, /THREW/);
  repo.put('probe.mjs', 'export function lookup(){return new Promise(()=>setTimeout(()=>{},100))}');
  assert.match(run('baseline', 'verify', { fixtures, timeoutMs: 10 }).report, /TIMEOUT/);
});
test('fixture limits reject invalid shapes before rendering contracts', () => {
  const base = { name: 'lookup', symbol: 'find', fixtures: [{ input: { x: 1 }, output: { x: 1 } }] };
  for (const patch of [
    { source: 'foo//x.ts' },
    { source: 'node_modules/x.ts' },
    { symbol: 'default' },
    { boundary: 'unknown' },
    { source: 'a.ts', consumers: ['a.ts'] },
    { consumers: ['a.js'] },
    { consumers: ['b.ts'] },
    { consumers: 1 },
    { candidate: 'b.ts' },
    { boundary: 'external', consumers: ['b.ts'] },
    { boundary: 'external', candidate: 'x.ts' },
    { timeoutMs: 0 },
    { timeoutMs: 60001 },
    { timeoutMs: 0.3 },
    { fixtures: [] },
    { fixtures: Array(101).fill({}) },
  ])
    assert.throws(() => validateSpec({ ...base, ...patch }));
  for (const input of [
    { x: Infinity },
    { x: undefined },
    { x: Array(65).fill(1) },
    { x: Array(5).fill(Array(64).fill(1)) },
    { x: [[[[[[[1]]]]]]] },
    { x: [] },
    Object.fromEntries(Array.from({ length: 129 }, (_, i) => ['x' + i, i])),
  ])
    assert.throws(() => validateSpec({ ...base, fixtures: [{ input, output: { ok: true } }] }));
  const fixtures = [
    { items: [{ a: null, b: 'x' }], status: null },
    { items: [{ a: [1] }], status: true },
    { items: [], status: false },
  ].map((input) => ({ input, output: input }));
  const spec = validateSpec({ ...base, fixtures });
  assert.ok(definitions(spec).contract);
  assert.ok(generate(spec, 'baseline').length);
});
