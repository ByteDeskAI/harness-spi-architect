declare module '@bcoe/v8-coverage' {
  import type { Profiler } from 'node:inspector';
  export function mergeScriptCovs(profiles: Profiler.ScriptCoverage[]): Profiler.ScriptCoverage | undefined;
}
