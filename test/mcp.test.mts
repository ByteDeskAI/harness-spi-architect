import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { execute } from '../lib/commands.mts';
import { processLine, type McpSession } from '../lib/mcp.mts';
import { tools, type Access } from '../lib/tools.mts';
import { Workspace, object, type Fields } from '../lib/workspace.mts';

const adapter = new URL('../lib/mcp.mts', import.meta.url);
const workspace = mkdtempSync(join(tmpdir(), 'architect-mcp-'));
const home = join(workspace, 'isolated-home');
mkdirSync(home);
writeFileSync(join(workspace, 'app.ts'), 'export const language = "TypeScript";\n');
test.after(() => rmSync(workspace, { recursive: true, force: true }));

function request(id: number | string, method: string, params: object = {}): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
}
function tool(id: number, name: string, args: object = {}): string {
  return request(id, 'tools/call', { name, arguments: args });
}
function send(access: Access, lines: string[]): Fields[] {
  const script = 'import {startMcp} from ' + JSON.stringify(adapter.href)
    + ';startMcp(process.cwd(),' + JSON.stringify(access) + ');';
  const server = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    input: lines.join('\r\n') + '\n', cwd: workspace, encoding: 'utf8', timeout: 25_000, maxBuffer: 8_388_608,
    env: { HOME: home, USERPROFILE: home, PATH: dirname(process.execPath),
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) },
  });
  assert.equal(server.status, 0, server.stderr || server.error?.message);
  return server.stdout.trim().split('\n').map(line => {
    const value: unknown = JSON.parse(line);
    assert.ok(object(value) && value.jsonrpc === '2.0');
    return value;
  });
}

test('framing rejects malformed and oversized requests, skips notifications and resumes', () => {
  const responses = send('inspect', [
    '    ', '{', '[]', '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"architect_apply"}}',
    'x'.repeat(1_048_577), request(1, 'missing'), request('μ', 'tools/call', { name: 'architect_analyze', arguments: [] }),
    request('ready', 'ping'),
  ]);
  assert.deepEqual(responses.map(r => r.id), [null, null, null, 1, 'μ', 'ready']);
  assert.deepEqual(responses.map(r => object(r.error) ? r.error.code : 0), [-32700, -32600, -32600, -32601, -32602, 0]);
});

test('inspect mode denies upstream state reads, writes, app tools and executable operations before dispatch', () => {
  const denied = ['spi_contract_get', 'spi_bind', 'spi_app_state', 'spi_invoke',
    ...tools.filter(t => t.access !== 'inspect').map(t => t.name)];
  const replies = send('inspect', denied.map((name, id) => tool(id, name, { access: 'full' })));
  assert.equal(replies.length, denied.length);
  for (const reply of replies) {
    assert.ok(object(reply.result) && reply.result.isError === true && object(reply.result.structuredContent));
    assert.match(String(reply.result.structuredContent.error), /Denied/);
  }
  assert.deepEqual(readdirSync(workspace).sort(), ['app.ts', 'isolated-home']);
});

test('write and execute are independent, with full access explicitly required for combined operations', () => {
  for (const access of ['write', 'execute'] as const) {
    const blocked = tools.filter(t => t.access === 'full' || t.access === (access === 'write' ? 'execute' : 'write'));
    assert.ok(blocked.length);
    const replies = send(access, [...blocked.map((t, id) => tool(id, t.name)), tool(99, 'spi_invoke')]);
    assert.equal(replies.length, blocked.length + 1);
    for (const { result } of replies) {
      assert.ok(object(result) && result.isError === true && object(result.structuredContent));
      assert.match(String(result.structuredContent.error), /Denied/);
    }
  }
});

