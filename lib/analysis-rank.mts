import { posix } from 'node:path';
import { CONTRACTS } from '../runtime/catalog/src/contracts.mts';
import { contractVersionMatchesChannel, satisfiesSemver } from '../runtime/lib/semver.mts';
import { goPackagePath } from './analysis-go.mts';
import type { Declarations } from './declarations.mts';
import type { ContractCandidate, CycleReview, DependencyEdge, Evidence, Integration } from './analysis.mts';

interface RankingInput {
  readonly declarations: Declarations | null;
  readonly integrations: readonly Integration[];
  readonly edges: readonly DependencyEdge[];
  readonly cycleReviews: readonly CycleReview[];
}

const guarded = new Set(['http', 'network', 'process', 'filesystem']);
const fixture = /(?:^|\/)(?:tests?|testing|__tests__|fixtures?|testdata)(?:\/|$)|(?:\.test|\.spec)\.[^/]+$|_test\.go$/iu;

export function productionFile(file: string): boolean {
  return !fixture.test(file) && (!file.endsWith('.go') || goPackagePath(file) !== undefined);
}

// A declared channel is useful evidence even when the installed provider has not been exercised.
function declaredCandidates(declarations: Declarations | null): ContractCandidate[] {
  if (!declarations) return [];
  const { provides, consumes } = declarations;
  const ids = new Set([...provides, ...consumes].map(item => item.contract));
  const candidates: ContractCandidate[] = [];
  for (const id of ids) {
    const offers = provides.filter(item => item.contract === id);
    const demands = consumes.filter(item => item.contract === id);
    const pinned = CONTRACTS.find(c => c.id === id);
    const active = offers.filter(item => item.enabled);
    const required = new Set([
      ...(pinned?.features?.required ?? []),
      ...demands.flatMap(need => need.requiredFeatures ?? []),
    ]);
    const matching = active.filter(item => item.contractVersion &&
      contractVersionMatchesChannel(id, item.contractVersion) &&
      [...required].every(feature => item.features?.includes(feature)) &&
      demands.every(need => !need.contractRange || satisfiesSemver(item.contractVersion, need.contractRange)));
    const reuse = matching.length > 0;
    const origin = pinned ? 'Catalog ' + pinned.version + '.' : 'Outside the pinned catalog.';
    const advice = reuse
      ? 'Check the declared provider ' + matching.map(item => item.id ?? id).join(', ') +
        ' for reuse. Verify required operations and runtime availability before binding.'
      : offers.length ? 'Check enabled providers, channel versions, ranges and required features before reuse.'
      : 'Verify that a provider satisfies the requested features and version range before binding.';
    const role = offers.length && demands.length ? 'Provided and consumed' : offers.length ? 'Provided' : 'Consumed';
    candidates.push({
      id, title: role + ' · ' + (pinned?.name ?? id), action: reuse ? 'reuse' : 'review',
      score: reuse ? 100 : 97, rationale: origin + ' ' + advice,
      evidence: [...offers, ...demands].map(item => ({ file: 'capabilities.json', line: item.line, symbol: id })),
    });
  }
  return candidates;
}

function integrationCandidates(signals: readonly Integration[], existing: ReadonlySet<string>): ContractCandidate[] {
  const candidates: ContractCandidate[] = [];
  const controls: Evidence[] = [];
  for (const { kind, name, evidence } of signals) {
    const callers = new Map<string, Evidence>();
    for (const item of evidence) {
      if (productionFile(item.file) && !callers.has(item.file)) callers.set(item.file, item);
    }
    if (!callers.size) continue;
    const examples = [...callers.values()].slice(0, 8);
    if (guarded.has(kind)) controls.push(...examples.slice(0, 2));
    if (kind === 'messaging' && existing.has('agent-messaging@1')) continue;
    const id = 'local/' + kind + '-port@1';
    if (existing.has(id)) continue;
    candidates.push({
      id, title: name, action: 'propose',
      score: Math.min(89, 55 + Math.ceil(4 * Math.log2(1 + callers.size)) + (guarded.has(kind) ? 10 : 0)),
      rationale: 'Review ' + name.toLowerCase() + ' in ' + callers.size + (callers.size === 1 ? ' file. ' : ' files. ') +
        'Check for an existing adapter before introducing a new port.',
      evidence: examples,
    });
  }
  if (controls.length && !existing.has('policy-guard@1')) candidates.push({
    id: 'policy-guard@1', title: 'File write, command and network policy', action: 'review', score: 90,
    rationale: 'Compare these operations with the catalog policy checks before dispatch. Imports alone do not prove execution.',
    evidence: controls.slice(0, 8),
  });
  return candidates;
}

