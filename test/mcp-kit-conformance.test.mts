import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import mcpConfig from '../.mcp.json' with { type: 'json' };
import operationsSpec from '../operations.spec.json' with { type: 'json' };
import pkg from '../package.json' with { type: 'json' };
import vendor from '../vendor.json' with { type: 'json' };
import { isReadOnlyMode } from '../lib/mcp.mts';
import { isWriteAccess, tools } from '../lib/tools.mts';
import { object, type Fields } from '../lib/workspace.mts';

const repoRoot = resolve(import.meta.dirname, '..');
const cliScript = fileURLToPath(new URL('../scripts/architect.mts', import.meta.url));
const launcher = mcpConfig.mcpServers['harness-spi-architect'];

interface OperationCli {
  readonly path: readonly string[];
  readonly summary?: string;
}
interface OperationMcp {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly readOnlyDescription?: string;
}
interface OperationPolicy {
  readonly access: string;
  readonly audit?: boolean;
  readonly idempotent?: boolean;
}
interface OperationEntry {
  readonly id: string;
  readonly cli: OperationCli;
  readonly mcp: OperationMcp;
  readonly policy: OperationPolicy;
  readonly inputSchema: object;
  readonly outputSchema: object;
}
interface StdioClient {
  readonly request: (method: string, params?: object) => Promise<Fields>;
  readonly notify: (method: string, params?: object) => void;
  readonly close: () => Promise<void>;
}

function startStdioClient(
  args: readonly string[],
  cwd: string,
  home: string,
  extraEnv: Readonly<Record<string, string>> = {},
): StdioClient {
  const child = spawn(process.execPath, [...args], {
    cwd,
    env: {
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: join(home, '.codex'),
      PATH: dirname(process.execPath),
      ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...extraEnv,
    },
    stdio: 'pipe',
    timeout: 25_000,
  });
  const lines = createInterface({ input: child.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  let diagnostics = '';
  child.stderr.on('data', (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString('utf8')).slice(-2048);
  });
  let nextId = 0;

  return {
    async request(method: string, params: object = {}): Promise<Fields> {
      const id = ++nextId;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      for (;;) {
        const entry = await iterator.next();
        assert.ok(!entry.done, 'Unexpected stdio close during ' + method + ': ' + diagnostics);
        const parsed: unknown = JSON.parse(entry.value);
        assert.ok(object(parsed) && parsed.jsonrpc === '2.0');
        if (!('id' in parsed)) continue;
        assert.equal(parsed.id, id);
        return parsed;
      }
    },
    notify(method: string, params?: object): void {
      const payload = params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
      child.stdin.write(JSON.stringify(payload) + '\n');
    },
    async close(): Promise<void> {
      lines.close();
      child.stdin.end();
      await new Promise<void>((resolveClose) => {
        if (child.exitCode !== null || child.killed) {
          resolveClose();
          return;
        }
        const timer = setTimeout(() => {
          child.kill();
          resolveClose();
        }, 2_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolveClose();
        });
      });
    },
  };
}

function createFixtureWorkspace(prefix: string, fileName: string): { readonly dir: string; readonly home: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const home = join(dir, 'isolated-home');
  mkdirSync(home);
  writeFileSync(join(dir, fileName), 'export const ready = true;\n');
  return { dir, home };
}

