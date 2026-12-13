import pkg from '../package.json' with { type: 'json' };
import { App } from '@modelcontextprotocol/ext-apps';
import { isSnapshot, type Snapshot } from './model.ts';
import { button, disclosure, el, list, references, section } from './components.ts';
import { rulePreview } from './review.ts';
import { dependencyMap } from './map.ts';

const views = ['Map', 'Contracts', 'Boundaries', 'Review'] as const;
type View = typeof views[number];
function element(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error('Studio is missing ' + id);
  return node;
}

const panel = element('panel');
const status = element('status');
const refresh = element('refresh');
const theme = element('theme');
let current: View = 'Map';

function applyTheme(light: boolean): void {
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  theme.textContent = light ? 'Dark' : 'Light';
}
try { applyTheme(localStorage.getItem('architect-theme') === 'light'); } catch { /* Storage is optional in host frames. */ }
theme.onclick = () => {
  applyTheme(document.documentElement.dataset.theme !== 'light');
  try { localStorage.setItem('architect-theme', document.documentElement.dataset.theme ?? 'dark'); } catch { /* Session only. */ }
};

function render(report: Snapshot): void {
  const viewButtons = new Map<View, HTMLButtonElement>();
  function openFile(path: string): void {
    show('Map', path);
    panel.querySelector('select')?.focus();
  }
  function contracts(): HTMLElement {
    const body = section('Contract candidates', 'Compare suggested interfaces with the registry before authoring a new contract.');
    body.append(list(report.recommendations, c => {
      const item = el('article');
      const title = el('h3', '', c.title);
      title.append(el('span', 'badge', (c.action ? c.action + ' · ' : '') + 'Score ' + c.score));
      item.append(title, el('code', '', c.id), el('p', '', c.rationale));
      if (c.evidence.some(e => e.file === 'capabilities.json')) {
        item.append(references(c.evidence, openFile));
        const sites = report.contractSites?.filter(site => site.contract === c.id) ?? [];
        if (sites.length) {
          const detail = el('div');
          detail.append(el('p', 'caption', 'These source matches cannot confirm a live binding or a passing test.'));
          for (const kind of ['provider', 'registration', 'consumer', 'event', 'test', 'identifier']) {
            const matches = sites.filter(site => site.kind === kind);
            if (matches.length) detail.append(el('h3', 'label', kind), references(matches, openFile));
          }
          item.append(disclosure('Source evidence · ' + sites.length, detail));
        }
        return item;
      }
      const steps = el('ol');
      for (const task of [
        'Review the referenced calls and record representative success and failure fixtures.',
        'Check the schema and side effects of ' + c.id + ' against those fixtures.',
        'Wrap the existing implementation as the baseline. Keep its binding available for rollback.',
        'Run conformance tests and compare the alternative using isolated fixtures.',
        'Switch one consumer at a time. Verify the effective binding before increasing coverage.',
      ]) steps.append(el('li', '', task));
      item.append(disclosure('Migration checklist', steps), references(c.evidence, openFile));
      return item;
    }, 'No contract candidates were identified.'));
    return body;
  }
  function boundaries(): HTMLElement {
    const body = section('Boundary review', 'Imports suggest where to inspect data flow. Confirm the execution environment before deciding which code to trust.');
    const guide = el('div', 'guide');
    for (const [name, text] of [
      ['Internal', 'Restrict allowed callers, operations and provider IDs. Validate inputs and outputs.'],
      ['Policy gate', 'Require every mandatory guard and redactor to complete successfully before dispatch.'],
      ['External', 'Use a separately enforced isolation layer and test resource restrictions before granting access.'],
    ] as const) {
      const note = el('div');
      note.append(el('h3', '', name), el('p', '', text));
      guide.append(note);
    }
    body.append(guide);
    if (report.processCalls?.length) {
      body.append(disclosure('Possible process calls · ' + report.processCalls.length, references(report.processCalls, openFile)));
    }
    body.append(el('h3', 'label', 'Detected integrations'));
    body.append(list(report.integrations, i => {
      const item = el('article');
      item.append(el('span', 'label', i.kind), el('h3', '', i.name), references(i.evidence, openFile));
      return item;
    }, 'No integration signals were detected.'));
    const outside = report.edges.filter(edge => edge.kind === 'external');
    body.append(el('h3', 'label', 'External imports · ' + outside.length),
      list(outside, edge => references([{ file: edge.from, line: edge.line, symbol: edge.to }], openFile), 'No external imports found.'));
    return body;
  }
  function review(): HTMLElement {
    const body = section('Dependency review', 'Inspect cycles and unresolved imports before moving an implementation behind a contract.');
    body.append(rulePreview(report.edges, openFile));
    const unknown = report.edges.filter(edge => edge.kind === 'unresolved');
    body.append(el('h3', 'label', 'Cycles · ' + report.cycles.length), list(report.cycles, cycle => {
      const item = el('article');
      const group = report.cycleReviews?.find(r => r.members[0] === cycle[0]);
      if (group) item.append(el('h3', 'label', group.containsStaticCycle ? 'Includes a static cycle'
        : group.typeImports.length ? 'Check type-only imports' : 'Requires dynamic imports'));
      for (const path of cycle) item.append(button(path, () => openFile(path), 'reference'));
      if (group?.dynamicImports.length) item.append(disclosure('Dynamic imports', references(group.dynamicImports, openFile)));
      if (group?.typeImports.length) item.append(disclosure('Type-only imports', references(group.typeImports, openFile)));
      return item;
    }, 'No cycles detected in resolved imports.'));
    if (report.reviewedSources?.length) {
      body.append(disclosure('Reviewed sources · ' + report.reviewedSources.length + ' verified by SHA-256',
        list(report.reviewedSources, path => button(path, () => openFile(path), 'reference'), '')));
    }
    for (const category of ['protected', 'asset'] as const) {
      const targets = report.edges.filter(edge => edge.targetOnly === category);
      if (!targets.length) continue;
      const title = category === 'protected' ? 'Protected imports' : 'Asset imports';
      body.append(disclosure(title + ' · ' + targets.length + ' matched by path only',
        list(targets, edge => references([{ file: edge.from, line: edge.line, symbol: edge.to }], openFile), '')));
    }
    body.append(el('h3', 'label', 'Unresolved · ' + unknown.length),
      list(unknown, edge => references([{ file: edge.from, line: edge.line,
        symbol: edge.to + (edge.resolutionReason ? ' · ' + edge.resolutionReason : '') }], openFile), 'No unresolved imports recorded.'));
    return body;
  }
  const renderers: Record<View, (file?: string) => HTMLElement> = {
    Map: file => dependencyMap(report, file), Contracts: contracts, Boundaries: boundaries, Review: review,
  };
  function show(view: View, file?: string): void {
    current = view;
    for (const [name, control] of viewButtons) control.setAttribute('aria-pressed', String(view === name));
    panel.replaceChildren(renderers[view](file));
  }
  const tabs = element('views');
  tabs.replaceChildren();
  for (const view of views) {
    const control = button(view, () => show(view));
    control.setAttribute('aria-controls', 'panel');
    tabs.append(control);
    viewButtons.set(view, control);
  }
  const summary = element('summary');
  summary.replaceChildren();
  for (const [name, count] of [
    ['Files', report.files.length], ['Imports', report.edges.length],
    ['Contracts suggested', report.recommendations.length], ['Cycles', report.cycles.length],
  ] as const) {
    const metric = el('div');
    metric.append(el('strong', '', count.toLocaleString()), el('span', '', name));
    summary.append(metric);
  }
  element('stack').textContent = [...report.languages, ...report.frameworks].join(' · ');
  const alerts = element('alerts');
  alerts.replaceChildren();
  if (report.truncated) alerts.append(el('p', '', 'Coverage is incomplete. Review the scan warnings before relying on these results.'));
  if (report.warnings.length) alerts.append(disclosure('Scan warnings · ' + report.warnings.length,
    list(report.warnings, warning => el('p', '', warning), '')));
  element('workspace').hidden = false;
  status.textContent = '';
  show(current);
}

