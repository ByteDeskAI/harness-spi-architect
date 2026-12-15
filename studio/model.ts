import { goPackagePath } from '../lib/analysis-go.mts';
import type { ContractSite } from '../lib/contract-evidence.mts';
import type { CycleReview } from '../lib/analysis.mts';

// Validate the projection consumed by the view at both JSON and MCP boundaries.
export interface FileInfo { path: string; language: string; lines: number }
export interface Edge {
  from: string; to: string; line: number; kind: 'local' | 'external' | 'unresolved'; specifier?: string;
  resolutionReason?: 'excluded' | 'unsupported' | 'missing';
  targetOnly?: 'asset' | 'protected';
  dynamic?: boolean;
  typeOnly?: boolean;
}
export interface Evidence { file: string; line: number; symbol: string }
interface Integration { name: string; kind: string; evidence: Evidence[] }
interface Candidate {
  id: string; title: string; rationale: string; score: number; evidence: Evidence[];
  action?: 'reuse' | 'review' | 'propose';
}
export interface Snapshot {
  reviewedSources?: readonly string[];
  contractSites?: readonly ContractSite[];
  processCalls?: readonly Evidence[];
  cycleReviews?: readonly CycleReview[];
  files: FileInfo[]; edges: Edge[]; cycles: string[][]; recommendations: Candidate[];
  integrations: Integration[]; languages: string[]; frameworks: string[]; warnings: string[]; truncated: boolean;
  diagrams: { dependencies: string; context: string };
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string');
const fields = (value: unknown): value is { [key: string]: unknown } =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const entries = (value: unknown, check: (item: { [key: string]: unknown }) => boolean): boolean =>
  Array.isArray(value) && value.every(item => fields(item) && check(item));
const location = (e: { [key: string]: unknown }): boolean =>
  typeof e.file === 'string' && Number.isSafeInteger(e.line) && typeof e.symbol === 'string';
const evidence = (value: unknown): boolean => entries(value, location);

export function isSnapshot(data: unknown): data is Snapshot {
  return fields(data) && strings(data.languages) && strings(data.frameworks) && strings(data.warnings)
    && (data.reviewedSources === undefined || (strings(data.reviewedSources) && data.reviewedSources.length <= 64))
    && typeof data.truncated === 'boolean' && Array.isArray(data.cycles) && data.cycles.every(strings)
    && (data.contractSites === undefined || entries(data.contractSites, s => location(s)
      && typeof s.contract === 'string' && (s.kind === 'identifier' || s.kind === 'registration' || s.kind === 'provider'
        || s.kind === 'test' || s.kind === 'consumer' || s.kind === 'event')))
    && (data.processCalls === undefined || evidence(data.processCalls))
    && (data.cycleReviews === undefined || entries(data.cycleReviews, r => strings(r.members)
      && typeof r.containsStaticCycle === 'boolean' && evidence(r.dynamicImports) && evidence(r.typeImports)))
    && fields(data.diagrams) && typeof data.diagrams.dependencies === 'string' && typeof data.diagrams.context === 'string'
    && entries(data.files, f => typeof f.path === 'string' && typeof f.language === 'string' && Number.isSafeInteger(f.lines))
    && entries(data.edges, e => typeof e.from === 'string' && typeof e.to === 'string' && Number.isSafeInteger(e.line)
      && (e.specifier === undefined || typeof e.specifier === 'string')
      && (e.dynamic === undefined || typeof e.dynamic === 'boolean')
      && (e.typeOnly === undefined || typeof e.typeOnly === 'boolean')
      && (e.targetOnly === undefined || (e.kind === 'local' && (e.targetOnly === 'asset' || e.targetOnly === 'protected')))
      && (e.resolutionReason === undefined || e.resolutionReason === 'excluded'
        || e.resolutionReason === 'unsupported' || e.resolutionReason === 'missing')
      && (e.kind === 'local' || e.kind === 'external' || e.kind === 'unresolved'))
    && entries(data.recommendations, c => typeof c.id === 'string' && typeof c.title === 'string'
      && (c.action === undefined || c.action === 'reuse' || c.action === 'review' || c.action === 'propose')
      && typeof c.rationale === 'string' && Number.isFinite(c.score) && evidence(c.evidence))
    && entries(data.integrations, i => typeof i.name === 'string' && typeof i.kind === 'string' && evidence(i.evidence));
}

export type Neighbourhood = { incoming: Edge[]; outgoing: Edge[] } & (
  | { kind: 'file'; file: FileInfo; packagePath: string | undefined }
  | { kind: 'package'; members: FileInfo[] }
);

// Imports target Go packages. Preserve each importing file and line in both views.
export function dependencyGraph(report: Pick<Snapshot, 'files' | 'edges'>): ReadonlyMap<string, Neighbourhood> {
  const graph = new Map<string, Neighbourhood>();
  for (const file of report.files) {
    const packagePath = file.language === 'Go' ? goPackagePath(file.path) : undefined;
    graph.set(file.path, { kind: 'file', file, packagePath, incoming: [], outgoing: [] });
    if (!packagePath) continue;
    const owner = graph.get(packagePath);
    if (owner?.kind === 'package') owner.members.push(file);
    else graph.set(packagePath, { kind: 'package', members: [file], incoming: [], outgoing: [] });
  }
  for (const edge of report.edges) {
    const source = graph.get(edge.from);
    source?.outgoing.push(edge);
    if (source?.kind === 'file' && source.packagePath) graph.get(source.packagePath)?.outgoing.push(edge);
    if (edge.kind === 'local') graph.get(edge.to)?.incoming.push(edge);
  }
  return graph;
}
