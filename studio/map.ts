import { button, disclosure, el, list, section } from './components.ts';
import { dependencyGraph, type Edge, type Neighbourhood, type Snapshot } from './model.ts';

function qualifier(edge: Edge): string {
  const target = edge.targetOnly ? edge.targetOnly + ' path only · ' : '';
  return target + (edge.dynamic ? 'dynamic · ' : edge.typeOnly ? 'type only · ' : '');
}

export function dependencyMap(report: Snapshot, selected?: string): HTMLElement {
  const graph = dependencyGraph(report);
  const kinds = new Set(['file']);
  for (const node of graph.values()) {
    if (node.kind === 'package') kinds.add(node.swiftTarget ? 'Swift target' : 'Go package');
  }
  const subject = new Intl.ListFormat('en', { type: 'disjunction' }).format(kinds);
  const wrap = section('Dependency map', 'Choose a ' + subject + ' to trace its dependencies and the files that depend on it.');
  const degree = (n: Neighbourhood): number => n.incoming.length + n.outgoing.length;
  const entries = [...graph.entries()].sort((a, b) => degree(b[1]) - degree(a[1]));
  if (!entries.length) {
    wrap.append(el('p', 'empty', 'No supported source files were found in this scan.'));
    return wrap;
  }
  const search = el('input');
  search.type = 'search';
  search.placeholder = kinds.has('Swift target') ? 'Filter by path or target' : 'Filter by path';
  search.setAttribute('aria-label', search.placeholder);
  const picker = el('select');
  picker.setAttribute('aria-label', 'Focus ' + subject);
  const controls = el('div', 'controls');
  controls.append(search, picker);
  const content = el('div');
  content.setAttribute('aria-live', 'polite');
  wrap.append(controls, content);
  const filter = (focus?: string): void => {
    picker.replaceChildren();
    const query = search.value.toLowerCase();
    for (const [path, node] of entries) {
      const target = node.kind === 'package' ? node.swiftTarget : undefined;
      if (!path.toLowerCase().includes(query) && !target?.name.toLowerCase().includes(query)) continue;
      const group = target ? ' · Swift target ' + target.name : node.kind === 'package' ? ' · Go package' : '';
      const option = el('option', '', path + group + ' · ' + degree(node));
      option.value = path;
      picker.append(option);
    }
    picker.disabled = !picker.options.length;
    if (focus && graph.has(focus)) picker.value = focus;
    redraw();
  };
  const endpoint = (path: string, kind: Edge['kind'], label: string): HTMLElement => {
    const readable = kind === 'local' && graph.has(path);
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
    if (!node) {
      content.replaceChildren(el('p', 'empty', 'No matches. Try another path.'));
      return;
    }
    const flow = el('div', 'flow');
    const incoming = el('div', 'lane');
    const outgoing = el('div', 'lane');
    const center = el('div', 'focus');
    const target = node.kind === 'file' ? node.file.swiftTarget : node.swiftTarget;
    if (node.kind === 'file' && node.packagePath) {
      incoming.append(el('h3', 'label', target ? 'Swift target' : 'Go package'), endpoint(node.packagePath, 'local',
        target ? 'View dependencies and callers of ' + target.name : 'View package imports and callers'));
    } else {
      incoming.append(el('h3', 'label', 'Imported by · ' + node.incoming.length),
        list(node.incoming, e => endpoint(e.from, 'local', qualifier(e) + 'Line ' + e.line), 'No callers found', 5));
    }
    if (node.kind === 'package') {
      center.append(el('span', 'label', target ? 'Swift target' : 'Go package'), el('strong', '', target?.name ?? path));
      if (target) center.append(el('small', '', path));
      center.append(disclosure('Source files · ' + node.members.length,
        list(node.members, file => endpoint(file.path, 'local', file.lines + ' lines'), '', 5)));
    } else {
      center.append(el('span', 'label', 'Selected file'), el('strong', '', path),
        el('small', '', node.file.language + ' · ' + node.file.lines + ' lines'));
      if (node.file.swiftPackage) center.append(el('small', '', 'Swift package · ' + node.file.swiftPackage));
    }
    const swift = node.kind === 'package' ? target !== undefined : node.file.language === 'Swift';
    outgoing.append(el('h3', 'label', (swift ? 'Dependencies · ' : 'Imports · ') + node.outgoing.length),
      list(node.outgoing, e => endpoint(e.to, e.kind, e.kind + ' · ' + qualifier(e) +
        (node.kind === 'package' ? e.from + ':' : 'line ') + e.line), swift ? 'No dependencies found' : 'No imports found', 5));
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
