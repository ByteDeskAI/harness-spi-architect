import { el, references } from './components.ts';
import type { Edge } from './model.ts';

// Exact paths only. The CLI is authoritative for matching wildcards and evaluating CI rules.
function exactPath(path: string): boolean {
  return path.length > 0 && path.length <= 240 && !/[\x00-\x1f*?{}()[\]\\]/u.test(path)
    && !path.split('/').includes('..') && !path.startsWith('/') && !path.startsWith('!');
}

export function rulePreview(edges: readonly Edge[], open: (path: string) => void): HTMLElement {
  const box = el('article');
  box.append(el('h3', '', 'Preview a dependency rule'),
    el('p', '', 'Choose an import to restrict. Inspect affected lines and review the proposed rule before adding it to your policy.'));
  const byTarget = new Map<string, Edge[]>();
  for (const edge of edges) {
    if (!exactPath(edge.from)) continue;
    for (const path of new Set([edge.to, edge.specifier])) {
      if (!path || !exactPath(path)) continue;
      const entries = byTarget.get(path) ?? [];
      entries.push(edge);
      byTarget.set(path, entries);
    }
  }
  if (!byTarget.size) {
    box.append(el('p', 'empty', 'No imports with literal paths are available.'));
    return box;
  }
  const target = el('select');
  const from = el('select');
  target.setAttribute('aria-label', 'Restricted dependency');
  from.setAttribute('aria-label', 'Affected source file');
  const controls = el('div', 'controls');
  controls.append(target, from);
  const content = el('div');
  content.setAttribute('aria-live', 'polite');
  const sorted = [...byTarget.entries()].sort((a, b) => b[1].length - a[1].length);
  for (const [path, items] of sorted) {
    const option = el('option', '', path + ' · ' + items.length);
    option.value = path;
    target.append(option);
  }
  function redraw(): void {
    const affected = (byTarget.get(target.value) ?? []).filter(e => e.from === from.value);
    const rule = { from: from.value, to: target.value, reason: 'Route this dependency through an approved provider' };
    const source = el('pre', '', JSON.stringify({ rules: [rule] }, null, 2));
    content.replaceChildren(el('span', 'label', 'Input for architect_govern'), source,
      el('span', 'label', 'Direct references · ' + affected.length),
      references(affected.map(e => ({ file: e.from, symbol: e.specifier ?? e.to, line: e.line })), open));
  }
  function selectDependency(): void {
    from.replaceChildren();
    const callers = new Set((byTarget.get(target.value) ?? []).map(e => e.from));
    for (const path of callers) {
      const option = el('option', '', path);
      option.value = path;
      from.append(option);
    }
    redraw();
  }
  target.onchange = selectDependency;
  from.onchange = redraw;
  selectDependency();
  box.append(controls, content);
  return box;
}
