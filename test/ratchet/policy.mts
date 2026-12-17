import assert from 'node:assert/strict';

export const metrics = ['lines', 'statements', 'functions', 'branches'] as const;
type Metric = (typeof metrics)[number];
export interface Counts {
  readonly covered: number;
  readonly total: number;
}
export type Metrics = Readonly<Record<Metric, Counts>>;
export interface Policy {
  readonly diffPercent: number;
  readonly ceilingPercent: number;
  readonly maxLiftPercent: number;
  readonly liftUnits: number;
  readonly baseline: Metrics;
}
export function measure(read: (key: Metric) => Counts): Metrics {
  return {
    lines: read('lines'),
    statements: read('statements'),
    functions: read('functions'),
    branches: read('branches'),
  };
}
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  assert(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max,
    'Invalid coverage number'
  );
  return value;
}
export function policy(value: unknown): Policy {
  assert(
    value &&
      typeof value === 'object' &&
      'baseline' in value &&
      'diffPercent' in value &&
      'ceilingPercent' in value &&
      'maxLiftPercent' in value &&
      'liftUnits' in value
  );
  const b = value.baseline;
  assert(b && typeof b === 'object');
  const lift = value.maxLiftPercent;
  assert(typeof lift === 'number');
  return {
    diffPercent: integer(value.diffPercent, 1, 100),
    ceilingPercent: integer(value.ceilingPercent, 1, 100),
    maxLiftPercent: integer(lift * 100, 1, 10000) / 100,
    liftUnits: integer(value.liftUnits, 1),
    baseline: measure((key) => {
      const pair: unknown = Object.getOwnPropertyDescriptor(b, key)?.value;
      assert(
        pair && typeof pair === 'object' && 'covered' in pair && 'total' in pair,
        'Missing coverage for ' + key
      );
      const total = integer(pair.total, 1);
      return { covered: integer(pair.covered, 0, total), total };
    }),
  };
}
function gain(now: Counts, old: Counts): bigint {
  return BigInt(now.covered) * BigInt(old.total) - BigInt(old.covered) * BigInt(now.total);
}
export function evaluate(p: Policy, current: Metrics, diff: Metrics, production: boolean): string[] {
  const failures: string[] = [];
  for (const key of metrics) {
    const base = p.baseline[key],
      now = current[key],
      change = diff[key];
    if (BigInt(change.covered) * 100n < BigInt(change.total) * BigInt(p.diffPercent)) failures.push(key + ' diff');
    const delta = gain(now, base);
    const mature = BigInt(base.covered) * 100n >= BigInt(p.ceilingPercent) * BigInt(base.total);
    const liftRequired = production && !mature;
    // Exact rational comparisons against both arms of min(percent, units / total).
    if (
      !now.total ||
      delta < 0n ||
      (liftRequired &&
        delta * 10000n < BigInt(p.maxLiftPercent * 100) * BigInt(base.total) * BigInt(now.total) &&
        delta < BigInt(p.liftUnits) * BigInt(base.total))
    )
      failures.push(key + ' baseline');
  }
  return failures;
}
export function promote(p: Policy, current: Metrics): Policy {
  return {
    ...p,
    baseline: measure((key) => (gain(current[key], p.baseline[key]) > 0n ? current[key] : p.baseline[key])),
  };
}
