import { posix } from 'node:path';
import { inventory, pathMatches, validGlob, type ScanOptions } from './analysis-scan.mts';
import { GoPackages, goPackagePath } from './analysis-go.mts';
import { dependency, framework, integration, references, type DependencyEdge, type IntegrationType } from './analysis-languages.mts';
export type { DependencyEdge } from './analysis-languages.mts';

export interface SourceFile { readonly path: string; readonly language: string; readonly lines: number }
export interface Evidence { readonly file: string; readonly line: number; readonly symbol: string }
export interface Integration extends IntegrationType { readonly evidence: readonly Evidence[] }
export interface ContractCandidate {
  readonly id: string;
  readonly title: string;
  readonly score: number;
  readonly rationale: string;
  readonly evidence: readonly Evidence[];
}
export interface Diagrams { readonly dependencies: string; readonly context: string }
export interface Analysis {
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
  readonly ok: boolean;
  readonly violations: readonly DependencyViolation[];
  readonly truncated: boolean;
}
interface Signal extends IntegrationType { readonly evidence: Evidence[] }

// Go files contribute imports to a package. Retain the original file and line on every public edge.
function graphSource(file: string): string {
  return goPackagePath(file) ?? file;
}

// Strongly connected components give one actionable group per dependency cycle cluster.
function cycleGroups(edges: readonly DependencyEdge[]): string[][] {
  const outgoing = new Map<string, Set<string>>();
  const incoming = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.kind !== 'local') continue;
    const from = graphSource(edge.from);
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

function rank(integrations: readonly Integration[], edges: readonly DependencyEdge[], cycles: readonly string[][]): ContractCandidate[] {
  const results: ContractCandidate[] = [];
  const guarded: Evidence[] = [];
  for (const { kind, name, evidence } of integrations) {
    const consumers = new Set(evidence.map(item => item.file)).size;
    if (['http', 'network', 'process', 'filesystem'].includes(kind)) guarded.push(...evidence.slice(0, 4));
    results.push({
      id: 'local/' + kind + '-port@1', title: name, score: Math.min(95, 55 + consumers * 8 + evidence.length),
      rationale: 'Isolate ' + name.toLowerCase() + ' behind a typed port. Observed in ' + consumers + ' file(s).',
      evidence: evidence.slice(0, 8),
    });
  }
  if (guarded.length) results.push({
    id: 'policy-guard@1', title: 'File write, command and network policy', score: 90,
    rationale: 'Check which operations need fail-closed policy decisions before dispatch. Imports alone do not prove execution.',
    evidence: guarded.slice(0, 8),
  });
  const inbound = new Map<string, Map<string, Evidence>>();
  const cyclic = new Set(cycles.flat());
  const packages = new Set<string>();
  for (const edge of edges) {
    if (edge.kind !== 'local') continue;
    if (edge.specifier) packages.add(edge.to);
    if (!inbound.has(edge.to)) inbound.set(edge.to, new Map());
    inbound.get(edge.to)?.set(graphSource(edge.from), {
      file: edge.from, line: edge.line, symbol: edge.specifier ?? edge.to,
    });
  }
  const ids = new Set(results.map(item => item.id));
  for (const [file, callers] of inbound) {
    const name = packages.has(file) ? (file === '.' ? 'root' : file) : file.slice(0, -posix.extname(file).length);
    const stem = name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').slice(-44).replace(/^-|-$/gu, '');
    const base = 'local/module-' + (stem || 'service');
    let id = base + '@1';
    for (let i = 2; ids.has(id); i++) id = base + '-' + i + '@1';
    ids.add(id);
    results.push({
      id, title: file, score: Math.min(99, 45 + callers.size * 5 + (cyclic.has(file) ? 30 : 0)),
      rationale: cyclic.has(file) ? 'Invert this dependency to break a cycle.'
        : callers.size === 1 ? 'Review the direct import before replacing this implementation.'
        : packages.has(file) ? 'Review this Go package imported by ' + callers.size + ' packages.'
        : 'Encapsulate a module shared by ' + callers.size + ' callers.',
      evidence: [...callers.values()].slice(0, 8),
    });
  }
  return results.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1)).slice(0, 50);
}

