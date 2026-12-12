import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import site from '../plugin.site.json';

interface Entry { readonly name: string; readonly access: string }
interface Directory { readonly tools: readonly Entry[] }
function isDirectory(data: unknown): data is Directory {
  return typeof data === 'object' && data !== null && 'tools' in data && Array.isArray(data.tools)
    && data.tools.every((tool: unknown) => typeof tool === 'object' && tool !== null
      && 'name' in tool && typeof tool.name === 'string' && 'access' in tool && typeof tool.access === 'string');
}
it('documents every Architect tool and its elevated host permission', () => {
  const raw: unknown = JSON.parse(execFileSync(process.execPath,
    [resolve(import.meta.dirname, '../../scripts/architect.mts'), 'help'], { encoding: 'utf8' }));
  if (!isDirectory(raw)) throw new Error('Malformed Architect tool directory');
  const documented = site.capabilities.filter(item => item.name.startsWith('architect_'));
  expect(documented.map(item => item.name).sort()).toEqual(raw.tools.map(item => item.name).sort());
  for (const name of ['architect_portfolio', 'architect_extract', 'architect_generate']) {
    expect(raw.tools.find(item => item.name === name)?.access, name).toBe('inspect');
    expect(documented.find(item => item.name === name)?.summary, name).toContain('inspection mode');
  }
  for (const { name, access } of raw.tools) {
    const capability = documented.find(item => item.name === name);
    if (access !== 'inspect') expect(capability?.summary, name).toContain('Requires ' + access + ' access.');
  }
});