test('full access exposes the native SPI resources alongside the Architect app', () => {
  const uri = 'ui://harness-spi/studio.html';
  const requests = [
    request(1, 'resources/list'), request(2, 'resources/read', { uri }),
    request(3, 'resources/templates/list'), request(4, 'tools/list'),
  ];
  const [limited, denied, templates, directory] = send('inspect', requests);
  assert.ok(object(limited?.result) && Array.isArray(limited.result.resources) && limited.result.resources.length === 1);
  assert.ok(object(denied?.error) && denied.error.code === -32002);
  assert.ok(object(templates?.result));
  assert.deepEqual(templates.result.resourceTemplates, []);
  assert.ok(object(directory?.result) && Array.isArray(directory.result.tools));
  assert.ok(directory.result.tools.some(t => object(t) && t.name === 'spi_contract_get' && String(t.description).includes('Unavailable')));
  const [full, page, all, registry] = send('full', requests);
  assert.ok(object(full?.result) && Array.isArray(full.result.resources) && full.result.resources.length > 1);
  assert.ok(object(page?.result) && Array.isArray(page.result.contents));
  assert.ok(object(all?.result) && Array.isArray(all.result.resourceTemplates) && all.result.resourceTemplates.length);
  assert.ok(object(registry?.result) && Array.isArray(registry.result.tools));
  assert.ok(registry.result.tools.some(t => object(t) && t.name === 'spi_contract_get' && !String(t.description).includes('Unavailable')));
});

test('safe SPI tools use the pinned CLI and bad CLI arguments surface as structured errors', () => {
  const [valid, invalid] = send('inspect', [
    tool(1, 'spi_semver_check', { version: '1.2.3', range: '^1.2.0' }),
    tool(2, 'architect_analyze', { unexpectedField: 'value' }),
  ]);
  assert.ok(object(valid?.result) && object(valid.result.structuredContent));
  assert.equal(valid.result.structuredContent.satisfies, true);
  assert.ok(object(invalid?.result) && invalid.result.isError === true && object(invalid.result.structuredContent));
});

test('restricted profiles cannot read catalog resources or change access through tool payloads', () => {
  const uris = ['ui://harness-spi/studio.html', 'spi://catalog/discovery', 'spi://registry/providers',
    'spi://catalog/contracts/voice-profile@0.1', 'spi://catalog/schemas/descriptor'];
  for (const profile of ['inspect', 'write', 'execute'] as const) {
    const rows = send(profile, [
      ...uris.map((uri, id) => request(id, 'resources/read', { uri, access: 'full' })),
      tool(100, 'spi_app_save_binding', { access: 'full', workspace: workspace }),
      tool(101, 'architect_switch', { access: 'full' }),
    ]);
    assert.equal(rows.length, uris.length + 2);
    for (const reply of rows.slice(0, uris.length)) assert.ok(object(reply.error) && reply.error.code === -32002);
    for (const reply of rows.slice(uris.length)) {
      assert.ok(object(reply.result) && reply.result.isError === true && object(reply.result.structuredContent));
      assert.match(String(reply.result.structuredContent.error), /Denied/);
    }
  }
});

test('the studio tool references the served resource and returns data from the active workspace', () => {
  const [directory, response] = send('inspect', [request(1, 'tools/list'), tool(2, 'architect_studio')]);
  assert.ok(object(directory?.result) && Array.isArray(directory.result.tools));
  const entry: unknown = directory.result.tools.find((row: unknown) => object(row) && row.name === 'architect_studio');
  assert.ok(object(entry) && object(entry._meta) && object(entry._meta.ui));
  assert.equal(entry._meta.ui.resourceUri, 'ui://harness-spi-architect/studio.html');
  assert.ok(object(response?.result) && object(response.result.structuredContent));
  assert.ok(Array.isArray(response.result.structuredContent.files));
  assert.equal(response.result.structuredContent.files.length, 1);
});

