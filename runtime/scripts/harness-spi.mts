#!/usr/bin/env node
// Contract-Bound CLI entrypoint for Harness SPI (`MCP / CLI -> API`).
// Shares executeCliArgv / runCliAction in-process with lib/mcp.mts.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  executeCliArgv as executeCoreCliArgv,
  flagStr,
  parseCliFlags,
  type CliArgvExecOptions,
  type CliArgvExecutionOutcome,
} from '../lib/cli-core.mts';
import { closeAllExecPools } from '../lib/exec-pool.mts';
import { startMcpStdioServer } from '../lib/mcp.mts';
import { startCatalogServer } from '../server/node-server.mts';

export type { CliArgvExecOptions, CliArgvExecutionOutcome };

export interface WorkerStdioRequest {
  readonly id: string;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly envDelta?: Record<string, string>;
  readonly unsetEnv?: readonly string[];
}

export interface WorkerStdioResponse {
  readonly id: string;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly result?: Record<string, unknown>;
  readonly error?: string;
}

function runWorkerStdioServer(): void {
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let inFlight = 0;
  let stdinClosed = false;

  const shutdownAndExit = (): void => {
    closeAllExecPools();
    process.exit(0);
  };

  const maybeExit = (): void => {
    if (stdinClosed && inFlight === 0) {
      shutdownAndExit();
    }
  };

  process.once('SIGTERM', shutdownAndExit);
  process.once('SIGINT', shutdownAndExit);

  rl.on('line', (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: WorkerStdioRequest;
    try {
      req = JSON.parse(trimmed) as WorkerStdioRequest;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const badResp: WorkerStdioResponse = {
        id: '',
        ok: false,
        exitCode: 1,
        error: `Invalid worker-stdio JSON: ${msg}`,
      };
      process.stdout.write(`${JSON.stringify(badResp)}\n`);
      return;
    }

    const reqId = typeof req.id === 'string' ? req.id : String(req.id ?? '');
    const reqArgv = Array.isArray(req.argv) ? req.argv.map((item) => String(item)) : [];
    const reqEnv: NodeJS.ProcessEnv = { ...baseEnv };
    if (Array.isArray(req.unsetEnv)) {
      for (const key of req.unsetEnv) {
        delete reqEnv[key];
      }
    }
    if (req.envDelta && typeof req.envDelta === 'object') {
      for (const [key, val] of Object.entries(req.envDelta)) {
        if (typeof val === 'string') {
          reqEnv[key] = val;
        }
      }
    }

    inFlight += 1;
    void (async () => {
      try {
        const outcome = await executeCliArgv(reqArgv, {
          cwd: typeof req.cwd === 'string' && req.cwd.length > 0 ? req.cwd : process.cwd(),
          env: reqEnv,
        });
        const resultObj: Record<string, unknown> | undefined =
          outcome.result !== undefined
            ? (outcome.result as unknown as Record<string, unknown>)
            : outcome.text !== undefined
              ? { ok: outcome.ok, text: outcome.text }
              : undefined;
        const resp: WorkerStdioResponse = {
          id: reqId,
          ok: outcome.ok,
          exitCode: outcome.exitCode,
          ...(resultObj !== undefined ? { result: resultObj } : {}),
        };
        process.stdout.write(`${JSON.stringify(resp)}\n`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const resp: WorkerStdioResponse = {
          id: reqId,
          ok: false,
          exitCode: 1,
          result: { ok: false, error: msg },
          error: msg,
        };
        process.stdout.write(`${JSON.stringify(resp)}\n`);
      } finally {
        inFlight -= 1;
        maybeExit();
      }
    })();
  });

  rl.on('close', () => {
    stdinClosed = true;
    maybeExit();
  });
}

export async function executeCliArgv(
  argv: readonly string[],
  execOpts?: CliArgvExecOptions,
): Promise<CliArgvExecutionOutcome> {
  const cwd = execOpts?.cwd ?? process.cwd();
  const env = execOpts?.env ?? process.env;
  const { positional, flags } = parseCliFlags(argv);
  const [cmd] = positional;

  if (cmd === 'mcp') {
    startMcpStdioServer({ defaultCwd: cwd, env });
    return { kind: 'daemon', ok: true, exitCode: 0 };
  }

  if (cmd === 'worker-stdio') {
    runWorkerStdioServer();
    return { kind: 'daemon', ok: true, exitCode: 0 };
  }

  if (cmd === 'serve') {
    const portRaw = flagStr(flags, 'port');
    const port = portRaw ? Number(portRaw) : 4173;
    const host = flagStr(flags, 'host') ?? '127.0.0.1';
    const catalogDirFlag = flagStr(flags, 'catalog-dir');
    const writable = Boolean(flags.writable);
    const dataDirFlag = flagStr(flags, 'data-dir');
    const adminTokenEnv = flagStr(flags, 'admin-token-env') || 'HARNESS_SPI_ADMIN_TOKEN';
    const adminToken = env[adminTokenEnv]?.trim() || undefined;
    const srv = await startCatalogServer({
      host,
      port,
      writable,
      ...(catalogDirFlag ? { catalogDir: path.resolve(cwd, catalogDirFlag) } : {}),
      ...(dataDirFlag ? { dataDir: path.resolve(cwd, dataDirFlag) } : {}),
      ...(adminToken ? { adminToken } : {}),
    });
    return {
      kind: 'daemon',
      ok: true,
      exitCode: 0,
      text: `${JSON.stringify({ ok: true, listening: srv.baseUrl, wellKnown: srv.wellKnownUrl, writable: srv.writable }, null, 2)}\n`,
    };
  }

  return executeCoreCliArgv(argv, { cwd, env });
}

async function main(): Promise<void> {
  const outcome = await executeCliArgv(process.argv.slice(2));
  if (outcome.kind === 'help') {
    process.stdout.write(outcome.text ?? '');
    return;
  }
  if (outcome.kind === 'daemon') {
    if (outcome.text) process.stdout.write(outcome.text);
    return;
  }
  process.stdout.write(`${JSON.stringify(outcome.result, null, 2)}\n`);
  if (!outcome.ok) process.exitCode = outcome.exitCode;
}

function isMainCliEntry(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (path.resolve(entryArg) === selfPath) return true;
  try {
    return fs.realpathSync(entryArg) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
}

if (isMainCliEntry()) {
  main().catch((err) => {
    process.stderr.write(`${JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })}\n`);
    process.exit(1);
  });
}
