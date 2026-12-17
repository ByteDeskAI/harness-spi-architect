import { SwiftPackages, type SwiftFileInfo } from './analysis-swift.mts';
import { productionFile, rank } from './analysis-rank.mts';
import { parseDeclarations, type Declarations } from './declarations.mts';
import { ContractEvidence, type ContractSite } from './contract-evidence.mts';
import { inventory, pathMatches, validGlob, type ScanOptions } from './analysis-scan.mts';
import { GoPackages, goPackagePath } from './analysis-go.mts';
import { dependency, framework, integration, references, type DependencyEdge, type IntegrationType } from './analysis-languages.mts';
export type { DependencyEdge } from './analysis-languages.mts';

export interface SourceFile extends SwiftFileInfo { readonly path: string; readonly language: string; readonly lines: number }
export interface Evidence { readonly file: string; readonly line: number; readonly symbol: string }
export interface Integration extends IntegrationType { readonly evidence: readonly Evidence[] }
export interface ContractCandidate {
  readonly id: string;
  readonly action: 'reuse' | 'review' | 'propose';
  readonly title: string;
  readonly score: number;
  readonly rationale: string;
  readonly evidence: readonly Evidence[];
}
export interface Diagrams { readonly dependencies: string; readonly context: string }
export interface Coverage {
  readonly excluded: number;
  readonly unsupported: number;
  readonly missing: number;
}
export interface TargetCoverage {
  readonly asset: number;
  readonly protected: number;
}
export interface CycleReview {
  readonly members: readonly string[];
  readonly containsStaticCycle: boolean;
  readonly dynamicImports: readonly Evidence[];
  readonly typeImports: readonly Evidence[];
}
export interface Analysis {
  readonly reviewedSources?: readonly string[];
  readonly declarations: Declarations | null;
  readonly contractSites: readonly ContractSite[];
  readonly processCalls: readonly Evidence[];
  readonly cycleReviews: readonly CycleReview[];
  readonly unresolved: Coverage;
  readonly targetOnly: TargetCoverage;
  readonly languages: readonly string[];
  readonly frameworks: readonly string[];
  readonly files: readonly SourceFile[];
  readonly edges: readonly DependencyEdge[];
  /** Each group is one strongly connected component. Order does not imply traversal. */
  readonly cycles: readonly (readonly string[])[];
  readonly integrations: readonly Integration[];
  readonly recommendations: readonly ContractCandidate[];
  readonly diagrams: Diagrams;
  readonly evidence: readonly Evidence[];
  readonly warnings: readonly string[];
  readonly truncated: boolean;
}
export interface DependencyRule { readonly from: string; readonly to: string; readonly reason?: string }
export interface DependencyViolation extends DependencyEdge { readonly reason: string }
export interface GovernanceReport {
  readonly reviewedSources?: readonly string[];
  readonly warnings?: readonly string[];
  readonly ok: boolean;
  readonly violations: readonly DependencyViolation[];
  readonly truncated: boolean;
}
interface Signal extends IntegrationType { readonly evidence: Evidence[] }

// Group module dependencies while retaining the actual evidence file and line.
function graphSource(edge: DependencyEdge): string {
  return edge.swiftTarget?.path ?? goPackagePath(edge.from) ?? edge.from;
}

// Strongly connected components give one actionable group per dependency cycle cluster.
function cycleGroups(edges: readonly DependencyEdge[]): string[][] {
  const outgoing = new Map<string, Set<string>>();
  const incoming = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.kind !== 'local') continue;
    const from = graphSource(edge);
    const { to } = edge;
    if (!outgoing.has(from)) outgoing.set(from, new Set());
    if (!incoming.has(to)) incoming.set(to, new Set());
    outgoing.get(from)?.add(to);
    incoming.get(to)?.add(from);
  }
  const visited = new Set<string>();
  const order: string[] = [];
  function visit(path: string): void {
    if (visited.has(path)) return;
    visited.add(path);
    for (const next of outgoing.get(path) ?? []) visit(next);
    order.push(path);
  }
  for (const path of outgoing.keys()) visit(path);
  const groups: string[][] = [];
  for (const path of order.reverse()) {
    if (!visited.has(path)) continue;
    const group: string[] = [];
    const work: string[] = [path];
    while (work.length) {
      const node = work.pop();
      if (node === undefined || !visited.delete(node)) continue;
      group.push(node);
      for (const previous of incoming.get(node) ?? []) work.push(previous);
    }
    if (group.length > 1 || outgoing.get(path)?.has(path)) groups.push(group.sort());
  }
  return groups;
}

