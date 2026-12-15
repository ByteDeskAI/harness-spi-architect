#!/usr/bin/env node
// Contract-Bound CLI entrypoint for Harness SPI (`MCP -> CLI -> Resolved Contract URI`).
// Every MCP tool and resource executes this CLI binary directly.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { runCliAction, type CliActionResultUnion, type CliRunOptions } from '../lib/cli-core.mts';
import { closeAllExecPools } from '../lib/exec-pool.mts';
import { startMcpStdioServer } from '../lib/mcp.mts';
import type { ProviderDescriptor } from '../lib/types.mts';
import { startCatalogServer } from '../server/node-server.mts';

interface ParsedCliArgs {
  readonly positional: string[];
  readonly flags: Record<string, string | boolean>;
}

export interface CliArgvExecOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface CliArgvExecutionOutcome {
  readonly kind: 'action' | 'help' | 'daemon';
  readonly ok: boolean;
  readonly exitCode: number;
  readonly result?: CliActionResultUnion;
  readonly text?: string;
}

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

function parseFlags(argv: readonly string[]): ParsedCliArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

function flagStr(flags: Record<string, string | boolean>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = flags[key];
    if (typeof val === 'string') return val;
  }
  return undefined;
}

function flagCsv(flags: Record<string, string | boolean>, key: string): string[] | null {
  const raw = flagStr(flags, key);
  return raw !== undefined ? raw.split(',').map((s) => s.trim()).filter(Boolean) : null;
}

