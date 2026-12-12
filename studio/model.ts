// Validate the projection consumed by the view at both JSON and MCP boundaries.
export interface FileInfo { path: string; language: string; lines: number }
export interface Edge { from: string; to: string; line: number; kind: 'local' | 'external' | 'unresolved' }
export interface Evidence { file: string; line: number; symbol: string }
interface Integration { name: string; kind: string; evidence: Evidence[] }
interface Candidate { id: string; title: string; rationale: string; score: number; evidence: Evidence[] }
export interface Snapshot {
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
const evidence = (value: unknown): boolean => entries(value, e =>
  typeof e.file === 'string' && Number.isSafeInteger(e.line) && typeof e.symbol === 'string');

export function isSnapshot(data: unknown): data is Snapshot {
  return fields(data) && strings(data.languages) && strings(data.frameworks) && strings(data.warnings)
    && typeof data.truncated === 'boolean' && Array.isArray(data.cycles) && data.cycles.every(strings)
    && fields(data.diagrams) && typeof data.diagrams.dependencies === 'string' && typeof data.diagrams.context === 'string'
    && entries(data.files, f => typeof f.path === 'string' && typeof f.language === 'string' && Number.isSafeInteger(f.lines))
    && entries(data.edges, e => typeof e.from === 'string' && typeof e.to === 'string' && Number.isSafeInteger(e.line)
      && (e.kind === 'local' || e.kind === 'external' || e.kind === 'unresolved'))
    && entries(data.recommendations, c => typeof c.id === 'string' && typeof c.title === 'string'
      && typeof c.rationale === 'string' && Number.isFinite(c.score) && evidence(c.evidence))
    && entries(data.integrations, i => typeof i.name === 'string' && typeof i.kind === 'string' && evidence(i.evidence));
}
