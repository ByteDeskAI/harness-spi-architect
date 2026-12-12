import type { Evidence } from './model.ts';

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, style = '', text = '',
): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag);
  if (style) item.className = style;
  if (tag === 'pre') item.tabIndex = 0;
  if (text) item.textContent = text;
  return item;
}

export function button(text: string, action: () => void, style = ''): HTMLButtonElement {
  const control = el('button', style, text);
  control.type = 'button';
  control.onclick = action;
  return control;
}

export function section(title: string, caption = ''): HTMLElement {
  const body = el('section', 'section');
  body.append(el('h2', '', title));
  if (caption) body.append(el('p', 'caption', caption));
  return body;
}

export function list<T>(rows: readonly T[], render: (item: T) => HTMLElement, empty: string, batch = 30): HTMLElement {
  const region = el('div', 'list');
  const more = button('', () => append(true), 'more');
  let index = 0;
  function append(refocus: boolean): void {
    const old = index;
    for (const row of rows.slice(index, index + batch)) {
      region.append(render(row));
      index += 1;
    }
    if (index < rows.length) {
      more.textContent = 'Show more · ' + (rows.length - index) + ' remaining';
      region.append(more);
    } else more.remove();
    if (refocus) {
      const next = region.children.item(old);
      if (next instanceof HTMLElement) {
        next.tabIndex = -1;
        next.focus();
      }
    }
  }
  if (rows.length) append(false);
  else region.append(el('p', 'empty', empty));
  return region;
}

export function references(items: readonly Evidence[], open: (path: string) => void): HTMLElement {
  return list(items, ref => {
    const label = ref.file + ':' + ref.line;
    const row = ref.file === 'capabilities.json' ? el('div', 'reference', label)
      : button(label, () => open(ref.file), 'reference');
    row.append(el('span', '', ref.symbol));
    return row;
  }, 'No source references were captured.', 6);
}

export function disclosure(title: string, content: HTMLElement): HTMLDetailsElement {
  const fold = el('details');
  fold.append(el('summary', '', title), content);
  return fold;
}