function reviewCycles(edges: readonly DependencyEdge[], cycles: readonly string[][]): CycleReview[] {
  if (!cycles.length) return [];
  const membership = new Map<string, number>();
  cycles.forEach((group, index) => group.forEach(path => membership.set(path, index)));
  const dynamic = cycles.map((): Evidence[] => []);
  const types = cycles.map((): Evidence[] => []);
  for (const edge of edges) {
    if (!(edge.dynamic || edge.typeOnly) || edge.kind !== 'local') continue;
    const source = membership.get(graphSource(edge));
    if (source !== undefined && source === membership.get(edge.to)) {
      const target = edge.dynamic ? dynamic : types;
      target[source]?.push({ file: edge.from, line: edge.line, symbol: edge.to });
    }
  }
  // A component can contain both a purely static cycle and another loop with a lazy edge.
  const fixed = new Set(cycleGroups(edges.filter(edge => !edge.dynamic && !edge.typeOnly)).flat());
  return cycles.map((members, index) => ({
    members, containsStaticCycle: members.some(file => fixed.has(file)),
    dynamicImports: dynamic[index] ?? [], typeImports: types[index] ?? [],
  }));
}

function render(edges: readonly DependencyEdge[], integrations: readonly Integration[], cycles: readonly string[][]): Diagrams {
  const nodes = new Map<string, string>();
  const definitions = ['flowchart LR'];
  const links = new Set<string>();
  function node(label: string, kind: DependencyEdge['kind'] = 'local'): string {
    const key = kind + ':' + label;
    const existing = nodes.get(key);
    if (existing) return existing;
    const id = 'n' + nodes.size;
    nodes.set(key, id);
    const safe = label.replace(/[^a-zA-Z0-9._ @/:-]/gu, '_').slice(0, 100);
    definitions.push('  ' + id + '["' + safe + '"]');
    return id;
  }
  // Give cycle paths and application imports priority in the limited Mermaid preview.
  const cyclic = new Set(cycles.flat());
  function priority(edge: DependencyEdge): number {
    if (!productionFile(edge.from)) return 3;
    if (edge.kind !== 'local') return 2;
    return cyclic.has(graphSource(edge)) && cyclic.has(edge.to) ? 0 : 1;
  }
  const ordered = edges.map(edge => ({ edge, order: priority(edge) })).sort((a, b) => a.order - b.order);
  for (const { edge } of ordered) {
    if (links.size >= 80) break;
    const arrow = edge.kind === 'local' ? ' -->' : ' -.->';
    const label = edge.targetOnly ? '|' + edge.targetOnly + '| ' : edge.dynamic ? '|dynamic| ' : edge.typeOnly ? '|type only| ' : ' ';
    links.add('  ' + node(graphSource(edge)) + arrow + label + node(edge.to, edge.kind));
  }
  if (!links.size) node('No import edges detected');
  const context = ['flowchart LR', '  app["Application"]'];
  for (const [index, item] of integrations.entries()) {
    context.push('  app -.-> s' + index + '["' + item.name + '"]');
  }
  return { dependencies: [...definitions, ...links].join('\n'), context: context.join('\n') };
}

