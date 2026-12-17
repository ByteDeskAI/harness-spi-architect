import assert from 'node:assert/strict';
import { globSync, readFileSync, readdirSync, realpathSync, lstatSync } from 'node:fs';
import type { Profiler } from 'node:inspector';
import { stripTypeScriptTypes } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mergeScriptCovs } from '@bcoe/v8-coverage';
import { convert } from 'ast-v8-to-istanbul';
import { parseAst } from 'rollup/parseAst';
import istanbul, { type CoverageMap } from 'istanbul-lib-coverage';

const sourcePattern =
  '{lib,scripts,runtime,studio,examples,site/scripts,site/src,site/worker}/**/*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}';
export function production(path: string): boolean {
  return (
    /^(?:lib|scripts|runtime|studio|examples|site\/(?:scripts|src|worker))\/.*\.[cm]?[jt]sx?$/.test(path) &&
    !/(?:\.d\.[cm]?ts|\.(?:spec|test)\.[jt]sx?|^site\/src\/test-setup\.ts)$/.test(path)
  );
}
function profile(item: unknown): item is Profiler.ScriptCoverage {
  return (
    !!item &&
    typeof item === 'object' &&
    'url' in item &&
    typeof item.url === 'string' &&
    'functions' in item &&
    Array.isArray(item.functions) &&
    item.functions.every(
      (fn: unknown) =>
        !!fn &&
        typeof fn === 'object' &&
        'functionName' in fn &&
        typeof fn.functionName === 'string' &&
        'isBlockCoverage' in fn &&
        typeof fn.isBlockCoverage === 'boolean' &&
        'ranges' in fn &&
        Array.isArray(fn.ranges) &&
        fn.ranges.length &&
        fn.ranges.every(
          (r: unknown) =>
            !!r &&
            typeof r === 'object' &&
            'count' in r &&
            Number.isInteger(r.count) &&
            'startOffset' in r &&
            Number.isInteger(r.startOffset) &&
            'endOffset' in r &&
            Number.isInteger(r.endOffset)
        )
    )
  );
}
export function verifiedCopy(root: string, source: string, relative = source): string {
  const copy = join(realpathSync(root), relative);
  assert(lstatSync(copy).isFile() && realpathSync(copy) === copy, 'Linked copy ' + source);
  assert(readFileSync(copy).equals(readFileSync(source)), 'Source bytes differ for ' + source);
  return copy;
}

export function mergeProfiles(
  code: string,
  scripts: Profiler.ScriptCoverage[]
): Profiler.ScriptCoverage | undefined {
  // Node appends a sourceURL after stripping TypeScript. The V8 merger keys
  // functions by both offsets, so verified copies at different paths would
  // otherwise split the module range while combining its child functions.
  for (const script of scripts) {
    const module = script.functions[0];
    const root = module?.ranges[0];
    if (module?.functionName !== '' || root?.startOffset !== 0) continue;
    if (root.endOffset === code.length + ('\n\n//# sourceURL=' + script.url).length) {
      root.endOffset = code.length;
    }
  }
  return mergeScriptCovs(scripts);
}

export async function aggregate(dir: string, suite: string, pins: string): Promise<CoverageMap> {
  const buckets = new Map<string, Profiler.ScriptCoverage[]>();
  const native = new Map<string, Profiler.ScriptCoverage[]>();
  const site = JSON.parse(readFileSync('site/coverage/coverage-final.json', 'utf8')) as unknown;
  assert(site && typeof site === 'object');
  const report = istanbul.createCoverageMap({});
  for (const file of globSync(sourcePattern).filter(production).sort()) {
    assert(lstatSync(file).isFile() && realpathSync(file) === resolve(file), 'Linked source ' + file);
    if (/^site\/(src|worker)\//.test(file)) {
      const entry: unknown = Object.getOwnPropertyDescriptor(site, resolve(file))?.value;
      assert(
        entry && typeof entry === 'object' && 'path' in entry && entry.path === resolve(file),
        'No Vitest coverage for ' + file
      );
      // Istanbul validates the complete file shape at this JSON boundary.
      report.addFileCoverage(
        istanbul.createFileCoverage(entry as import('istanbul-lib-coverage').FileCoverageData)
      );
      continue;
    }
    const bucket: Profiler.ScriptCoverage[] = [];
    native.set(file, bucket);
    buckets.set(pathToFileURL(file).href, bucket);
    if (file.startsWith('runtime/')) {
      buckets.set(pathToFileURL(verifiedCopy(suite, file, file.slice(8))).href, bucket);
    }
    if (file === 'scripts/pin-runtime.mts') {
      for (const name of ['catalog', 'integrity']) {
        buckets.set(pathToFileURL(verifiedCopy(join(pins, name), file)).href, bucket);
      }
    }
  }
  for (const file of readdirSync(dir)) {
    const data: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    assert(data && typeof data === 'object' && 'result' in data && Array.isArray(data.result));
    for (const script of data.result) {
      assert(profile(script), 'Invalid profile ' + file);
      buckets.get(script.url)?.push(script);
    }
  }
  assert(
    native.get('lib/analysis.mts')?.length && native.get('runtime/lib/client.mts')?.length,
    'Missing Node profiles'
  );
  for (const [file, scripts] of native) {
    const source = readFileSync(file, 'utf8');
    const code = /\.[cm]?ts$/.test(file) ? stripTypeScriptTypes(source) : source;
    const url = pathToFileURL(file).href;
    const coverage = mergeProfiles(code, scripts) ?? {
      url,
      functions: [
        {
          functionName: '',
          isBlockCoverage: true,
          ranges: [{ startOffset: 0, endOffset: code.length, count: 0 }],
        },
      ],
    };
    report.merge(await convert({ ast: parseAst(code), code, coverage: { ...coverage, url } }));
    assert(report.files().includes(resolve(file)), 'Missing coverage for ' + file);
  }
  return report;
}