interface Target {
  readonly callers: Map<string, Evidence>;
  readonly group: string | undefined;
}

export function rank({ declarations, integrations, edges, cycleReviews }: RankingInput): ContractCandidate[] {
  const results = declaredCandidates(declarations);
  results.push(...integrationCandidates(integrations, new Set(results.map(item => item.id))));
  const cycles = new Map<string, CycleReview>();
  for (const review of cycleReviews) for (const path of review.members) cycles.set(path, review);
  const risks = new Map<string, Set<string>>();
  for (const signal of integrations) {
    if (!guarded.has(signal.kind)) continue;
    for (const ref of signal.evidence) {
      if (!productionFile(ref.file)) continue;
      const file = goPackagePath(ref.file) ?? ref.file;
      if (!risks.has(file)) risks.set(file, new Set());
      risks.get(file)?.add(signal.kind);
    }
  }
  const inbound = new Map<string, Target>();
  for (const edge of edges) {
    const source = edge.swiftTarget?.path ?? goPackagePath(edge.from);
    if (edge.kind !== 'local' || !productionFile(edge.from) || fixture.test(edge.to) || (source && fixture.test(source))) continue;
    const group = edge.swiftTarget ? 'Swift target' : source ? 'Go package' : undefined;
    if (!inbound.has(edge.to)) inbound.set(edge.to, { callers: new Map(), group });
    inbound.get(edge.to)?.callers.set(source ?? edge.from, {
      file: edge.from, line: edge.line, symbol: edge.specifier ?? edge.to,
    });
  }
  const ids = new Set(results.map(item => item.id));
  for (const [file, { callers, group: unit }] of inbound) {
    const name = unit ? (file === '.' ? 'root' : file) : file.slice(0, -posix.extname(file).length);
    const stem = name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').slice(-44).replace(/^-|-$/gu, '');
    const base = 'local/module-' + (stem || 'service');
    let id = base + '@1';
    for (let i = 2; ids.has(id); i++) id = base + '-' + i + '@1';
    ids.add(id);
    const operations = [...(risks.get(file) ?? [])].sort();
    const breadth = new Set([...callers.keys()].map(source => posix.dirname(source))).size;
    const coupling = Math.min(23, Math.ceil(5 * Math.log2(callers.size + 1))) + Math.min(8, 2 * (breadth - 1));
    const signals = operations.length ? ' Inspect ' + operations.join(', ') + ' access at this boundary.' : '';
    const cycle = cycles.get(file);
    const action = !cycle ? 'Check whether the shared implementation already exposes an appropriate interface.'
      : cycle.containsStaticCycle ? 'Trace the static cycle and isolate a stable interface before changing callers.'
      : cycle.typeImports.length ? 'Check the type-only edges before inferring a runtime cycle.'
      : 'This cycle depends on dynamic imports. Check when they run before changing the boundary.';
    const label = unit ?? 'file';
    const count = callers.size + ' importing ' + label + (callers.size === 1 ? '' : 's');
    const group = cycle?.members;
    const examples = [...callers].sort(([a], [b]) => Number(group?.includes(b) ?? false) - Number(group?.includes(a) ?? false));
    results.push({
      id, title: file, action: 'review',
      score: Math.min(95, 45 + coupling + Math.min(12, operations.length * 6) + (cycle?.containsStaticCycle ? 28 : cycle ? 18 : 0)),
      rationale: count + '. ' + action + signals,
      evidence: examples.slice(0, 8).map(([, item]) => item),
    });
  }
  return results.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1)).slice(0, 50);
}