test('Layer 4: operations.spec.json conforms to OperationSpec v1 and matches all 20 local tools', () => {
  assert.deepEqual(Object.keys(operationsSpec).sort(), ['operations', 'service', 'specVersion']);
  assert.equal(operationsSpec.specVersion, '1.0.0');

  assert.deepEqual(
    Object.keys(operationsSpec.service).sort(),
    ['description', 'name', 'toolPrefix', 'version'],
  );
  assert.equal(operationsSpec.service.name, pkg.name);
  assert.equal(operationsSpec.service.toolPrefix, 'architect');
  assert.equal(operationsSpec.service.version, pkg.version);
  assert.match(operationsSpec.service.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.match(operationsSpec.service.toolPrefix, /^[a-z][a-z0-9_]*$/);

  const ops: readonly OperationEntry[] = operationsSpec.operations;
  assert.equal(ops.length, tools.length);
  assert.equal(ops.length, 20);

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const seenCliPaths = new Set<string>();

  for (let i = 0; i < tools.length; i += 1) {
    const tool = tools[i];
    const op = ops[i];
    assert.ok(tool && op);

    const allowedKeys = new Set(['id', 'cli', 'mcp', 'policy', 'inputSchema', 'outputSchema', 'compaction']);
    for (const key of Object.keys(op)) {
      assert.ok(allowedKeys.has(key), 'Unexpected operation key: ' + key);
    }

    assert.match(op.id, /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9_-]*)*$/);
    assert.ok(!seenIds.has(op.id), 'Duplicate operation id: ' + op.id);
    seenIds.add(op.id);

    const expectedCommand = tool.name.slice('architect_'.length);
    assert.deepEqual(op.cli.path, [expectedCommand]);
    assert.match(expectedCommand, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(!seenCliPaths.has(expectedCommand), 'Duplicate CLI path: ' + expectedCommand);
    seenCliPaths.add(expectedCommand);

    assert.equal(op.mcp.name, tool.name);
    assert.match(op.mcp.name, /^[a-z][a-z0-9_]*$/);
    assert.ok(op.mcp.title.length > 0, 'Missing MCP title for ' + op.mcp.name);
    assert.equal(op.mcp.description, tool.description);
    assert.ok(!seenNames.has(op.mcp.name), 'Duplicate MCP tool name: ' + op.mcp.name);
    seenNames.add(op.mcp.name);

    const expectedAccess = isWriteAccess(tool.access) ? 'write' : 'read';
    assert.equal(op.policy.access, expectedAccess, 'Policy access mismatch for ' + op.mcp.name);
    assert.deepEqual(op.inputSchema, tool.inputSchema, 'Input schema mismatch for ' + op.mcp.name);
    assert.ok(object(op.outputSchema) && op.outputSchema.type === 'object', 'Invalid outputSchema for ' + op.mcp.name);
  }

  assert.ok(vendor.output.includes('operations.spec.json'), 'operations.spec.json must be vendored');
  assert.ok(
    launcher.env_vars.includes('HARNESS_SPI_ARCHITECT_READ_ONLY'),
    '.mcp.json env_vars must pass through HARNESS_SPI_ARCHITECT_READ_ONLY',
  );
  assert.equal(isReadOnlyMode({ HARNESS_SPI_ARCHITECT_READ_ONLY: 'true' }), true);
  assert.equal(isReadOnlyMode({ HARNESS_SPI_ARCHITECT_READ_ONLY: '1' }), true);
  assert.equal(isReadOnlyMode({ HARNESS_SPI_ARCHITECT_READ_ONLY: 'false' }), false);
  assert.equal(isReadOnlyMode({}), false);
});

test('Layer 3: live stdio JSON-RPC TCK verifies initialize, tools/list, read-only gating, and CLI <-> MCP parity', async (t) => {
  const { dir, home } = createFixtureWorkspace('architect-tck-', 'service.ts');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const defaultClient = startStdioClient([cliScript, 'mcp', '--root', dir, '--access', 'full'], dir, home);
  try {
    const init = await defaultClient.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'mcp-kit-tck', version: '1.0.0' },
    });
    assert.ok(object(init.result) && object(init.result.serverInfo));
    assert.equal(init.result.serverInfo.name, pkg.name);
    assert.equal(init.result.serverInfo.version, pkg.version);
    defaultClient.notify('notifications/initialized');

    const listing = await defaultClient.request('tools/list', {});
    assert.ok(object(listing.result) && Array.isArray(listing.result.tools));
    const localListed = listing.result.tools.filter(
      (entry: unknown): entry is Fields => object(entry) && typeof entry.name === 'string' && entry.name.startsWith('architect_'),
    );
    assert.equal(localListed.length, 20);
    for (const op of operationsSpec.operations) {
      const liveTool = localListed.find((entry) => entry.name === op.mcp.name);
      assert.ok(liveTool, 'Missing tool in live tools/list: ' + op.mcp.name);
      assert.equal(liveTool.description, op.mcp.description);
      assert.deepEqual(liveTool.inputSchema, op.inputSchema);
    }

    const parityCases: readonly { readonly action: string; readonly args: Fields; readonly cliStatus: number }[] = [
      { action: 'analyze', args: {}, cliStatus: 0 },
      { action: 'map', args: {}, cliStatus: 0 },
      { action: 'assess', args: {}, cliStatus: 0 },
      { action: 'design', args: {}, cliStatus: 0 },
      { action: 'catalog', args: {}, cliStatus: 0 },
      { action: 'studio', args: {}, cliStatus: 0 },
      { action: 'govern', args: { rules: [{ from: '**', to: 'forbidden-dep' }] }, cliStatus: 0 },
      { action: 'analyze', args: { unexpectedField: 'value' }, cliStatus: 1 },
    ];

    for (const entry of parityCases) {
      const cliRun = spawnSync(
        process.execPath,
        [cliScript, entry.action, '--root', dir, '--json', JSON.stringify(entry.args)],
        {
          cwd: dir,
          encoding: 'utf8',
          timeout: 15_000,
          env: {
            HOME: home,
            USERPROFILE: home,
            PATH: dirname(process.execPath),
            ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          },
        },
      );
      assert.equal(cliRun.status, entry.cliStatus, cliRun.stderr || cliRun.stdout);
      const cliPayload: unknown = JSON.parse(cliRun.stdout.trim());

      const mcpReply = await defaultClient.request('tools/call', {
        name: 'architect_' + entry.action,
        arguments: entry.args,
      });
      assert.ok(object(mcpReply.result) && object(mcpReply.result.structuredContent));
      assert.equal(mcpReply.result.isError, entry.cliStatus !== 0, entry.action);
      assert.deepEqual(mcpReply.result.structuredContent, cliPayload, 'CLI <-> MCP parity failed for ' + entry.action);
    }
  } finally {
    await defaultClient.close();
  }

  const readOnlyClient = startStdioClient(
    [cliScript, 'mcp', '--root', dir, '--access', 'full'],
    dir,
    home,
    { HARNESS_SPI_ARCHITECT_READ_ONLY: 'true' },
  );
  try {
    await readOnlyClient.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'mcp-kit-tck-readonly', version: '1.0.0' },
    });
    readOnlyClient.notify('notifications/initialized');

    const listing = await readOnlyClient.request('tools/list', {});
    assert.ok(object(listing.result) && Array.isArray(listing.result.tools));
    const localNames = listing.result.tools
      .filter((entry: unknown): entry is Fields => object(entry) && typeof entry.name === 'string' && entry.name.startsWith('architect_'))
      .map((entry) => String(entry.name));

    const writeTools = operationsSpec.operations
      .filter((op) => op.policy.access === 'write')
      .map((op) => op.mcp.name);
    const readTools = operationsSpec.operations
      .filter((op) => op.policy.access === 'read')
      .map((op) => op.mcp.name);

    assert.equal(writeTools.length, 4);
    assert.equal(readTools.length, 16);
    assert.deepEqual(localNames, readTools);

    for (const writeName of writeTools) {
      assert.ok(!localNames.includes(writeName), 'Write tool should be stripped in read-only mode: ' + writeName);
      const denied = await readOnlyClient.request('tools/call', { name: writeName, arguments: {} });
      assert.ok(object(denied.result) && denied.result.isError === true && object(denied.result.structuredContent));
      assert.match(String(denied.result.structuredContent.error), /Denied.*read-only/i);
    }
    assert.equal(existsSync(join(dir, '.harness-spi', 'report.html')), false);

    const allowed = await readOnlyClient.request('tools/call', { name: 'architect_catalog', arguments: {} });
    assert.ok(object(allowed.result) && allowed.result.isError === false && object(allowed.result.structuredContent));
    assert.ok(Array.isArray(allowed.result.structuredContent.contracts));
  } finally {
    await readOnlyClient.close();
  }
});