function render(edges: readonly DependencyEdge[], integrations: readonly Integration[]): Diagrams {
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
  for (const edge of edges) {
    if (links.size >= 80) break;
    links.add('  ' + node(graphSource(edge.from)) + (edge.kind === 'local' ? ' --> ' : ' -.-> ') + node(edge.to, edge.kind));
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
  const paths = new Set(snapshot.sources.map(source => source.path));
  const packages = new GoPackages(snapshot.sources);
  const warnings = new Set(snapshot.warnings);
  const languages = new Set<string>();
  const frameworks = new Set<string>();
  const files: SourceFile[] = [];
  const edges: DependencyEdge[] = [];
  const evidence: Evidence[] = [];
  const signals = new Map<string, Signal>();
  for (const source of snapshot.sources) {
    const lines = source.text.split(/\r?\n/u);
    languages.add(source.language);
    files.push({ path: source.path, language: source.language, lines: lines.length - (lines.at(-1) === '' ? 1 : 0) });
    for (const ref of references(source, lines, warnings)) {
      if (evidence.length >= 10_000) { warnings.add('Reference limit reached'); break; }
      const location: Evidence = { file: source.path, line: ref.line, symbol: ref.specifier };
      evidence.push(location);
      if (!ref.call) {
        const edge = dependency(source, ref, paths, packages);
        if (source.language === 'Go' && edge.kind === 'unresolved') {
          warnings.add('Some Go imports have no matching package in the scanned module');
        }
        edges.push(edge);
        const detected = framework(ref.specifier);
        if (detected) frameworks.add(detected);
      }
      const match = integration(ref);
      if (!match) continue;
      const signal = signals.get(match.kind) ?? { ...match, evidence: [] };
      signal.evidence.push(location);
      signals.set(match.kind, signal);
    }
  }
  // Test imports remain visible to inspection and governance, outside the production package graph.
  const graph = edges.filter(edge => !edge.from.endsWith('.go') || goPackagePath(edge.from) !== undefined);
  const cycles = cycleGroups(graph);
  const integrations = [...signals.values()];
  return {
    languages: [...languages].sort(), frameworks: [...frameworks].sort(), files, edges, cycles, integrations,
    recommendations: rank(integrations, graph, cycles), diagrams: render(edges, integrations),
    evidence, warnings: [...warnings], truncated: warnings.size > 0,
  };
}

function matchesTarget(edge: DependencyEdge, pattern: string): boolean {
  if (pathMatches(edge.to, pattern)) return true;
  if (!edge.specifier) return false;
  // A directory glob such as pkg/** includes the package itself as well as its descendants.
  return pathMatches(edge.specifier, pattern) || (pattern.endsWith('/**') &&
    (pathMatches(edge.to + '/', pattern) || pathMatches(edge.specifier + '/', pattern)));
}

/** Check direct imports. An incomplete scan can never produce a passing gate. */
export function checkGovernance(analysis: Analysis, rules: readonly DependencyRule[]): GovernanceReport {
  if (!Array.isArray(rules) || rules.length > 128) throw new Error('Expected up to 128 dependency rules');
  const violations: DependencyViolation[] = [];
  for (const rule of rules) {
    if (!rule || typeof rule.from !== 'string' || typeof rule.to !== 'string'
      || !validGlob(rule.from) || (rule.to !== '.' && !validGlob(rule.to))
      || (rule.reason !== undefined && typeof rule.reason !== 'string')) throw new Error('Invalid dependency rule');
    for (const edge of analysis.edges) {
      if (!pathMatches(edge.from, rule.from) || !matchesTarget(edge, rule.to)) continue;
      if (violations.length >= 1_000) return { ok: false, violations, truncated: true };
      violations.push({ ...edge, reason: rule.reason ?? 'Forbidden direct dependency' });
    }
  }
  return { ok: !analysis.truncated && !violations.length, violations, truncated: analysis.truncated };
}
