// MCP is an adapter. Architect commands and the pinned SPI server both execute their CLI.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import { closeMcpCliWorker, handleRpc, MCP_APP_MIME, type JsonRpcResponse } from '../runtime/lib/mcp.mts';
import { permitted, tools, type Access } from './tools.mts';
import { supportsReviewedSources, type ReviewedSource } from './reviewed-source.mts';
import type { Fields } from './workspace.mts';

const script = fileURLToPath(new URL('../scripts/architect.mts', import.meta.url));
const resource = {
  uri: 'ui://harness-spi-architect/studio.html',
  name: 'Harness SPI Architect Studio',
  description: 'Inspect source dependencies, contract candidates and trust boundaries.',
  mimeType: MCP_APP_MIME,
  _meta: { ui: { prefersBorder: false } },
};
const limit = 1024 * 1024;
const maxReport = 16 * limit;

interface Session {
  readonly root: string;
  readonly access: Access;
  readonly reviewedSources: readonly ReviewedSource[];
}
type Id = number | string;
interface Request { readonly id: Id; readonly method: string; readonly params: Fields }
type Reply = JsonRpcResponse<object>;
interface ToolResult {
  readonly isError: boolean;
  readonly content: readonly { type: 'text'; text: string }[];
  readonly structuredContent: Fields;
}
interface Listing { readonly name: string; readonly description: string; readonly inputSchema: object }

