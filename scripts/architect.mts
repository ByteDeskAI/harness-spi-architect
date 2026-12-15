#!/usr/bin/env node
import { parseArgs } from 'node:util';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseReviewedSources } from '../lib/reviewed-source.mts';
import { Workspace, parse } from '../lib/workspace.mts';
import { tools } from '../lib/tools.mts';

function print(value: object): void {
  process.stdout.write(JSON.stringify(value) + '\n');
}
function read(file: string | number): string {
  const fd = typeof file === 'string' ? fs.openSync(file, 'r') : file;
  const bytes = Buffer.alloc(1_048_577);
  let size = 0;
  try {
    while (size < bytes.length) {
      const n = fs.readSync(fd, bytes, size, bytes.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size >= bytes.length) throw new Error('Input exceeds 1 MiB');
    return bytes.toString('utf8', 0, size);
  } finally {
    if (typeof file === 'string') fs.closeSync(fd);
  }
}
async function main(argv: readonly string[]): Promise<void> {
  const [command, ...args] = argv;
  if ((command === 'help' || command === '--help' || command === 'spi') &&
      args.some(arg => arg === '--reviewed-source' || arg.startsWith('--reviewed-source='))) {
    throw new Error('--reviewed-source is only for dependency scans and MCP startup');
  }
  if (!command || command === 'help' || command === '--help') {
    print({
      usage:
        'spi-architect <command> [--root path] [--json object | --input file | --stdin] [--plan-id sha256]',
      reviewedSources: 'Repeat --reviewed-source <sha256>:<relative-path> for analyze, map, assess, design, studio, govern or MCP startup.',
      mcp: 'spi-architect mcp [--root path] [--access inspect|write|execute|full] [--reviewed-source sha256:path]...',
      spi: 'spi-architect spi <upstream CLI arguments>',
      tools,
    });
    return;
  }
  if (command === 'spi') {
    const cli = fileURLToPath(new URL('../runtime/scripts/harness-spi.mts', import.meta.url));
    const result = spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    return;
  }
  const { values } = parseArgs({
    args,
    options: {
      root: { type: 'string' },
      json: { type: 'string' },
      input: { type: 'string' },
      stdin: { type: 'boolean' },
      access: { type: 'string' },
      'plan-id': { type: 'string' },
      'reviewed-source': { type: 'string', multiple: true },
    },
  });
  const reviewedSources = parseReviewedSources(values['reviewed-source'] ?? []);
  const ws = new Workspace(values.root ?? process.env.ARCHITECT_ROOT ?? process.cwd());
  if (command === 'mcp') {
    const access = values.access ?? process.env.ARCHITECT_ACCESS ?? 'inspect';
    if (access !== 'inspect' && access !== 'write' && access !== 'execute' && access !== 'full')
      throw new Error('Invalid access');
    const { startMcp } = await import('../lib/mcp.mts');
    startMcp(ws.root, access, reviewedSources);
    return;
  }
  if (!tools.some((t) => t.name === 'architect_' + command))
    throw new Error('Unknown command. See spi-architect help.');
  if (values.access !== undefined) throw new Error('--access is only for the MCP host');
  if ([values.json, values.input, values.stdin].filter((v) => v !== undefined).length > 1)
    throw new Error('Select one input method');
  const raw = parse(
    values.json ?? (values.input !== undefined ? read(values.input) : values.stdin ? read(0) : '{}'),
  );
  const planId = values['plan-id'];
  if (planId !== undefined && command !== 'apply') throw new Error('--plan-id is only for apply');
  const { execute } = await import('../lib/commands.mts');
  const report = execute(command, planId !== undefined ? { spec: raw, planId } : raw, ws, reviewedSources);
  print(report);
  if ('ok' in report && !report.ok) process.exitCode = 1;
}
main(process.argv.slice(2)).catch((error: unknown) => {
  print({ ok: false, error: error instanceof Error ? error.message : 'Unexpected failure' });
  process.exitCode = 1;
});