export function analyze(root: string, options: ScanOptions = {}): Analysis {
  const snapshot = inventory(root, options);
  const reviewed = options.reviewedSources?.length
    ? { reviewedSources: snapshot.sources.filter(source => source.reviewed).map(source => source.path).sort() } : {};
  const paths = new Set(snapshot.sources.map(source => source.path));
  const packages = new GoPackages(snapshot.sources);
  const warnings = new Set(snapshot.warnings);
  const swift = new SwiftPackages(snapshot, warnings);
  if (!snapshot.sources.some(source => source.path !== source.swiftManifest)) {
    warnings.add('No supported source files were analyzed beyond package metadata');
  }
  let declarations: Declarations | null = null;
  try { declarations = parseDeclarations(snapshot.capabilitiesText); }
  catch { warnings.add('Invalid capabilities.json. Unable to inspect contract declarations'); }
  const sites = new ContractEvidence(declarations);
  const processCalls: Evidence[] = [];
  const unresolved = { excluded: 0, unsupported: 0, missing: 0 };
  const targetOnly = { asset: 0, protected: 0 };
  const languages = new Set<string>();
  const frameworks = new Set<string>();
  const files: SourceFile[] = [];
  const edges: DependencyEdge[] = [];
  const evidence: Evidence[] = [];
  const signals = new Map<string, Signal>();
  for (const source of snapshot.sources) {
    const isSwift = source.language === 'Swift';
    const lines = source.text.split(isSwift ? /\r\n?|\n/u : /\r?\n/u);
    languages.add(source.language);
    files.push({ ...swift.info(source), path: source.path, language: source.language, lines: lines.length - (lines.at(-1) === '' ? 1 : 0) });
    const observe = (line: string, number: number): void => sites.observe(source.path, line, number);
    const refs = isSwift ? swift.references(source) : references(source, lines, warnings, observe);
    for (const ref of refs) {
      if (evidence.length >= 10_000) { warnings.add('Reference limit reached'); break; }
      const location: Evidence = { file: source.path, line: ref.line, symbol: ref.specifier };
      evidence.push(location);
      if (!ref.call) {
        const edge = ref.resolved ?? dependency(source, ref, paths, packages, snapshot.targets);
        if (edge.targetOnly) targetOnly[edge.targetOnly]++;
        if (edge.targetOnly === 'protected') warnings.add('Protected targets matched by path only. Their outgoing imports were not scanned');
        if (edge.kind === 'unresolved') {
          const reason = edge.resolutionReason ?? 'missing';
          unresolved[reason]++;
          if (reason === 'excluded') warnings.add('Excluded paths limit import coverage');
          if (reason === 'missing') warnings.add('Some imports have no matching target in the source inventory');
          if (reason === 'unsupported' && edge.specifier) warnings.add(isSwift
            ? 'Unsupported SwiftPM dependency limits module resolution' : 'Unsupported package exports limit import coverage');
        }
        edges.push(edge);
        const detected = isSwift ? undefined : framework(ref.specifier);
        if (detected) frameworks.add(detected);
      }
      if (isSwift) continue;
      const match = integration(ref);
      if (!match) continue;
      if (match.kind === 'process' && ref.call) processCalls.push(location);
      const signal = signals.get(match.kind) ?? { ...match, evidence: [] };
      signal.evidence.push(location);
      signals.set(match.kind, signal);
    }
  }
  // Test imports remain visible to inspection and governance, outside the production package graph.
  const graph = edges.filter(edge => !edge.targetOnly && (!edge.from.endsWith('.go') || goPackagePath(edge.from) !== undefined));
  const cycles = cycleGroups(graph);
  const cycleReviews = reviewCycles(graph, cycles);
  const contractSites = sites.list();
  const integrations = [...signals.values()];
  return {
    ...reviewed,
    languages: [...languages].sort(), frameworks: [...frameworks].sort(), files, edges, cycles, integrations,
    declarations, contractSites, cycleReviews, processCalls, unresolved, targetOnly,
    recommendations: rank({ declarations, integrations, edges: graph, cycleReviews }),
    diagrams: render(edges, integrations, cycles),
    evidence, warnings: [...warnings], truncated: warnings.size > 0,
  };
}

function matchesTarget(edge: DependencyEdge, pattern: string): boolean {
  if (pathMatches(edge.to, pattern) || (edge.swiftPackage && pathMatches(edge.swiftPackage, pattern))) return true;
  if (!edge.specifier) return false;
  // A directory glob such as pkg/** includes the package itself as well as its descendants.
  return pathMatches(edge.specifier, pattern) || (pattern.endsWith('/**') &&
    (pathMatches(edge.to + '/', pattern) || pathMatches(edge.specifier + '/', pattern)));
}

/** Check direct imports. An incomplete scan can never produce a passing gate. */
export function checkGovernance(analysis: Analysis, rules: readonly DependencyRule[]): GovernanceReport {
  if (!Array.isArray(rules) || rules.length > 128) throw new Error('Expected up to 128 dependency rules');
  const violations: DependencyViolation[] = [];
  const swiftNames = new Map<string, string>();
  for (const { swiftTarget } of analysis.files) if (swiftTarget) swiftNames.set(swiftTarget.path, swiftTarget.name);
  const incomplete = analysis.truncated && (!analysis.files.length || analysis.languages.includes('Swift')
    || analysis.warnings.some(message => message.includes('Swift')));
  const review = {
    ...(analysis.reviewedSources ? { reviewedSources: analysis.reviewedSources } : {}),
    ...(analysis.reviewedSources || incomplete ? { warnings: analysis.warnings } : {}),
  };
  for (const rule of rules) {
    if (!rule || typeof rule.from !== 'string' || typeof rule.to !== 'string'
      || !validGlob(rule.from) || (rule.to !== '.' && !validGlob(rule.to))
      || (rule.reason !== undefined && typeof rule.reason !== 'string')) throw new Error('Invalid dependency rule');
    for (const edge of analysis.edges) {
      const owner = edge.swiftTarget;
      const from = pathMatches(edge.from, rule.from) || (owner && (pathMatches(owner.name, rule.from)
        || pathMatches(owner.path, rule.from) || (rule.from.endsWith('/**') && pathMatches(owner.path + '/', rule.from))));
      const target = edge.kind === 'local' && /\.swift$/iu.test(edge.from) && swiftNames.get(edge.to);
      if (!from || !(matchesTarget(edge, rule.to) || (target && pathMatches(target, rule.to)))) continue;
      if (violations.length >= 1_000) return { ...review, ok: false, violations, truncated: true };
      violations.push({ ...edge, reason: rule.reason ?? 'Forbidden direct dependency' });
    }
  }
  return { ...review, ok: !analysis.truncated && !violations.length, violations, truncated: analysis.truncated };
}
