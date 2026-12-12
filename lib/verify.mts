import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { validateSpec, type Binding, type Spec } from './blueprint.mts';
import { fields, parse, type Workspace } from './workspace.mts';

export type VerificationMode = 'verify' | 'compare' | 'benchmark';
export type FixtureCode = 'PASS' | 'INVALID_INPUT' | 'INVALID_OUTPUT' | 'WRONG_VALUE' | 'THREW' | 'TIMEOUT';
export interface ProbeResult {
  readonly code: FixtureCode;
  readonly hash: string | null;
  readonly times: readonly number[];
}
export interface FixtureReport {
  readonly index: number;
  readonly ok: boolean;
  readonly code: FixtureCode;
  readonly iterations: number;
  readonly durationMs: number;
  readonly p50Ms?: number;
  readonly p95Ms?: number;
}
export interface ProviderReport {
  readonly binding: Binding;
  readonly ok: boolean;
  readonly fixtures: readonly FixtureReport[];
  readonly durationMs: number;
  readonly error?: string;
}
export interface ContractTest {
  readonly status: 'passed' | 'failed' | 'not-run';
  readonly durationMs: number;
  readonly error?: string;
}
export interface FixtureComparison {
  readonly index: number;
  readonly equal: boolean;
}
export interface VerificationReport {
  readonly ok: boolean;
  readonly mode: VerificationMode;
  readonly binding: Binding;
  readonly providers: readonly ProviderReport[];
  readonly comparison?: readonly FixtureComparison[];
  readonly contractTest: ContractTest;
  readonly error?: string;
}
interface Run {
  readonly report: ProviderReport;
  readonly hashes: readonly (string | null)[];
}
interface ProcessResult {
  readonly data?: string;
  readonly error?: string;
  readonly durationMs: number;
}

function ms(n: number): number { return Math.round(n * 1000) / 1000; }

// Trusted user code only. A clean environment and Node's permissions reduce
// accidental writes, but neither constitutes an OS sandbox. Use a dedicated
// pipe so even providers that log payloads cannot populate a verification log.
function runNode(ws: Workspace, file: string, spec: Spec, args: readonly string[]): ProcessResult {
  const probe = args.length > 0;
  const started = performance.now();
  const child = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=' + ws.root, '--allow-fs-read=' + import.meta.dirname,
    '--allow-fs-read=' + join(import.meta.dirname, '..', 'runtime'), '--max-old-space-size=128', file, ...args,
  ], {
    cwd: ws.root,
    shell: false,
    windowsHide: true,
    env: { NODE_ENV: 'test', TZ: 'UTC' },
    encoding: 'utf8',
    stdio: probe ? ['pipe', 'ignore', 'ignore', 'pipe'] : 'ignore',
    ...(probe ? { input: JSON.stringify(spec) } : {}),
    // Allow for Node startup and import. The child separately times the fixture suite.
    timeout: spec.timeoutMs + 1200,
    killSignal: 'SIGKILL',
    maxBuffer: 128 * 1024,
  });
  const durationMs = ms(performance.now() - started);
  if (child.error && 'code' in child.error && child.error.code === 'ETIMEDOUT') {
    return { durationMs, error: 'TIMEOUT' };
  }
  if (child.status !== 0 || child.error) {
    return { durationMs, error: probe ? 'Provider process or module load failed' : 'Generated contract tests failed' };
  }
  return probe ? { durationMs, data: child.output[3] ?? undefined } : { durationMs };
}