function parseJsonFlag(raw: string, name: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON for --${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function usage(): string {
  return `harness-spi — Contract-Bound SDK, URI Resolver, Validator, IoC Inspector & TCK Runner

Usage:
  harness-spi catalog discover [--json]
  harness-spi search <query> [--kind ...] [--cardinality ...] [--lang ...] [--transport ...] [--feature ...] [--tag ...] [--trust ...] [--status ...] [--namespace ...] [--source-domain ...] [--offset N] [--max-tokens N] [--limit N] [--json]
  harness-spi schemas list [--json]
  harness-spi schemas get <id> [--json]
  harness-spi patterns list [--json]
  harness-spi patterns get <id> [--json]
  harness-spi templates list [--json]
  harness-spi templates get <id> [--json]
  harness-spi base-objects list [--json]
  harness-spi base-objects get <id> [--lang ...] [--fields ...] [--json]
  harness-spi contract resolve <contract-id|uri> [--version <semver>] [--range <range>] [--json]
  harness-spi contract get <contract-id|uri> [--version <semver>] [--range <range>] [--fields ...] [--json]
  harness-spi contract versions <contract-id|uri> [--json]
  harness-spi contract init <contract-id> [--version <semver>] [--name ...] [--summary ...] [--cardinality singleton|collection|pipeline] [--fail-mode fail-open|fail-closed] [--dir <dir>] [--json]
  harness-spi contract lint <dir|file|uri> [--json]
  harness-spi contract validate <dir|file|contract-id|uri> [--version <semver>] [--json]
  harness-spi contract diff <old-path-or-uri> <new-path-or-uri> [--json]
  harness-spi contract install-local <dir|contract.json> [--scope user|workspace] [--workspace <dir>] [--json]
  harness-spi contract publish <dir> [--registry <url>] [--token-env HARNESS_SPI_TOKEN] [--json]
  harness-spi contract deprecate <contract-id> --reason <text> [--replacement <id>] [--registry <url>] [--token-env HARNESS_SPI_TOKEN] [--json]
  harness-spi contract yank <contract-id> <version> [--reason <text>] [--registry <url>] [--token-env HARNESS_SPI_TOKEN] [--json]
  harness-spi contract delete <contract-id> [--registry <url>] [--token-env HARNESS_SPI_TOKEN] [--json]
  harness-spi registry init --domain <domain.tld> [--dir <dir>] [--registry-id <id>] [--name <name>] [--base-url <url>] [--json]
  harness-spi registry build [dir] [--out <dir>] [--domain <domain.tld>] [--sign] [--sign-key <file>] [--kid <id>] [--json]
  harness-spi registry validate [dir] [--json]
  harness-spi registry export-worker [--out <dir>] [--domain <domain.tld>] [--registry-id <id>] [--name <name>] [--base-url <url>] [--json]
  harness-spi auth register <@handle> [--github-token-env GITHUB_TOKEN] [--oidc-jwt <jwt>] [--registry <url>] [--no-save] [--json]
  harness-spi auth domain-challenge <domain.tld> [--method well-known|dns-txt] [--registry <url>] [--token-env HARNESS_SPI_TOKEN] [--json]
  harness-spi auth domain-verify <domain.tld> [--challenge-id <id>] [--method well-known|dns-txt] [--registry <url>] [--token-env HARNESS_SPI_TOKEN] [--json]
  harness-spi auth token-create [--label <name>] [--scopes publish,deprecate] [--expires-in-days N] [--registry <url>] [--json]
  harness-spi auth token-list [--registry <url>] [--json]
  harness-spi auth token-revoke <token-id> [--registry <url>] [--json]
  harness-spi validate contract <target> [--version <semver>] [--json]
  harness-spi validate descriptor [file] [--json-input '<json>'] [--no-contract-check] [--json]
  harness-spi validate capabilities [file-or-dir] [--no-contract-check] [--json]
  harness-spi validate envelope [file] [--json-input '<json>'] [--kind auto|request|response|event] [--contract <id|uri>] [--op <op>] [--json]
  harness-spi validate bindings [file] [--scope auto|user|workspace] [--workspace <dir>] [--json]
  harness-spi validate plugin [dir] [--run-tck] [--json]
  harness-spi semver check <version> [range] [--channel <contract-id>] [--compare-to <semver>] [--ref <ref>] [--include-prerelease] [--json]
  harness-spi federate register <https://domain/.well-known/harness-spi.json> [--registry <url>] [--json]
  harness-spi federate sync <domain.tld> [--registry <url>] [--json]
  harness-spi federate unregister <domain.tld> [--registry <url>] [--json]
  harness-spi feed [--registry <url>] [--json]
  harness-spi lock generate [--contracts a,b] [--include-providers] [--workspace <dir>] [--file <name>] [--json]
  harness-spi lock verify [--workspace <dir>] [--file <name>] [--json]
  harness-spi construct plan --contract <id|uri> [--version <semver>] [--role provider|consumer|extension-contributor|pipeline-guard] [--plugin-name ...] [--provider-id ...] [--lang esm|ts|python|go|bash] [--transport static|state|exec|ipc|hybrid] [--features a,b] [--json]
  harness-spi codegen <contract-id|uri> [--lang ts|py|go|bridge] [--out <dir>] [--version <semver>] [--range <range>] [--package-name <name>] [--provider-id <id>] [--plugin-name <name>] [--transport exec|static|state|ipc|hybrid] [--no-spi] [--json]
  harness-spi codegen add-target <lang> [--out <dir>] [--json]
  harness-spi codegen verify-target <lang> [--out <dir>] [--json]
  harness-spi providers list [--contract <id>] [--workspace <dir>] [--json]
  harness-spi providers directory [--contract <id>] [--trust ...] [--provider-id <id>] [--tck-passed] [--registry <url>] [--json]
  harness-spi providers attest --provider-id <id> --contract-id <id> --contract-version <semver> [--tck-passed] [--plugin-name ...] [--plugin-version ...] [--registry <url>] [--json]
  harness-spi providers register --file <descriptor.json> [--json]
  harness-spi providers unregister <contract-id> <provider-id> [--json]
  harness-spi providers sync-plugin [dir] [--prune] [--dry-run] [--json]
  harness-spi explain [contract-id] [--range <semver-range>] [--include-prerelease] [--cardinality singleton|collection|pipeline] [--lockfile-mode off|warn|strict] [--lockfile <file>] [--workspace <dir>] [--json]
  harness-spi bind <contract-id> [provider-id|builtin|disabled|auto] [--range <semver-range>] [--order a,b] [--disabled a,b] [--mode ...] [--fail-mode ...] [--scope user|workspace] [--workspace <dir>] [--json]
  harness-spi invoke <contract-id|uri> <op> [--provider <id|auto|inline-mock>] [--params '<json>'] [--mock-json '<json>'] [--cardinality singleton|collection|pipeline] [--range <semver>] [--policy ...] [--fail-mode ...] [--lockfile-mode off|warn|strict] [--lockfile <file>] [--no-validate-output] [--workspace <dir>] [--json]
  harness-spi compare <contract-id|uri> <op> [--providers a,b,...] [--params '<json>'] [--mock-json '<json>'] [--range <semver>] [--no-validate-output] [--workspace <dir>] [--json]
  harness-spi verify <contract-id|uri> [provider-id] [--contract-version <semver>] [--descriptor <file>] [--strict-negative] [--no-composition] [--workspace <dir>] [--json]
  harness-spi events test <contract-id> [--type <event-type>] [--subject <path>] [--data '<json>'] [--json]
  harness-spi config get [--json]
  harness-spi config catalog-add --id <id> --source <url-or-file> [--priority N] [--domains a,b] [--scopes @org/*] [--auth-token-env ENV] [--json]
  harness-spi config catalog-remove <id> [--json]
  harness-spi config mode <http-with-cache|http-only|local-only> [--json]
  harness-spi config cache-clear [--json]
  harness-spi doctor [--prune] [--json]
  harness-spi serve [--port 4173] [--host 127.0.0.1] [--catalog-dir <dir>] [--writable] [--data-dir <dir>] [--admin-token-env HARNESS_SPI_ADMIN_TOKEN]
  harness-spi worker-stdio
  harness-spi mcp
`;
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
  const runOpts: CliRunOptions = { env, cwd };

  const { positional, flags } = parseFlags(argv);
  const [cmd, sub, arg1, arg2] = positional;

  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    return { kind: 'help', ok: true, exitCode: 0, text: usage() };
  }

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

  let res: CliActionResultUnion;
  if (cmd === 'catalog' && (sub === 'discover' || !sub)) {
    res = await runCliAction('catalog.discover', {}, runOpts);
  } else if (cmd === 'search') {
    res = await runCliAction(
      'search',
      {
        q: flagStr(flags, 'q') ?? positional.slice(1).join(' '),
        kind: flagStr(flags, 'kind'),
        cardinality: flagStr(flags, 'cardinality'),
        transport: flagStr(flags, 'transport'),
        lang: flagStr(flags, 'lang'),
        feature: flagStr(flags, 'feature'),
        tag: flagStr(flags, 'tag'),
        trust: flagStr(flags, 'trust'),
        status: flagStr(flags, 'status'),
        namespace: flagStr(flags, 'namespace'),
        sourceDomain: flagStr(flags, 'source-domain'),
        maxTokens: flagStr(flags, 'max-tokens'),
        limit: flagStr(flags, 'limit'),
        offset: flagStr(flags, 'offset'),
      },
      runOpts,
    );
  } else if (cmd === 'schemas' && (sub === 'list' || !sub)) {
    res = await runCliAction('schemas.list', {}, runOpts);
  } else if (cmd === 'schemas' && sub === 'get') {
    res = await runCliAction('schemas.get', { id: arg1 || flagStr(flags, 'id') }, runOpts);
  } else if (cmd === 'patterns' && (sub === 'list' || !sub)) {
    res = await runCliAction('patterns.list', {}, runOpts);
  } else if (cmd === 'patterns' && sub === 'get') {
    res = await runCliAction('patterns.get', { id: arg1 || flagStr(flags, 'id') }, runOpts);
  } else if (cmd === 'templates' && (sub === 'list' || !sub)) {
    res = await runCliAction('templates.list', {}, runOpts);
  } else if (cmd === 'templates' && sub === 'get') {
    res = await runCliAction('templates.get', { id: arg1 || flagStr(flags, 'id') }, runOpts);
  } else if (cmd === 'base-objects' && (sub === 'list' || !sub)) {
    res = await runCliAction('baseObjects.list', {}, runOpts);
  } else if (cmd === 'base-objects' && sub === 'get') {
    res = await runCliAction(
      'baseObjects.get',
      {
        id: arg1 || flagStr(flags, 'id'),
        lang: flagStr(flags, 'lang'),
        fields: flagStr(flags, 'fields'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'resolve') {
    res = await runCliAction(
      'contract.resolve',
      {
        contract: arg1 || flagStr(flags, 'contract', 'uri'),
        version: flagStr(flags, 'version') || null,
        range: flagStr(flags, 'range') || null,
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'get') {
    res = await runCliAction(
      'contract.get',
      {
        contract: arg1 || flagStr(flags, 'contract', 'uri'),
        version: flagStr(flags, 'version') || null,
        range: flagStr(flags, 'range') || null,
        fields: flagStr(flags, 'fields'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'versions') {
    res = await runCliAction('contract.versions', { contract: arg1 || flagStr(flags, 'contract', 'uri') }, runOpts);
  } else if (cmd === 'contract' && sub === 'init') {
    res = await runCliAction(
      'contract.init',
      {
        contract: arg1 || flagStr(flags, 'contract'),
        version: flagStr(flags, 'version') || null,
        name: flagStr(flags, 'name'),
        cardinality: flagStr(flags, 'cardinality') || 'singleton',
        failMode: flagStr(flags, 'fail-mode'),
        summary: flagStr(flags, 'summary') || '',
        dir: flagStr(flags, 'dir') || cwd,
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'lint') {
    res = await runCliAction('contract.lint', { path: arg1 || flagStr(flags, 'dir', 'file', 'target') }, runOpts);
  } else if ((cmd === 'contract' && sub === 'validate') || (cmd === 'validate' && sub === 'contract')) {
    res = await runCliAction(
      'contract.validate',
      {
        target: arg1 || flagStr(flags, 'target', 'contract', 'uri', 'dir', 'file'),
        version: flagStr(flags, 'version') || null,
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'install-local') {
    res = await runCliAction(
      'contract.installLocal',
      {
        dir: arg1 || flagStr(flags, 'dir', 'file'),
        scope: flagStr(flags, 'scope') || 'user',
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'diff') {
    res = await runCliAction(
      'contract.diff',
      {
        oldPath: arg1 || flagStr(flags, 'old'),
        newPath: arg2 || flagStr(flags, 'new'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'publish') {
    res = await runCliAction(
      'contract.publish',
      {
        dir: arg1 || flagStr(flags, 'dir'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'deprecate') {
    res = await runCliAction(
      'contract.deprecate',
      {
        contract: arg1 || flagStr(flags, 'contract'),
        reason: flagStr(flags, 'reason'),
        replacementId: flagStr(flags, 'replacement') || null,
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'yank') {
    res = await runCliAction(
      'contract.yank',
      {
        contract: arg1 || flagStr(flags, 'contract'),
        version: arg2 || flagStr(flags, 'version'),
        reason: flagStr(flags, 'reason'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'contract' && sub === 'delete') {
    res = await runCliAction(
      'contract.delete',
      {
        contract: arg1 || flagStr(flags, 'contract'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'registry' && sub === 'init') {
    res = await runCliAction(
      'registry.init',
      {
        dir: arg1 || flagStr(flags, 'dir') || cwd,
        domain: flagStr(flags, 'domain'),
        registryId: flagStr(flags, 'registry-id'),
        name: flagStr(flags, 'name'),
        baseUrl: flagStr(flags, 'base-url'),
      },
      runOpts,
    );
  } else if (cmd === 'registry' && sub === 'build') {
    res = await runCliAction(
      'registry.build',
      {
        dir: arg1 || flagStr(flags, 'dir') || cwd,
        outDir: flagStr(flags, 'out', 'out-dir'),
        domain: flagStr(flags, 'domain'),
        registryId: flagStr(flags, 'registry-id'),
        name: flagStr(flags, 'name'),
        baseUrl: flagStr(flags, 'base-url'),
        sign: Boolean(flags.sign),
        signKeyPath: flagStr(flags, 'sign-key') || null,
        kid: flagStr(flags, 'kid') || null,
      },
      runOpts,
    );
  } else if (cmd === 'registry' && sub === 'validate') {
    res = await runCliAction(
      'registry.validate',
      {
        dir: arg1 || flagStr(flags, 'dir') || cwd,
      },
      runOpts,
    );
  } else if (cmd === 'registry' && sub === 'export-worker') {
    res = await runCliAction(
      'registry.exportWorker',
      {
        outDir: arg1 || flagStr(flags, 'out', 'out-dir'),
        domain: flagStr(flags, 'domain'),
        registryId: flagStr(flags, 'registry-id'),
        name: flagStr(flags, 'name'),
        baseUrl: flagStr(flags, 'base-url'),
      },
      runOpts,
    );
  } else if (cmd === 'auth' && sub === 'register') {
    res = await runCliAction(
      'auth.register',
      {
        handle: arg1 || flagStr(flags, 'handle'),
        githubTokenEnv: flagStr(flags, 'github-token-env') || 'GITHUB_TOKEN',
        oidcJwt: flagStr(flags, 'oidc-jwt') || null,
        label: flagStr(flags, 'label'),
        noSave: Boolean(flags['no-save']),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'auth' && sub === 'domain-challenge') {
    res = await runCliAction(
      'auth.domainChallenge',
      {
        domain: arg1 || flagStr(flags, 'domain'),
        method: flagStr(flags, 'method') || 'well-known',
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'auth' && sub === 'domain-verify') {
    res = await runCliAction(
      'auth.domainVerify',
      {
        domain: arg1 || flagStr(flags, 'domain'),
        challengeId: flagStr(flags, 'challenge-id'),
        method: flagStr(flags, 'method'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'auth' && sub === 'token-create') {
    res = await runCliAction(
      'auth.tokenCreate',
      {
        label: flagStr(flags, 'label'),
        scopes: flagCsv(flags, 'scopes') ?? undefined,
        expiresInDays: flagStr(flags, 'expires-in-days') ? Number(flagStr(flags, 'expires-in-days')) : undefined,
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'auth' && sub === 'token-list') {
    res = await runCliAction(
      'auth.tokenList',
      {
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'auth' && sub === 'token-revoke') {
    res = await runCliAction(
      'auth.tokenRevoke',
      {
        tokenId: arg1 || flagStr(flags, 'id', 'token-id'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'validate' && sub === 'descriptor') {
    const jsonInput = flagStr(flags, 'json-input');
    res = await runCliAction(
      'validate.descriptor',
      {
        file: arg1 || flagStr(flags, 'file'),
        descriptorObj: jsonInput ? (parseJsonFlag(jsonInput, 'json-input') as ProviderDescriptor) : null,
        checkContract: !flags['no-contract-check'],
      },
      runOpts,
    );
  } else if (cmd === 'validate' && sub === 'capabilities') {
    res = await runCliAction(
      'validate.capabilities',
      {
        path: arg1 || flagStr(flags, 'path', 'dir', 'file') || cwd,
        checkContracts: !flags['no-contract-check'],
      },
      runOpts,
    );
  } else if (cmd === 'validate' && sub === 'envelope') {
    const jsonInput = flagStr(flags, 'json-input');
    res = await runCliAction(
      'validate.envelope',
      {
        file: arg1 || flagStr(flags, 'file'),
        envelopeObj: jsonInput ? (parseJsonFlag(jsonInput, 'json-input') as Record<string, unknown>) : null,
        kind: flagStr(flags, 'kind') || 'auto',
        contract: flagStr(flags, 'contract') || null,
        op: flagStr(flags, 'op') || null,
      },
      runOpts,
    );
  } else if (cmd === 'validate' && sub === 'bindings') {
    res = await runCliAction(
      'validate.bindings',
      {
        file: arg1 || flagStr(flags, 'file') || null,
        scope: flagStr(flags, 'scope') || 'auto',
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'validate' && sub === 'plugin') {
    res = await runCliAction(
      'validate.plugin',
      {
        dir: arg1 || flagStr(flags, 'dir') || cwd,
        runTck: Boolean(flags['run-tck']),
      },
      runOpts,
    );
  } else if (cmd === 'semver' && (sub === 'check' || !sub)) {
    res = await runCliAction(
      'semver.check',
      {
        version: arg1 || flagStr(flags, 'version'),
        range: arg2 || flagStr(flags, 'range') || null,
        channel: flagStr(flags, 'channel') || null,
        compareTo: flagStr(flags, 'compare-to') || null,
        ref: flagStr(flags, 'ref') || null,
        includePrerelease: Boolean(flags['include-prerelease']),
      },
      runOpts,
    );
  } else if (cmd === 'federate' && (sub === 'register' || !sub)) {
    res = await runCliAction(
      'federate.register',
      {
        wellKnownUrl: arg1 || sub || flagStr(flags, 'url'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'federate' && sub === 'sync') {
    res = await runCliAction(
      'federate.sync',
      {
        domain: arg1 || flagStr(flags, 'domain'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'federate' && sub === 'unregister') {
    res = await runCliAction(
      'federate.unregister',
      {
        domain: arg1 || flagStr(flags, 'domain'),
        registry: flagStr(flags, 'registry'),
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'lock' && sub === 'generate') {
    res = await runCliAction(
      'lock.generate',
      {
        contracts: flagCsv(flags, 'contracts') ?? undefined,
        workspace: flagStr(flags, 'workspace'),
        lockfileName: flagStr(flags, 'file'),
        includeProviders: Boolean(flags['include-providers']),
      },
      runOpts,
    );
  } else if (cmd === 'lock' && sub === 'verify') {
    res = await runCliAction(
      'lock.verify',
      {
        workspace: flagStr(flags, 'workspace'),
        lockfileName: flagStr(flags, 'file'),
      },
      runOpts,
    );
  } else if (cmd === 'feed') {
    res = await runCliAction('feed', { registry: flagStr(flags, 'registry') }, runOpts);
  } else if (cmd === 'construct' && sub === 'plan') {
    res = await runCliAction(
      'construct.plan',
      {
        contract: flagStr(flags, 'contract') || arg1,
        version: flagStr(flags, 'version') || null,
        role: flagStr(flags, 'role') || 'provider',
        pluginName: flagStr(flags, 'plugin-name'),
        providerId: flagStr(flags, 'provider-id'),
        lang: flagStr(flags, 'lang') || 'esm',
        transport: flagStr(flags, 'transport') || 'exec',
        features: flagCsv(flags, 'features'),
      },
      runOpts,
    );
  } else if (cmd === 'providers' && (sub === 'list' || !sub)) {
    res = await runCliAction(
      'providers.list',
      {
        contract: flagStr(flags, 'contract') || arg1,
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'providers' && sub === 'directory') {
    res = await runCliAction(
      'providers.directory',
      {
        contract: flagStr(flags, 'contract') || arg1 || null,
        trust: flagStr(flags, 'trust') || null,
        providerId: flagStr(flags, 'provider-id') || null,
        tckPassed: flags['tck-passed'] ? true : null,
        registry: flagStr(flags, 'registry') || null,
      },
      runOpts,
    );
  } else if (cmd === 'providers' && sub === 'attest') {
    const checksPassedStr = flagStr(flags, 'checks-passed');
    const checksTotalStr = flagStr(flags, 'checks-total');
    res = await runCliAction(
      'providers.attest',
      {
        providerId: flagStr(flags, 'provider-id') || arg1,
        contractId: flagStr(flags, 'contract-id', 'contract') || arg2,
        contractVersion: flagStr(flags, 'contract-version', 'version'),
        pluginName: flagStr(flags, 'plugin-name'),
        pluginVersion: flagStr(flags, 'plugin-version'),
        repositoryUrl: flagStr(flags, 'repo', 'repository-url') || null,
        marketplace: flagStr(flags, 'marketplace') || null,
        tckPassed: flags['tck-passed'] === false ? false : Boolean(flags['tck-passed'] ?? true),
        tckChecksPassed: checksPassedStr ? Number(checksPassedStr) : undefined,
        tckChecksTotal: checksTotalStr ? Number(checksTotalStr) : undefined,
        tckSha256: flagStr(flags, 'tck-sha256') || null,
        summary: flagStr(flags, 'summary'),
        registry: flagStr(flags, 'registry') || null,
        tokenEnv: flagStr(flags, 'token-env'),
      },
      runOpts,
    );
  } else if (cmd === 'providers' && sub === 'register') {
    const jsonInput = flagStr(flags, 'json-input');
    const descriptor: ProviderDescriptor = jsonInput
      ? (parseJsonFlag(jsonInput, 'json-input') as ProviderDescriptor)
      : (() => {
          const file = flagStr(flags, 'file') || arg1;
          if (!file) throw new Error('Missing --file <descriptor.json> or --json-input');
          return JSON.parse(fs.readFileSync(path.resolve(cwd, file), 'utf8')) as ProviderDescriptor;
        })();
    res = await runCliAction('providers.register', { descriptor }, runOpts);
  } else if (cmd === 'providers' && sub === 'unregister') {
    res = await runCliAction(
      'providers.unregister',
      {
        contract: arg1 || flagStr(flags, 'contract'),
        provider: arg2 || flagStr(flags, 'provider'),
      },
      runOpts,
    );
  } else if (cmd === 'providers' && sub === 'sync-plugin') {
    res = await runCliAction(
      'providers.syncPlugin',
      {
        dir: arg1 || flagStr(flags, 'dir', 'path') || cwd,
        prune: Boolean(flags.prune),
        dryRun: Boolean(flags['dry-run']),
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'explain') {
    res = await runCliAction(
      'explain',
      {
        contract: sub || flagStr(flags, 'contract') || null,
        contractRange: flagStr(flags, 'range', 'contract-range') || null,
        includePrerelease: Boolean(flags['include-prerelease']),
        cardinality: flagStr(flags, 'cardinality') || 'singleton',
        lockfileMode: flagStr(flags, 'lockfile-mode') || null,
        lockfilePath: flagStr(flags, 'lockfile') || null,
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'bind') {
    res = await runCliAction(
      'bind',
      {
        contract: sub || flagStr(flags, 'contract'),
        provider: arg1 || flagStr(flags, 'provider') || null,
        contractRange: flagStr(flags, 'range', 'contract-range') ?? null,
        order: flagCsv(flags, 'order'),
        disabled: flagCsv(flags, 'disabled'),
        mode: flagStr(flags, 'mode') ?? null,
        failMode: flagStr(flags, 'fail-mode') ?? null,
        scope: flagStr(flags, 'scope') || 'user',
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'invoke') {
    const paramsRaw = flagStr(flags, 'params');
    const mockRaw = flagStr(flags, 'mock-json');
    res = await runCliAction(
      'invoke',
      {
        contract: sub || flagStr(flags, 'contract'),
        op: arg1 || flagStr(flags, 'op'),
        provider: flagStr(flags, 'provider') || 'auto',
        params: paramsRaw ? (parseJsonFlag(paramsRaw, 'params') as Record<string, unknown>) : {},
        mockResult: mockRaw ? parseJsonFlag(mockRaw, 'mock-json') : undefined,
        cardinality: flagStr(flags, 'cardinality') || null,
        contractRange: flagStr(flags, 'range', 'contract-range') || null,
        policy: flagStr(flags, 'policy') || null,
        failMode: flagStr(flags, 'fail-mode') || null,
        validateOutput: !flags['no-validate-output'],
        lockfileMode: flagStr(flags, 'lockfile-mode') || null,
        lockfilePath: flagStr(flags, 'lockfile') || null,
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'compare') {
    const paramsRaw = flagStr(flags, 'params');
    const mockRaw = flagStr(flags, 'mock-json');
    res = await runCliAction(
      'compare',
      {
        contract: sub || flagStr(flags, 'contract'),
        op: arg1 || flagStr(flags, 'op'),
        providers: flagCsv(flags, 'providers'),
        params: paramsRaw ? (parseJsonFlag(paramsRaw, 'params') as Record<string, unknown>) : {},
        mockResult: mockRaw ? parseJsonFlag(mockRaw, 'mock-json') : undefined,
        contractRange: flagStr(flags, 'range', 'contract-range') || null,
        validateOutput: !flags['no-validate-output'],
        lockfileMode: flagStr(flags, 'lockfile-mode') || null,
        lockfilePath: flagStr(flags, 'lockfile') || null,
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'verify') {
    res = await runCliAction(
      'verify',
      {
        contract: sub || flagStr(flags, 'contract'),
        provider: arg1 || flagStr(flags, 'provider') || null,
        contractVersion: flagStr(flags, 'contract-version', 'version') || null,
        descriptorPath: flagStr(flags, 'descriptor') || null,
        strictNegative: Boolean(flags['strict-negative']),
        runComposition: !flags['no-composition'],
        workspace: flagStr(flags, 'workspace'),
      },
      runOpts,
    );
  } else if (cmd === 'events' && sub === 'test') {
    const dataRaw = flagStr(flags, 'data');
    res = await runCliAction(
      'events.test',
      {
        contract: arg1 || flagStr(flags, 'contract'),
        type: flagStr(flags, 'type'),
        subject: flagStr(flags, 'subject'),
        data: dataRaw ? (parseJsonFlag(dataRaw, 'data') as Record<string, unknown>) : undefined,
      },
      runOpts,
    );
  } else if (cmd === 'config' && (sub === 'get' || !sub)) {
    res = await runCliAction('config.get', {}, runOpts);
  } else if (cmd === 'config' && sub === 'catalog-add') {
    const priorityRaw = flagStr(flags, 'priority');
    res = await runCliAction(
      'config.catalogAdd',
      {
        id: flagStr(flags, 'id') || arg1,
        source: flagStr(flags, 'source') || arg2,
        priority: priorityRaw ? Number(priorityRaw) : 200,
        domains: flagCsv(flags, 'domains') ?? [],
        scopes: flagCsv(flags, 'scopes') ?? [],
        authTokenEnv: flagStr(flags, 'auth-token-env') || null,
        verifyIntegrity: !flags['no-verify-integrity'],
      },
      runOpts,
    );
  } else if (cmd === 'config' && sub === 'catalog-remove') {
    res = await runCliAction('config.catalogRemove', { id: arg1 || flagStr(flags, 'id') }, runOpts);
  } else if (cmd === 'config' && sub === 'mode') {
    res = await runCliAction('config.mode', { mode: arg1 || flagStr(flags, 'mode') }, runOpts);
  } else if (cmd === 'config' && sub === 'cache-clear') {
    res = await runCliAction('config.cacheClear', {}, runOpts);
  } else if (cmd === 'codegen' && sub === 'add-target') {
    res = await runCliAction(
      'codegen.addTarget',
      {
        lang: arg1 || flagStr(flags, 'lang'),
        out: flagStr(flags, 'out', 'dir'),
      },
      runOpts,
    );
  } else if (cmd === 'codegen' && sub === 'verify-target') {
    res = await runCliAction(
      'codegen.verifyTarget',
      {
        lang: arg1 || flagStr(flags, 'lang'),
        out: flagStr(flags, 'out', 'dir') || null,
      },
      runOpts,
    );
  } else if (cmd === 'codegen') {
    res = await runCliAction(
      'codegen',
      {
        contract: sub || flagStr(flags, 'contract', 'uri'),
        lang: flagStr(flags, 'lang') || 'ts',
        out: flagStr(flags, 'out', 'dir'),
        version: flagStr(flags, 'version') || null,
        range: flagStr(flags, 'range') || null,
        packageName: flagStr(flags, 'package-name') || null,
        providerId: flagStr(flags, 'provider-id') || null,
        pluginName: flagStr(flags, 'plugin-name') || null,
        transport: (flagStr(flags, 'transport') as 'exec' | 'static' | 'state' | 'ipc' | 'hybrid' | undefined) ?? undefined,
        spi: !flags['no-spi'],
      },
      runOpts,
    );
  } else if (cmd === 'doctor') {
    res = await runCliAction('doctor', { prune: Boolean(flags.prune) }, runOpts);
  } else {
    throw new Error(`Unknown command: ${positional.join(' ')}`);
  }

  const ok = !(res && 'ok' in res && res.ok === false);
  return {
    kind: 'action',
    ok,
    exitCode: ok ? 0 : 1,
    result: res,
  };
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
