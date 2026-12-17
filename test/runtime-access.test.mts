import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRpc, isReadOnlyMode, invokeCli, READ_ONLY_BLOCKED_TOOLS } from '../runtime/lib/mcp.mts';
import { FixtureRepo } from './fixture-repo.mts';

test('embedded MCP filters every disabled tool and rejects calls before dispatch', async (t) => {
  const r = new FixtureRepo(t);
  const env = {
    ...r.env,
    HARNESS_SPI_HOME: r.root,
    HARNESS_SPI_READ_ONLY: ' 1 ',
    HARNESS_SPI_CATALOG_DIR: r.root,
  };
  const opts = { env, defaultCwd: r.root };
  const request = { id: 1, jsonrpc: '2.0' };
  assert.ok(isReadOnlyMode(env));
  assert.equal(isReadOnlyMode({ HARNESS_SPI_READ_ONLY: '0' }), false);
  const list = await handleRpc({ ...request, method: 'tools/list' }, opts);
  const tools = list?.result?.tools;
  assert.ok(Array.isArray(tools) && tools.length);
  for (const name of READ_ONLY_BLOCKED_TOOLS) {
    assert.ok(
      !tools.some((tool: unknown) => tool && typeof tool === 'object' && 'name' in tool && tool.name === name)
    );
    const call = await handleRpc({ ...request, method: 'tools/call', params: { name } }, opts);
    assert.match(call?.error?.message ?? '', /disabled in read-only mode/);
  }
  const studio = await handleRpc({ ...request, method: 'tools/call', params: { name: 'spi_open_studio' } }, opts);
  assert.equal(studio?.result?.structuredContent?.focusContract, 'harness-discovery@1');
  const invalid = await handleRpc(
    { ...request, method: 'tools/call', params: { name: 'spi_contract_get', arguments: { id: 42 } } },
    opts
  );
  assert.ok(invalid?.result?.isError);
});
test('embedded CLI catalog registration replaces IDs and removes configured entries', async (t) => {
  const r = new FixtureRepo(t);
  const opts = { env: { ...r.env, HARNESS_SPI_HOME: r.root }, cwd: r.root };
  const run = (...args: string[]) => invokeCli(['config', ...args], opts);
  for (const host of ['first', 'second']) {
    const result = await run('catalog-add', '--id', 'demo', '--source', 'https://' + host + '.invalid');
    assert.ok(result.ok, JSON.stringify(result));
    assert.match(r.read('config.json'), new RegExp(host));
  }
  assert.doesNotMatch(r.read('config.json'), /first/);
  assert.ok((await run('catalog-remove', 'demo')).ok);
  assert.doesNotMatch(r.read('config.json'), /demo/);
});