function decode(value: unknown, iterations: number): ProbeResult {
  const { code, hash, times } = fields(value, ['code', 'hash', 'times']);
  if (code !== 'PASS' && code !== 'INVALID_INPUT' && code !== 'INVALID_OUTPUT' &&
      code !== 'WRONG_VALUE' && code !== 'THREW' && code !== 'TIMEOUT') throw new Error();
  if (hash !== null && (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) throw new Error();
  if (!Array.isArray(times) || times.length > iterations ||
      (code === 'PASS' && (hash === null || times.length !== iterations))) throw new Error();
  const samples: number[] = [];
  for (const sample of times) {
    if (typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0 || sample > 120_000) throw new Error();
    samples.push(sample);
  }
  return { code, hash, times: samples };
}

function summarize(row: ProbeResult, index: number, benchmark: boolean): FixtureReport {
  const { code, times } = row;
  const iterations = times.length;
  const sorted = [...times].sort((a, b) => a - b);
  const percentile = (p: number): number => ms(sorted[Math.ceil(iterations * p) - 1] ?? 0);
  return {
    index, ok: code === 'PASS', code, iterations, durationMs: ms(times.reduce((sum, n) => sum + n, 0)),
    ...(benchmark && iterations ? { p50Ms: percentile(0.5), p95Ms: percentile(0.95) } : {}),
  };
}

function runProvider(ws: Workspace, spec: Spec, mode: VerificationMode, binding: Binding): Run {
  const fail = (error: string, durationMs = 0): Run =>
    ({ report: { binding, ok: false, fixtures: [], durationMs, error }, hashes: [] });
  const source = binding === 'candidate' ? spec.candidate : spec.source;
  if (!source) return fail('Provide a ' + binding + ' implementation');
  try {
    ws.read(source);
  } catch {
    return fail('Check that the provider source is a regular workspace file');
  }
  const child = runNode(ws, join(import.meta.dirname, 'verify-child.mts'), spec, [binding, mode]);
  const { durationMs } = child;
  if (child.error) return fail(child.error, durationMs);
  try {
    const payload = parse(child.data ?? '');
    if (payload.error === 'MISSING_EXPORT') return fail('Missing named function export', durationMs);
    if (!Array.isArray(payload.rows) || payload.rows.length !== spec.fixtures.length) throw new Error();
    const rows = payload.rows.map((row: unknown) => decode(row, mode === 'benchmark' ? 10 : 1));
    const fixtures = rows.map((row, index) => summarize(row, index, mode === 'benchmark'));
    const failed = fixtures.find(f => !f.ok);
    return {
      report: { binding, ok: !failed, fixtures, durationMs, ...(failed ? { error: failed.code } : {}) },
      hashes: rows.map(row => row.hash),
    };
  } catch {
    return fail('Invalid or incomplete provider test report', durationMs);
  }
}

function testPort(ws: Workspace, spec: Spec): ContractTest {
  const testFile = '.harness-spi/' + spec.name + '/contract.test.mts';
  try {
    if (ws.current(testFile) === null) return { status: 'not-run', durationMs: 0 };
    const { durationMs, error } = runNode(ws, ws.path(testFile), spec, []);
    return error ? { status: 'failed', durationMs, error } : { status: 'passed', durationMs };
  } catch {
    return { status: 'failed', durationMs: 0, error: 'Cannot read generated contract test safely' };
  }
}

/** Execute only after the host authorizes running the trusted workspace code. */
export function verify(ws: Workspace, input: Spec, mode: VerificationMode, binding: Binding): VerificationReport {
  const skipped: ContractTest = { status: 'not-run', durationMs: 0 };
  const fail = (error: string): VerificationReport => ({ ok: false, mode, binding, providers: [], contractTest: skipped, error });
  if ((mode !== 'verify' && mode !== 'compare' && mode !== 'benchmark') ||
      (binding !== 'baseline' && binding !== 'candidate')) return fail('Invalid verification mode or binding');
  let spec: Spec;
  try {
    spec = validateSpec(input);
  } catch {
    return fail('Invalid specification or synthetic fixtures');
  }
  if (spec.boundary === 'external') return fail('Supply an isolated transport and run the external contract tests in the trusted host');
  if (!spec.source) return fail('Provide a baseline source module before verification');
  if (!spec.candidate && (binding === 'candidate' || mode === 'compare')) return fail('Provide a candidate source module for comparison');
  const targets: Binding[] = mode !== 'verify' && spec.candidate ? ['baseline', 'candidate'] : [binding];
  const runs = targets.map(target => runProvider(ws, spec, mode, target));
  const providers = runs.map(run => run.report);
  const comparison = runs.length === 2 ? spec.fixtures.map((_, index) => {
    const first = runs[0]?.hashes[index];
    return { index, equal: !!first && first === runs[1]?.hashes[index] };
  }) : undefined;
  const current = providers.find(provider => provider.binding === binding);
  const contractTest = current?.ok ? testPort(ws, spec) : skipped;
  const error = providers.find(provider => !provider.ok)?.error ?? contractTest.error ??
    (comparison?.some(row => !row.equal) ? 'Provider results differ' : undefined);
  return {
    ok: !error, mode, binding, providers, contractTest,
    ...(comparison ? { comparison } : {}), ...(error ? { error } : {}),
  };
}
