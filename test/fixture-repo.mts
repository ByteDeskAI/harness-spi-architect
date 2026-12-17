import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import type { TestContext } from 'node:test';

export class FixtureRepo {
  readonly root = mkdtempSync(join(tmpdir(), 'architect-case-'));
  readonly env: NodeJS.ProcessEnv = {
    HOME: this.root,
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
  };
  constructor(t: TestContext) {
    t.after(() => rmSync(this.root, { recursive: true, force: true }));
    this.git('init', '-q', '--object-format=sha1');
  }
  git(...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], {
      cwd: this.root,
      encoding: 'utf8',
      env: this.env,
    }).trim();
  }
  put(name: string, value: unknown): void {
    const file = join(this.root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value), {
      mode: 0o755,
    });
  }
  read(name: string): string {
    return readFileSync(join(this.root, name), 'utf8');
  }
  run(file: string, args: string[] = [], input = '', env: NodeJS.ProcessEnv = {}): SpawnSyncReturns<string> {
    return spawnSync(process.execPath, [resolve(file), ...args], {
      cwd: this.root,
      encoding: 'utf8',
      input,
      env: { ...this.env, ...env },
    });
  }
}