function error(id: Id | null, code: number, message: string): Reply {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
function ok(id: Id, result: object): Reply {
  return { jsonrpc: '2.0', id, result };
}
function data(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}
function listing(item: unknown): item is Listing {
  return data(item) && typeof item.name === 'string' && typeof item.description === 'string' && data(item.inputSchema);
}
function output(payload: Fields, failed = false): ToolResult {
  return {
    structuredContent: payload,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError: failed || payload.ok === false,
  };
}
function failure(message: string): ToolResult {
  return output({ ok: false, error: message });
}

// Caller-controlled arguments stay off the command line. The command comes from the static registry.
function invoke({ root, reviewedSources }: Session, name: string, args: Fields): Promise<ToolResult> {
  const action = name.slice('architect_'.length);
  // Only the host can grant access. The child rechecks the file digest on every scan.
  const pins = supportsReviewedSources(action)
    ? reviewedSources.map(source => '--reviewed-source=' + source.sha256 + ':' + source.path)
    : [];
  // Switching runs up to five sequential provider/port checks, including
  // confirmation before rollback. Leave the child time to restore a binding.
  const suites = action === 'switch' ? 5 : action === 'verify' ? 2 :
    action === 'compare' || action === 'benchmark' ? 3 : 0;
  const timeout = suites ? 20_000 + suites * 62_000 : 60_000;
  return new Promise(resolve => {
    const child = execFile(process.execPath, [script, action, '--root', root, '--stdin', ...pins], {
      cwd: root, windowsHide: true, maxBuffer: maxReport, timeout, killSignal: 'SIGKILL',
      encoding: 'utf8', env: { ...process.env, ARCHITECT_ROOT: root },
    }, (err, stdout) => {
      if (err?.killed || err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        resolve(failure('Architect command stopped or exceeded its budget. Inspect changes before retrying.'));
        return;
      }
      try {
        const parsed: unknown = JSON.parse(stdout);
        if (data(parsed)) {
          resolve(output(parsed, Boolean(err)));
          return;
        }
      } catch { /* Never send untrusted diagnostics or a truncated document to the model. */ }
      resolve(failure('Architect CLI returned no complete object. Inspect the workspace before retrying.'));
    });
    child.stdin?.on('error', () => { /* Early exit is handled by the completion callback above. */ });
    child.stdin?.end(JSON.stringify(args));
  });
}

async function dispatch({ id, method, params }: Request, session: Session): Promise<Reply> {
  const { root, access } = session;
  const upstream = async (): Promise<JsonRpcResponse> => {
    const result = await handleRpc({ jsonrpc: '2.0', id, method, params }, { defaultCwd: root });
    if (!result) throw new Error('Missing SPI response');
    return result;
  };
  if (method === 'initialize') {
    const hello = await upstream();
    return ok(id, { ...hello.result, serverInfo: { name: pkg.name, version: pkg.version } });
  }
  if (method === 'ping') return ok(id, {});
  if (method === 'resources/list') {
    const resources = access === 'full' ? (await upstream()).result?.resources : [];
    return ok(id, { resources: [resource, ...(Array.isArray(resources) ? resources : [])] });
  }
  if (method === 'resources/templates/list') return access === 'full' ? upstream() : ok(id, { resourceTemplates: [] });
  if (method === 'resources/read') {
    if (typeof params.uri !== 'string') return error(id, -32602, 'Expected a resource URI');
    if (params.uri === resource.uri) {
      const text = readFileSync(new URL('../studio/index.html', import.meta.url), 'utf8');
      return ok(id, { contents: [{ uri: resource.uri, mimeType: resource.mimeType, text, _meta: resource._meta }] });
    }
    return access === 'full' ? upstream() : error(id, -32002, 'SPI resources require full host access');
  }

  const allows = (required: Access): boolean => permitted(access, required);
  const upstreamAccess = (name: string): Access => name === 'spi_semver_check' ? 'inspect' : 'full';
  const describe = (description: string, required: Access): string => allows(required)
    ? description : '[Unavailable. Requires ' + required + ' host access.] ' + description;

  if (method === 'tools/list') {
    const directory = (await upstream()).result?.tools;
    if (!Array.isArray(directory) || !directory.every(listing)) throw new Error('Invalid SPI tool directory');
    const builtins = directory.map((tool: Listing) => ({
      ...tool, description: describe(tool.description, upstreamAccess(tool.name)),
    }));
    const local = tools.map(({ access: required, ...tool }) => ({
      ...tool,
      description: describe(tool.description, required),
    }));
    return ok(id, { tools: [...local, ...builtins] });
  }
  if (method !== 'tools/call') return error(id, -32601, 'Unknown MCP method');
  const name = params.name;
  const args = params.arguments === undefined ? {} : params.arguments;
  if (typeof name !== 'string' || !data(args)) return error(id, -32602, 'Expected a tool name and object arguments');
  const local = tools.find(tool => tool.name === name);
  if (!local && !name.startsWith('spi_')) return error(id, -32602, 'Unknown tool');
  const required = local?.access ?? upstreamAccess(name);
  if (!allows(required)) return ok(id, failure('Denied. This tool requires ' + required + ' host access.'));
  if (local) return ok(id, await invoke(session, local.name, args));
  return upstream();
}

async function processLine(line: string | null, session: Session): Promise<Reply | null> {
  if (line === null) return error(null, -32600, 'Request exceeds 1 MiB');
  if (!line.trim()) return null;
  let message: unknown;
  try { message = JSON.parse(line); } catch { return error(null, -32700, 'Parse error'); }
  if (!data(message)) return error(null, -32600, 'Invalid request');
  const { id, method, params = {} } = message;
  if (message.jsonrpc !== '2.0' || typeof method !== 'string') return error(null, -32600, 'Invalid JSON-RPC request');
  if (id === undefined) return null; // Notifications must never dispatch a tool.
  if (typeof id !== 'string' && (typeof id !== 'number' || !Number.isSafeInteger(id))) {
    return error(null, -32600, 'Invalid request ID');
  }
  if (!data(params)) return error(id, -32602, 'Expected named parameters');
  try { return await dispatch({ id, method, params }, session); }
  catch { return error(id, -32603, 'MCP operation failed'); }
}

// Bound each NDJSON frame even if the client sends the newline in a later chunk.
async function* frames(input: AsyncIterable<Buffer>): AsyncGenerator<string | null> {
  let size = 0;
  const pending: Buffer[] = [];
  for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end === -1 ? chunk.length : end);
      size += part.length;
      if (size <= limit) pending.push(part);
      if (end === -1) break;
      yield size > limit ? null : Buffer.concat(pending).toString('utf8');
      pending.length = 0;
      size = 0;
      start = end + 1;
    }
  }
  if (size) yield size > limit ? null : Buffer.concat(pending).toString('utf8');
}

async function serve(session: Session): Promise<void> {
  try {
    for await (const line of frames(process.stdin)) {
      const result = await processLine(line, session);
      if (!result) continue;
      const text = JSON.stringify(result) + '\n';
      if (!process.stdout.write(text)) await once(process.stdout, 'drain');
    }
  } finally { closeMcpCliWorker(); }
}

export function startMcp(root: string, access: Access, reviewedSources: readonly ReviewedSource[] = []): void {
  void serve({ root, access, reviewedSources }).catch(() => {
    process.stderr.write('Architect MCP stream closed unexpectedly.\n');
    process.exitCode = 1;
  });
}
