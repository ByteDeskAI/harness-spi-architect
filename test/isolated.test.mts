import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createDockerTransport, type DockerOptions } from '../lib/isolated.mts';
import { createKernel, type KernelContext, type KernelPolicy } from '../lib/kernel.mts';

interface Message { readonly text: string }
function valid(v: unknown): v is Message {
  return !!v && typeof v === 'object' && 'text' in v && typeof v.text === 'string';
}
const image = 'example.org/team/echo@sha256:' + 'a'.repeat(64);
const policy: KernelPolicy = {
  contract: 'local/example@1', op: 'echo', provider: 'baseline', callers: ['host'],
  boundary: 'external', guards: ['authorize'], redactors: ['project'], timeoutMs: 5000,
};
function context(signal = new AbortController().signal): KernelContext {
  return { boundary: 'external', direction: 'request', contract: policy.contract, caller: 'host',
    op: 'echo', provider: policy.provider, signal };
}

interface Fixture {
  readonly options: DockerOptions<Message>;
  log(): string;
}

// This synthetic CLI records configuration and replies to one line locally.
// No client installation, daemon socket, provider image or network is used.
function fixture(t: TestContext): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'architect-fake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, 'fake.mts');
  const logfile = join(dir, 'events');
  writeFileSync(binary, '#!' + process.execPath + '\n' + `
import {appendFileSync,readFileSync} from 'node:fs';
const args = process.argv.slice(2);
const log = (s: string): void => appendFileSync(import.meta.dirname + '/events', s + '\\n');
log(args.join(' '));
if (Object.keys(process.env).some(key => !['HOME','__CF_USER_TEXT_ENCODING'].includes(key))) throw new Error('Unexpected client environment');
if (args[4] === 'image') console.log(args.at(-1)?.includes('volume') ? '{"data":{}}' : 'null');
if (args[4] === 'run') {
  const input = readFileSync(0,'utf8');
  log(input);
  const msg: unknown = JSON.parse(input);
  if (!msg || typeof msg !== 'object' || !('id' in msg) || !('params' in msg) ||
    !msg.params || typeof msg.params !== 'object' || !('text' in msg.params)) throw new Error('Bad input');
  const mode = msg.params.text;
  const response = {spi:'0.2',id:mode==='wrong-id'?'bad':msg.id,
    provider:mode==='wrong-provider'?'bad':'baseline',ok:mode!=='failed',result:mode==='bad-shape'?{}:msg.params};
  if (mode==='slow') setTimeout(()=>process.exit(1),9000);
  else if (mode==='large') console.log('x'.repeat(2**21));
  else {
    if (mode==='multi') console.log('extra line');
    console.log(JSON.stringify(response));
  }
}
`, { mode: 0o700 });
  return {
    options: { id: 'baseline', socket: '/run/test-only.sock', binary, image, timeoutMs: 4500, output: valid },
    log: () => existsSync(logfile) ? readFileSync(logfile, 'utf8') : '',
  };
}

const local = { skip: process.platform === 'win32' };
test('isolated Docker host adapter sends only the projected SPI envelope with fixed limits', local, async t => {
  const {options, log} = fixture(t);
  const kernel = createKernel<Message, Message>(policy, {
    input: valid, output: valid, isolated: createDockerTransport(options),
    guards: [{id:'authorize', evaluate: () => ({decision:'allow'})}],
    redactors: [{id:'project', redact: () => ({clean:true,redactedPayload:{text:'safe'}})}],
  });
  const reply = await kernel.invoke({caller:'host',contract:policy.contract,provider:'baseline',op:'echo',params:{text:'private'}});
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.result, {text:'safe'});
  assert.doesNotMatch(log(), /private|--mount|--volume|--privileged|--env|caller/);
  for (const arg of ['--host unix:///run/test-only.sock', 'image inspect', 'run --rm -i', '--pull=never',
    '--read-only','--network=none','--memory=128m','--memory-swap=128m','--cpus=0.5','--pids-limit=64',
    '--user=65532:65532','--cap-drop=ALL','--security-opt=no-new-privileges=true','--log-driver=none',image,
    '"spi":"0.2"','"op":"echo"','"contract":"local/example@1"','"params":{"text":"safe"}']) {
    assert.ok(log().includes(arg), arg);
  }
  const home = /^--config (.+?) --host/.exec(log())?.[1];
  assert.ok(home && !existsSync(home));
});

test('invalid image or client settings, cancelled calls and oversized requests fail before dispatch',local,async t => {
  const {options,log}=fixture(t);
  for (const change of [{image:'example.org/team/echo:latest'}, {image:'--bad@sha256:'+'a'.repeat(64)}, {binary:'docker'},
    {socket:'tcp://example.org:123'}, {timeoutMs:0}]) assert.throws(()=>createDockerTransport({...options,...change}));
  const adapter=createDockerTransport<Message,Message>(options);
  await assert.rejects(async()=>adapter.invokeIsolated('echo',{text:'safe'},context(AbortSignal.abort())));
  await assert.rejects(async()=>adapter.invokeIsolated('echo',{text:'x'.repeat(2**20)},context()));
  await assert.rejects(async()=>adapter.invokeIsolated('echo',{text:'safe'},{...context(),boundary:'internal'}));
  assert.equal(log(),'');
  const volume=createDockerTransport<Message,Message>({...options,image:image.replace('echo','volume')});
  await assert.rejects(async()=>volume.invokeIsolated('echo',{text:'safe'},context()));
  assert.match(log(),/image inspect/);
  assert.doesNotMatch(log(),/run --rm/);
});

test('invalid envelopes and excessive output fail closed with redacted errors',local,async t => {
  const {options}=fixture(t);
  const adapter=createDockerTransport<Message,Message>(options);
  for(const text of ['wrong-id','wrong-provider','bad-shape','multi','failed','large']) {
    await assert.rejects(async()=>adapter.invokeIsolated('echo',{text},context()),/^Error: External provider failed$/);
  }
});

test('deadline kills the client and requests removal of the same one-shot container',local,async t=>{
  const {options,log}=fixture(t);
  const adapter=createDockerTransport<Message,Message>({...options,timeoutMs:1200});
  await assert.rejects(async()=>adapter.invokeIsolated('echo',{text:'slow'},context()),/External provider failed/);
  const name=/--name (spi-architect-[a-f0-9-]+)/.exec(log())?.[1];
  assert.ok(name && log().includes('rm --force '+name));
});
