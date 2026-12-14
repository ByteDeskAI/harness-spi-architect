import framework from '../runtime/package.json' with { type: 'json' };
import pin from '../runtime.lock.json' with { type: 'json' };
import siteLock from '../site/package-lock.json' with { type: 'json' };
import sitePackage from '../site/package.json' with { type: 'json' };
import deploy from '../site/deploy.config.json' with { type: 'json' };
import rules from '../.rules/config.json' with { type: 'json' };
import hubLock from '../.rules/hub-lock.json' with { type: 'json' };
import projections from '../.rules/.manifest.json' with { type: 'json' };
import site from '../site/plugin.site.json' with { type: 'json' };
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import pkg from '../package.json' with { type: 'json' };
import vendor from '../vendor.json' with { type: 'json' };
import generic from '../plugin.json' with { type: 'json' };
import capabilities from '../capabilities.json' with { type: 'json' };
import mcp from '../.mcp.json' with { type: 'json' };
import antiMcp from '../mcp_config.json' with { type: 'json' };
import claude from '../.claude-plugin/plugin.json' with { type: 'json' };
import codex from '../.codex-plugin/plugin.json' with { type: 'json' };
import antigravity from '../.antigravity-plugin/plugin.json' with { type: 'json' };
import { isSnapshot } from '../studio/model.ts';

const root = resolve(import.meta.dirname, '..');
const launcher = mcp.mcpServers['harness-spi-architect'];
const antigravityLauncher = antiMcp.mcpServers['harness-spi-architect'];
const uri = 'ui://harness-spi-architect/studio.html';

test('native manifests and stdio launchers use one release identity', () => {
  for (const manifest of [generic, claude, codex, antigravity]) {
    assert.equal(manifest.name, pkg.name);
    assert.equal(manifest.version, pkg.version);
    assert.equal(manifest.description, pkg.description);
  }
  assert.equal(capabilities.plugin, pkg.name);
  assert.equal(capabilities.version, pkg.version);
  assert.equal(launcher.args[3], pkg.version);
  assert.equal(launcher.command, 'node');
  assert.equal(antigravityLauncher.command, 'node');
  assert.equal(claude.mcpServers, './.mcp.json');
  assert.equal(codex.mcpServers, './.mcp.json');
});

test('deployment and host manifests use the transferred repository and use the helms-ai marketplace alias', () => {
  const repository = `https://github.com/Helms-AI/${pkg.name}`;
  for (const manifest of [claude, codex, antigravity, deploy, site]) {
    assert.equal(manifest.repository, repository);
  }
  assert.equal(codex.author.url, repository);
  for (const config of [deploy, site]) {
    assert.equal(config.marketplace, 'Helms-AI/marketplace');
    assert.equal(config.marketplaceAlias, 'helms-ai');
  }
  for (const id of ['claude', 'codex']) {
    const installer = site.harnesses.find(host => host.id === id);
    assert.ok(installer);
    assert.ok(installer.command.includes(site.marketplace));
    assert.ok(installer.command.endsWith(`${pkg.name}@${site.marketplaceAlias}`));
  }
});

test('Architect uses only the public plugin-full subscription and its locked files', () => {
  const hub = 'rulebook-global-hub';
  const remote = 'https://github.com/ryanhelms/rulebook-global-hub.git';
  const packs = ['plugin-full'];
  assert.deepEqual(deploy.rulebook, { hub, remote, packs, checkInCi: true });
  assert.deepEqual(rules.hubs, [{ enabled: true, name: hub, remote, packs, include: [], exclude: [] }]);
  assert.deepEqual(Object.keys(hubLock.hubs), [hub]);
  const source = hubLock.hubs[hub];
  assert.equal(source.remote, remote);
  assert.deepEqual(source.packs, packs);
  assert.deepEqual(source.parents, []);
  assert.match(source.commit, /^[a-f0-9]{40}$/);
  for (const [path, file] of Object.entries(hubLock.files)) {
    assert.equal(file.hub, hub);
    assert.match(file.source, /^(rules\/(global|stacks|workflows)\/[\w-]+\.md|policies\/git-guardrails\.json)$/);
    assert.equal(path, `hub/${hub}/${file.source.replace(/^rules\//, '')}`);
    assert.equal(createHash('sha256').update(readFileSync(join(root, '.rules', path))).digest('hex'), file.sha256, path);
  }
});

