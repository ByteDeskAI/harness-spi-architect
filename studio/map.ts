import { button, disclosure, el, list, section } from './components.ts';
import type { Edge, Snapshot } from './model.ts';

interface Neighbourhood { incoming: Edge[]; outgoing: Edge[] }

export function dependencyMap(report: Snapshot, selected?: string): HTMLElement {
  const wrap = section('Dependency map', 'Choose a file to trace its imports and the files that depend on it.');
  const paths = new Map(report.files.map(file => [file.path, file]));
  const graph = new Map<string, Neighbourhood>();
  for (const file of report.files) graph.set(file.path, { incoming: [], outgoing: [] });
  for (const edge of report.edges) {
    graph.get(edge.from)?.outgoing.push(edge);
    if (edge.kind === 'local') graph.get(edge.to)?.incoming.push(edge);
  }
  const degree = (n: Neighbourhood): number => n.incoming.length + n.outgoing.length;
  const entries = [...graph.entries()].sort((a, b) => degree(b[1]) - degree(a[1]));
  if (!entries.length) {
    wrap.append(el('p', 'empty', 'No supported source files were found in this scan.'));
    return wrap;
  }
  const search = el('input');
  search.type = 'search';
  search.placeholder = 'Filter files by path';
  search.setAttribute('aria-label', search.placeholder);
  const picker = el('select');
  picker.setAttribute('aria-label', 'Focus file');
  const controls = el('div', 'controls');
  controls.append(search, picker);
  const content = el('div');
  content.setAttribute('aria-live', 'polite');
  wrap.append(controls, content);
  const filter = (focus?: string): void => {
    picker.replaceChildren();
    const query = search.value.toLowerCase();
    for (const [path, node] of entries) {
      if (!path.toLowerCase().includes(query)) continue;
      const option = el('option', '', path + ' · ' + degree(node));
      option.value = path;
      picker.append(option);
    }
    picker.disabled = !picker.options.length;
    if (focus && graph.has(focus)) picker.value = focus;
    redraw();
  };
  const endpoint = (path: string, kind: Edge['kind'], label: string): HTMLElement => {
    const readable = kind === 'local' && paths.has(path);
    const node = readable ? button(path, () => {
      search.value = '';
      filter(path);
      picker.focus();
    }) : el('div', '', path);
    node.className = 'node ' + kind;
    node.append(el('small', '', label));
    return node;
  };
  function redraw(): void {
    const path = picker.value;
    const node = graph.get(path);
    const file = paths.get(path);
    if (!node || !file) {
      content.replaceChildren(el('p', 'empty', 'No matching files. Try another path.'));
      return;
    }
    const flow = el('div', 'flow');
    const incoming = el('div', 'lane');
    const outgoing = el('div', 'lane');
    const center = el('div', 'focus');
    incoming.append(el('h3', 'label', 'Imported by · ' + node.incoming.length),
      list(node.incoming, e => endpoint(e.from, 'local', 'Line ' + e.line), 'No callers found', 5));
    center.append(el('span', 'label', 'Selected file'), el('strong', '', file.path),
      el('small', '', file.language + ' · ' + file.lines + ' lines'));
    outgoing.append(el('h3', 'label', 'Imports · ' + node.outgoing.length),
      list(node.outgoing, e => endpoint(e.to, e.kind, e.kind + ' · line ' + e.line), 'No imports found', 5));
    flow.append(incoming, center, outgoing);
    content.replaceChildren(flow);
  }
  search.oninput = () => filter();
  picker.onchange = redraw;
  filter(selected);
  for (const [name, source] of [['Dependencies', report.diagrams.dependencies], ['System context', report.diagrams.context]] as const) {
    wrap.append(disclosure(name + ' · Mermaid source', el('pre', '', source)));
  }
  return wrap;
}
