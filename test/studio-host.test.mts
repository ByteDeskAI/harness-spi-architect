/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { App } from '@modelcontextprotocol/ext-apps';
import { placeholder } from '../studio/embed.mts';
interface Page {
  window: Window & typeof globalThis;
}
interface ToolResponse {
  isError?: boolean;
  structuredContent?: object;
}
test('Studio host navigates evidence, package callers, governance previews and failed refreshes', async (t) => {
  const dom: unknown = createRequire(resolve('site/package.json'))('jsdom');
  assert.ok(dom && typeof dom === 'object' && 'JSDOM' in dom && typeof dom.JSDOM === 'function');
  const Browser = dom.JSDOM as new (source: string, opts: { url: string }) => Page;
  const { window } = new Browser(readFileSync('studio/shell.html', 'utf8').replace('<!--DATA-->', placeholder), {
    url: 'https://example.org/',
  });
  t.after(() => window.close());
  const { document, localStorage, HTMLElement, HTMLButtonElement } = window;
  Object.assign(globalThis, { window, document, HTMLElement, HTMLButtonElement });
  Object.defineProperty(globalThis, 'localStorage', { value: localStorage, configurable: true });
  Object.defineProperty(window, 'parent', { value: {} });
  let send: (response: ToolResponse) => void = () => assert.fail('missing receiver');
  let reply: ToolResponse | undefined;
  t.mock.method(App.prototype, 'connect', async function (this: App) {
    const receiver = this.ontoolresult;
    assert.ok(receiver);
    send = (response) => receiver({ content: [], ...response });
  });
  t.mock.method(App.prototype, 'callServerTool', async () => {
    if (!reply) throw Error('offline');
    return reply;
  });
  await import('../studio/main.ts');
  await tick();
  const text = () => document.body.textContent ?? '';
  const click = (selector: string) => {
    const node = document.querySelector(selector);
    assert.ok(node instanceof HTMLElement, selector);
    node.click();
  };
  const tab = (view: string) => {
    const node = [...document.querySelectorAll('#views button')].find((x) => x.textContent === view);
    assert.ok(node instanceof HTMLElement);
    node.click();
  };
  assert.match(text(), /Waiting for analysis/);
  click('#theme');
  assert.equal(localStorage.getItem('architect-theme'), 'light');
  click('#theme');
  send({ isError: true });
  assert.match(text(), /could not scan/);
  click('#refresh');
  await tick();
  assert.match(text(), /Unable to refresh/);
  reply = { structuredContent: {} };
  click('#refresh');
  await tick();
  assert.match(text(), /No valid/);
  const empty = {
    languages: [],
    frameworks: [],
    files: [],
    edges: [],
    cycles: [],
    recommendations: [],
    integrations: [],
    truncated: false,
    warnings: [],
    diagrams: { dependencies: '', context: '' },
  };
  reply = { structuredContent: empty };
  click('#refresh');
  await tick();
  assert.match(text(), /No supported/);
  for (const view of ['Review', 'Boundaries', 'Contracts', 'Map']) tab(view);
  const ev = { file: 'app.ts', line: 1, symbol: 'call' };
  const candidate = { id: 'case@1', title: 'Case', rationale: 'Example', score: 90 };
  const report = {
    ...empty,
    files: [
      { path: 'app.ts', language: 'TypeScript', lines: 2 },
      { path: 'pkg/main.go', language: 'Go', lines: 3 },
      { path: 'Sources/X.swift', swiftTarget: { name: 'Sample', path: 'Sources' }, language: 'Swift', lines: 4 },
      { path: 'Package.swift', swiftPackage: 'Demo', language: 'Swift', lines: 2 },
    ],
    edges: [
      ...Array.from({ length: 8 }, (_, line) => ({
        from: 'app.ts',
        to: 'pkg',
        kind: 'local',
        line,
        dynamic: line % 2 === 0,
        typeOnly: line === 1,
      })),
      { from: 'pkg/main.go', to: 'Sources', specifier: 'Sample', line: 2, kind: 'local' },
      { from: 'Sources/X.swift', to: 'Foundation', kind: 'external', line: 3 },
      { from: 'app.ts', to: 'other', kind: 'unresolved', resolutionReason: 'missing', line: 1 },
      { from: 'app.ts', to: 'x.css', kind: 'local', targetOnly: 'asset', line: 4 },
      { from: 'app.ts', to: 'safe', kind: 'local', targetOnly: 'protected', line: 5 },
    ],
    recommendations: [
      { ...candidate, evidence: [{ ...ev, file: 'capabilities.json' }], action: 'reuse' },
      { ...candidate, id: 'next', evidence: [ev] },
    ],
    contractSites: [{ ...ev, contract: 'case@1', kind: 'consumer' }],
    processCalls: [ev],
    integrations: [{ name: 'Demo', kind: 'http', evidence: [ev] }],
    cycles: [['app.ts', 'pkg']],
    cycleReviews: [{ members: ['app.ts'], containsStaticCycle: true, dynamicImports: [ev], typeImports: [ev] }],
    reviewedSources: ['app.ts'],
    truncated: true,
    warnings: ['partial'],
  };
  send({ structuredContent: { analysis: report } });
  assert.match(text(), /Coverage is incomplete/);
  const picker = document.querySelector('select')!,
    search = document.querySelector('input')!;
  for (const option of [...picker.options]) {
    picker.value = option.value;
    picker.dispatchEvent(new window.Event('change'));
    document.querySelector<HTMLButtonElement>('.more')?.click();
  }
  search.value = 'nothing';
  search.dispatchEvent(new window.Event('input'));
  assert.ok(picker.disabled);
  search.value = 'sample';
  search.dispatchEvent(new window.Event('input'));
  assert.equal(picker.value, 'Sources');
  search.value = 'app';
  search.dispatchEvent(new window.Event('input'));
  click('button.node');
  assert.equal(picker.value, 'pkg');
  tab('Boundaries');
  assert.match(text(), /Foundation/);
  tab('Contracts');
  assert.match(text(), /Source evidence/);
  click('button.reference');
  tab('Review');
  assert.match(text(), /Includes a static cycle/);
  assert.match(text(), /architect_govern/);
  for (const select of document.querySelectorAll('select')) {
    select.selectedIndex = 1;
    select.dispatchEvent(new window.Event('change'));
  }
  click('button.reference');
  assert.ok(document.querySelector('#panel input'));
  const paths = ['a.ts', 'b.ts', 'c.ts'];
  send({
    structuredContent: {
      ...empty,
      files: paths.map((path) => ({ path, language: 'TypeScript', lines: 1 })),
      recommendations: report.recommendations,
      cycles: paths.map((path) => [path]),
      cycleReviews: paths
        .slice(0, 2)
        .map((path, index) => ({
          members: [path],
          containsStaticCycle: false,
          typeImports: index ? [ev] : [],
          dynamicImports: [],
        })),
      edges: [{ from: 'a.ts', kind: 'unresolved', to: 'unknown', line: 1 }],
    },
  });
  tab('Review');
  assert.match(text(), /Requires dynamic imports/);
  assert.match(text(), /Check type-only imports/);
  tab('Contracts');
  assert.doesNotMatch(text(), /Source evidence/);
  tab('Map');
  assert.equal(document.querySelector('input')?.placeholder, 'Filter by path');
});

import { spawnSync } from 'node:child_process';
test('Studio reports malformed snapshots and missing shells without connecting to a host', () => {
  for (const [value, expected] of [
    ['null', /Open Studio/],
    ['{}', /does not match/],
    ['{', /incomplete/],
    ['missing', /Studio is missing/],
  ] as const) {
    const script = `
 import {JSDOM} from 'jsdom';
 import {readFileSync} from 'node:fs';
 const {window}=new JSDOM(readFileSync('../studio/shell.html','utf8').replace('<!--DATA-->',${JSON.stringify(value === 'missing' ? '' : placeholder.replace('null', value))}),{url:'https://example.org/'});
 const {document,HTMLElement,HTMLButtonElement,localStorage}=window;
 Object.assign(globalThis,{window,document,HTMLElement,HTMLButtonElement});
 Object.defineProperty(globalThis,'localStorage',{value:localStorage,configurable:true});
 try{await import('../studio/main.ts');console.log(document.body.textContent)}catch(error){console.log(error.message)}
 window.close();`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: 'site',
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, expected);
  }
});