interface InitParams {
  protocolVersion: string;
  capabilities: object;
  clientInfo: { name: string; version: string };
}
type Method =
  | { method: 'initialize'; params: InitParams }
  | { method: 'tools/list'; params: object }
  | { method: 'tools/call'; params: { name: string; arguments: object } }
  | { method: 'resources/read'; params: { uri: string } };

async function smoke(args: string[], cwd: string, home: string): Promise<void> {
  const child = spawn(process.execPath, args, {
    cwd, env: {
      HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex'), PATH: dirname(process.execPath),
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    }, stdio: 'pipe', timeout: 18_000,
  });
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  let diagnostics = '';
  child.stderr.on('data', (chunk: Buffer) => { diagnostics = (diagnostics + chunk.toString()).slice(-2048); });
  let next = 0;
  async function call(message: Method): Promise<unknown> {
    const id = ++next;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, ...message }) + '\n');
    for (;;) {
      const line = await replies.next();
      assert.ok(!line.done, 'Unexpected stdio close during ' + message.method + ' ' + diagnostics);
      const reply: unknown = JSON.parse(line.value);
      assert.ok(reply && typeof reply === 'object');
      if (!('id' in reply)) continue;
      assert.equal(reply.id, id);
      assert.ok('result' in reply, line.value.slice(0, 512));
      return reply.result;
    }
  }
  try {
    const hello = await call({ method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'distribution-test', version: '1' },
    } });
    assert.ok(hello && typeof hello === 'object' && 'protocolVersion' in hello);
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const directory = await call({ method: 'tools/list', params: {} });
    assert.ok(directory && typeof directory === 'object' && 'tools' in directory && Array.isArray(directory.tools));
    const names = directory.tools.map((item: unknown) => {
      assert.ok(item && typeof item === 'object' && 'name' in item && typeof item.name === 'string');
      return item.name;
    });
    assert.equal(new Set(names).size, names.length);
    for (const name of ['architect_analyze', 'spi_contract_get']) assert.ok(names.includes(name), name);
    const resource = await call({ method: 'resources/read', params: { uri } });
    assert.ok(resource && typeof resource === 'object' && 'contents' in resource && Array.isArray(resource.contents));
    const page: unknown = resource.contents[0];
    assert.ok(page && typeof page === 'object' && 'text' in page && typeof page.text === 'string');
    assert.match(page.text, /Architecture explorer/);
    const analysis = await call({ method: 'tools/call', params: { name: 'architect_analyze', arguments: {} } });
    assert.ok(analysis && typeof analysis === 'object' && 'structuredContent' in analysis);
    const result = analysis.structuredContent;
    assert.ok(isSnapshot(result));
    assert.deepEqual(result.files.map(f => f.path), ['entry.ts'], 'must analyze caller workspace, never the plugin directory');
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

test('staged plugin works from a different workspace without npm install', { timeout: 65_000 }, async t => {
  const temp = mkdtempSync(join(tmpdir(), 'architect-bundle-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const install = join(temp, 'home', '.codex', 'plugins', 'cache', 'helms-ai', pkg.name, pkg.version);
  const cwd = join(temp, 'caller workspace');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'entry.ts'), 'export const version = 1;\n');
  for (const path of vendor.output) {
    assert.doesNotMatch(path, /(^|\/)(?:\.\.|node_modules|test|site|dist|bin)(?:\/|$)/);
    const target = join(install, path);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, path), target, { recursive: true });
  }
  assert.equal(existsSync(join(install, 'node_modules')), false);
  for (const path of ['.rules', ...projections.files]) {
    assert.equal(existsSync(join(install, path)), false, path);
  }
  const expand = (arg: string): string => arg.replace('${CLAUDE_PLUGIN_ROOT}', install).replace('${PLUGIN_ROOT}', install);
  await smoke(launcher.args.map(expand), cwd, join(temp, 'isolated'));
  await smoke(launcher.args, cwd, join(temp, 'home'));
  await smoke(antigravityLauncher.args.map(expand), cwd, join(temp, 'isolated'));
});

test('marketplace version stamping skips the locked framework and host packages', () => {
  assert.equal(framework.private, true);
  assert.equal(framework.version, pin.version);
  assert.equal(pkg.private, true);
  assert.equal(siteLock.version, pkg.version);
  assert.equal(siteLock.name, sitePackage.name);
  assert.equal(siteLock.packages[''].version, pkg.version);
  assert.equal(siteLock.packages[''].name, sitePackage.name);
});