test('Layer 5: real .mcp.json launcher smoke test passes in default and read-only modes', async (t) => {
  const { dir, home } = createFixtureWorkspace('architect-launcher-', 'smoke.ts');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const expandedArgs = launcher.args.map((arg) => arg.replace('${CLAUDE_PLUGIN_ROOT}', repoRoot));

  const defaultLauncher = startStdioClient(expandedArgs, dir, home);
  try {
    const init = await defaultLauncher.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'launcher-smoke', version: '1.0.0' },
    });
    assert.ok(object(init.result) && object(init.result.serverInfo));
    assert.equal(init.result.serverInfo.name, pkg.name);
    assert.equal(init.result.serverInfo.version, pkg.version);
    defaultLauncher.notify('notifications/initialized');

    const listing = await defaultLauncher.request('tools/list', {});
    assert.ok(object(listing.result) && Array.isArray(listing.result.tools));
    const localCount = listing.result.tools.filter(
      (entry: unknown) => object(entry) && typeof entry.name === 'string' && entry.name.startsWith('architect_'),
    ).length;
    assert.equal(localCount, 20);

    const analysis = await defaultLauncher.request('tools/call', { name: 'architect_analyze', arguments: {} });
    assert.ok(object(analysis.result) && analysis.result.isError === false && object(analysis.result.structuredContent));
    assert.ok(Array.isArray(analysis.result.structuredContent.files));
    const files = analysis.result.structuredContent.files.map((item: unknown) => (object(item) ? item.path : null));
    assert.deepEqual(files, ['smoke.ts']);
  } finally {
    await defaultLauncher.close();
  }

  const readOnlyLauncher = startStdioClient(expandedArgs, dir, home, {
    ARCHITECT_ACCESS: 'full',
    HARNESS_SPI_ARCHITECT_READ_ONLY: 'true',
  });
  try {
    await readOnlyLauncher.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'launcher-smoke-readonly', version: '1.0.0' },
    });
    readOnlyLauncher.notify('notifications/initialized');

    const listing = await readOnlyLauncher.request('tools/list', {});
    assert.ok(object(listing.result) && Array.isArray(listing.result.tools));
    const localNames = listing.result.tools
      .filter((entry: unknown): entry is Fields => object(entry) && typeof entry.name === 'string' && entry.name.startsWith('architect_'))
      .map((entry) => String(entry.name));
    assert.equal(localNames.length, 16);
    assert.ok(!localNames.includes('architect_document'));

    const blocked = await readOnlyLauncher.request('tools/call', { name: 'architect_document', arguments: {} });
    assert.ok(object(blocked.result) && blocked.result.isError === true && object(blocked.result.structuredContent));
    assert.match(String(blocked.result.structuredContent.error), /Denied.*read-only/i);
  } finally {
    await readOnlyLauncher.close();
  }
});
