// Optional host-owned adapter. Only the application chooses the Docker CLI,
// local daemon and pinned provider image. No shell or runtime discovery.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { TextDecoder } from 'node:util';
import type { IsolatedTransport, KernelContext } from './kernel.mts';

export interface DockerOptions<O> {
  readonly id: string;
  readonly binary: string;
  readonly socket: string;
  readonly image: string;
  readonly timeoutMs: number;
  readonly output: (data: unknown) => data is O;
}

interface Client {
  readonly binary: string;
  readonly socket: string;
  readonly home: string;
}

interface Envelope<I> {
  readonly spi: '0.2';
  readonly id: string;
  readonly contract: string;
  readonly op: string;
  readonly params: I;
}

const limit = 1024 * 1024;
const imageName = /^(?:[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]{1,5})?\/)[a-z0-9]+(?:[._/-][a-z0-9]+)*@sha256:[a-f0-9]{64}$/;

function docker(client: Client, args: string[], signal: AbortSignal, input = ''): Promise<string> {
  signal.throwIfAborted();
  const flags = ['--config', client.home, '--host', 'unix://' + client.socket];
  return new Promise((resolve, reject) => {
    const child = execFile(client.binary, [...flags, ...args], {
      cwd: client.home, env: { HOME: client.home }, signal, killSignal: 'SIGKILL',
      maxBuffer: limit, encoding: 'buffer', shell: false,
    }, (err, stdout) => {
      if (err || signal.aborted) return reject(new Error('Docker invocation failed'));
      try { resolve(new TextDecoder('utf-8', { fatal: true }).decode(stdout)); }
      catch { reject(new Error('Invalid provider encoding')); }
    });
    child.stdin?.on('error', () => { child.kill('SIGKILL'); });
    child.stdin?.end(input);
  });
}

function result<O>(line: string, id: string, provider: string, check: DockerOptions<O>['output']): O {
  if (!/^[^\r\n]+\r?\n$/.test(line)) throw new Error('Expected one response line');
  const parsed: unknown = JSON.parse(line);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || !('spi' in parsed) || parsed.spi !== '0.2'
      || !('provider' in parsed) || parsed.provider !== provider
      || !('id' in parsed) || parsed.id !== id || !('ok' in parsed) || parsed.ok !== true
      || 'error' in parsed || !('result' in parsed) || check(parsed.result) !== true) {
    throw new Error('Invalid provider response');
  }
  return parsed.result;
}

export function createDockerTransport<I, O>(options: DockerOptions<O>): IsolatedTransport<I, O> {
  const { binary, socket, image, id, timeoutMs, output } = options;
  if (process.platform === 'win32' || !isAbsolute(binary)
      || !/^\/[A-Za-z0-9_./-]+$/.test(socket) || socket.includes('..')
      || typeof image !== 'string' || image.length > 320 || !imageName.test(image)
      || typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000
      || typeof output !== 'function') throw new Error('Invalid Docker transport configuration');

  async function invokeIsolated(op: string, params: I, context: KernelContext): Promise<O> {
    if (context.boundary !== 'external' || context.direction !== 'request' || context.op !== op
        || context.provider !== id || context.signal.aborted) throw new Error('Invalid external context');
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]);
    const request: Envelope<I> = { spi: '0.2', id: randomUUID(), contract: context.contract, op, params };
    const input = JSON.stringify(request) + '\n';
    if (Buffer.byteLength(input) > limit) throw new Error('Request exceeds 1 MiB');
    const name = 'spi-architect-' + randomUUID();
    const home = await mkdtemp(join(tmpdir(), 'architect-docker-'));
    const client: Client = { binary, socket, home };
    let started = false;
    try {
      // A VOLUME instruction creates an implicit writable anonymous volume.
      const volumes = await docker(client, ['image', 'inspect', '--format', '{{json .Config.Volumes}}', image], signal);
      if (!['null', '{}'].includes(volumes.trim())) throw new Error('Unexpected image volumes');
      signal.throwIfAborted();
      started = true;
      const response = await docker(client, [
        'run', '--rm', '-i', '--name', name, '--pull=never', '--network=none', '--read-only',
        '--user=65532:65532', '--cap-drop=ALL', '--security-opt=no-new-privileges=true',
        '--memory=128m', '--memory-swap=128m', '--cpus=0.5', '--pids-limit=64',
        '--ipc=none', '--log-driver=none', '--no-healthcheck', image,
      ], signal, input);
      signal.throwIfAborted();
      return result(response, request.id, id, output);
    } catch {
      // Killing the CLI does not necessarily stop a daemon-owned container.
      if (started) await docker(client, ['rm', '--force', name], AbortSignal.timeout(3000)).catch(() => undefined);
      throw new Error('External provider failed');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
  return Object.freeze({ id, invokeIsolated });
}