test('only a permitted write request creates an offline snapshot, and repeats refuse overwrite', t => {
  const report = join(workspace, '.harness-spi', 'report.html');
  t.after(() => rmSync(join(workspace, '.harness-spi'), { recursive: true, force: true }));
  const empty = send('write', [
    '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"architect_document"}}', request('ready', 'ping'),
  ]);
  assert.equal(empty.length, 1);
  assert.equal(existsSync(report), false);
  const [written, blocked] = send('write', [tool(1, 'architect_document'), tool(2, 'architect_document')]);
  assert.ok(object(written?.result) && object(written.result.structuredContent) && written.result.structuredContent.ok === true);
  assert.ok(object(blocked?.result) && blocked.result.isError === true);
  assert.match(readFileSync(report, 'utf8'), /<script id="snapshot" type="application\/json">\{[^<]*app\.ts/);
});

test('lib/mcp.mts executes all local architect_* tools in-process with zero child_process imports or calls', () => {
  const source = readFileSync(fileURLToPath(adapter), 'utf8');
  assert.doesNotMatch(source, /node:child_process/);
  assert.doesNotMatch(source, /\b(execFile|execFileSync|spawn|spawnSync|exec|execSync|fork)\s*\(/);
  assert.match(source, /from '\.\/commands\.mts'/);
  assert.equal(tools.length, 20);
  assert.ok(tools.every(entry => entry.name.startsWith('architect_')));
});

test('CLI and in-process MCP return exact parity results for core commands and errors', async () => {
  const cli = fileURLToPath(new URL('../scripts/architect.mts', import.meta.url));
  const session: McpSession = { root: workspace, access: 'inspect', reviewedSources: [] };
  const ws = new Workspace(workspace);
  const cases: readonly { readonly action: string; readonly args: Fields; readonly cliStatus: number }[] = [
    { action: 'analyze', args: {}, cliStatus: 0 },
    { action: 'map', args: {}, cliStatus: 0 },
    { action: 'assess', args: {}, cliStatus: 0 },
    { action: 'design', args: {}, cliStatus: 0 },
    { action: 'catalog', args: {}, cliStatus: 0 },
    { action: 'studio', args: {}, cliStatus: 0 },
    { action: 'govern', args: { rules: [{ from: '**', to: 'forbidden-mod' }] }, cliStatus: 0 },
    { action: 'analyze', args: { unexpectedField: 'value' }, cliStatus: 1 },
  ];

  for (const [index, entry] of cases.entries()) {
    const cliRun = spawnSync(process.execPath, [cli, entry.action, '--root', workspace, '--json', JSON.stringify(entry.args)], {
      cwd: workspace,
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, HOME: home, USERPROFILE: home, ARCHITECT_ROOT: workspace },
    });
    assert.equal(cliRun.status, entry.cliStatus, cliRun.stderr || cliRun.stdout);
    const cliPayload: unknown = JSON.parse(cliRun.stdout.trim());

    const mcpReply = await processLine(tool(index + 1, 'architect_' + entry.action, entry.args), session);
    assert.ok(mcpReply && object(mcpReply.result) && object(mcpReply.result.structuredContent));
    assert.equal(mcpReply.result.isError, entry.cliStatus !== 0, entry.action);
    assert.deepEqual(mcpReply.result.structuredContent, cliPayload, entry.action);

    if (entry.cliStatus === 0) {
      const apiPayload: unknown = JSON.parse(JSON.stringify(execute(entry.action, entry.args, ws)));
      assert.deepEqual(mcpReply.result.structuredContent, apiPayload, entry.action);
    }
  }
});

test('in-process processLine handles protocol methods, Architect studio resource, and validation errors', async () => {
  const session: McpSession = { root: workspace, access: 'inspect', reviewedSources: [] };
  const ping = await processLine(request(1, 'ping'), session);
  assert.deepEqual(ping, { jsonrpc: '2.0', id: 1, result: {} });

  const studio = await processLine(request(2, 'resources/read', { uri: 'ui://harness-spi-architect/studio.html' }), session);
  assert.ok(studio && object(studio.result) && Array.isArray(studio.result.contents) && studio.result.contents.length === 1);

  const badUri = await processLine(request(3, 'resources/read', { uri: 123 }), session);
  assert.ok(badUri && object(badUri.error) && badUri.error.code === -32602);

  const unknownTool = await processLine(tool(4, 'unknown_tool'), session);
  assert.ok(unknownTool && object(unknownTool.error) && unknownTool.error.code === -32602);

  const invalidParams = await processLine(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping', params: [] }), session);
  assert.ok(invalidParams && object(invalidParams.error) && invalidParams.error.code === -32602);

  const invalidId = await processLine(JSON.stringify({ jsonrpc: '2.0', id: 1.5, method: 'ping' }), session);
  assert.ok(invalidId && object(invalidId.error) && invalidId.error.code === -32600);

  const oversized = await processLine(null, session);
  assert.ok(oversized && object(oversized.error) && oversized.error.code === -32600);

  assert.equal(await processLine('   ', session), null);
});