function accept(data: unknown): boolean {
  const value = data && typeof data === 'object' && 'analysis' in data ? data.analysis : data;
  if (!isSnapshot(value)) return false;
  render(value);
  return true;
}

async function connect(): Promise<void> {
  const app = new App({ name: 'Harness SPI Architect', version: pkg.version }, {});
  app.ontoolresult = result => {
    if (!result.isError) accept(result.structuredContent);
    else status.textContent = 'The host could not scan this workspace. Check the requested scope.';
  };
  await app.connect();
  element('mode').textContent = 'Host';
  if (!(refresh instanceof HTMLButtonElement)) return;
  refresh.hidden = false;
  refresh.onclick = async () => {
    refresh.disabled = true;
    status.textContent = 'Reading the workspace…';
    try {
      const result = await app.callServerTool({ name: 'architect_analyze', arguments: {} });
      if (result.isError || !accept(result.structuredContent)) status.textContent = 'No valid analysis returned. Check the host workspace.';
    } catch {
      status.textContent = 'Unable to refresh. Check the host connection.';
    } finally {
      refresh.disabled = false;
    }
  };
  if (element('workspace').hidden) status.textContent = 'Waiting for analysis. Use Refresh analysis to scan the host workspace.';
}

const raw = element('snapshot').textContent;
if (raw && raw !== 'null') {
  element('mode').textContent = 'Snapshot';
  try {
    if (!accept(JSON.parse(raw))) status.textContent = 'The saved report does not match this version of Studio.';
  } catch {
    status.textContent = 'The saved analysis is incomplete. Export a fresh report.';
  }
} else if (window.parent !== window) {
  void connect().catch(() => { status.textContent = 'The MCP host could not connect. Open an exported snapshot instead.'; });
} else {
  status.textContent = 'Open Studio through an MCP Apps host or use the Architect CLI to export a standalone report.';
}
