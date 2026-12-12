// Read only the requested sibling checkouts. Claims describe declared contracts,
// never runtime reachability, registration, feature coverage or trust.
import { lstatSync } from 'node:fs';
import { isValidContractId, isValidProviderId } from '../runtime/lib/paths.mts';
import { contractVersionMatchesChannel, isValidSemver, isValidSemverRange, satisfiesSemver } from '../runtime/lib/semver.mts';
import { analyze, type Evidence } from './analysis.mts';
import { fields, parse, word, type Fields, type Workspace } from './workspace.mts';

interface Offer {
  readonly id: string | null;
  readonly contract: string;
  readonly contractVersion: string | null;
  readonly enabled: boolean;
}
interface Demand {
  readonly contract: string;
  readonly contractRange: string | null;
  readonly required: boolean | null;
}
interface Declarations {
  readonly manifest: 'present' | 'absent';
  readonly provides: readonly Offer[];
  readonly consumes: readonly Demand[];
}
export interface ProjectSummary extends Declarations {
  readonly name: string;
  readonly files: number;
  readonly edges: number;
  readonly cycles: number;
  readonly languages: readonly string[];
  readonly frameworks: readonly string[];
  readonly integrations: readonly string[];
  readonly warnings: readonly string[];
  readonly truncated: boolean;
}
interface Origin extends Evidence { readonly project: string }
export interface Opportunity {
  readonly id: string;
  readonly projects: readonly string[];
  readonly evidence: readonly Origin[];
}
export interface Relationship {
  readonly consumer: string;
  readonly provider: string;
  readonly providerId: string | null;
  readonly contract: string;
  readonly offered: string;
  readonly contractRange: string | null;
  readonly contractVersion: string | null;
  readonly status: 'compatible' | 'unverified' | 'epoch-mismatch' | 'range-mismatch' | 'invalid-channel';
}
export interface Gap extends Demand {
  readonly consumer: string;
  readonly reason: 'missing-provider' | 'incompatible' | 'unverified';
}
export interface Portfolio {
  readonly projects: readonly ProjectSummary[];
  readonly opportunities: readonly Opportunity[];
  readonly dependencies: readonly Relationship[];
  readonly mismatches: readonly Relationship[];
  readonly gaps: readonly Gap[];
  readonly diagram: string;
  readonly truncated: boolean;
}

function contract(id: unknown): string {
  const ref = word(id, /^\S{1,200}$/u, 'contract');
  if (!isValidContractId(ref)) throw new Error('Expected a contract channel');
  return ref;
}
function entries(value: unknown): Fields[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64) throw new Error('Expected up to 64 declarations');
  return value.map((item: unknown) => fields(item));
}
function declarations(ws: Workspace, name: string): Declarations {
  const text = ws.current(name + '/capabilities.json');
  if (text === null) return { manifest: 'absent', provides: [], consumes: [] };
  try {
    const raw = parse(text);
    const provides = entries(raw.provides).map((item): Offer => {
      if (item.id !== undefined && !isValidProviderId(item.id)) throw new Error();
      const version = item.contractVersion;
      if (version !== undefined && (typeof version !== 'string' || version.length > 100 || !isValidSemver(version))) throw new Error();
      if (item.enabled !== undefined && typeof item.enabled !== 'boolean') throw new Error();
      return { id: item.id ?? null, contract: contract(item.contract), contractVersion: version ?? null, enabled: item.enabled !== false };
    });
    const consumes = entries(raw.consumes).map((item): Demand => {
      const range = item.contractRange;
      if (range !== undefined && (typeof range !== 'string' || !range.trim() || range.length > 160 || !isValidSemverRange(range))) throw new Error();
      if (item.required !== undefined && typeof item.required !== 'boolean') throw new Error();
      return { contract: contract(item.contract), contractRange: range ?? null, required: item.required ?? null };
    });
    return { manifest: 'present', provides, consumes };
  } catch {
    throw new Error('Invalid or oversized contract declarations in ' + name + '/capabilities.json');
  }
}
function stem(id: string): string { return id.slice(0, id.lastIndexOf('@')); }
function compare(demand: Demand, offer: Offer): Relationship['status'] {
  if (demand.contract !== offer.contract) return 'epoch-mismatch';
  if (!offer.contractVersion) return 'unverified';
  if (!contractVersionMatchesChannel(offer.contract, offer.contractVersion)) return 'invalid-channel';
  if (demand.contractRange && !satisfiesSemver(offer.contractVersion, demand.contractRange)) return 'range-mismatch';
  return 'compatible';
}
function diagram(projects: readonly ProjectSummary[], dependencies: readonly Relationship[]): string {
  const ids = new Map<string, string>();
  const graph = ['flowchart LR'];
  for (const [index, project] of projects.entries()) {
    ids.set(project.name, 'p' + index);
    graph.push('  p' + index + '["' + project.name + '"]');
  }
  const routes = new Map<string, Set<string>>();
  for (const link of dependencies) {
    if (link.consumer === link.provider) continue;
    const key = ids.get(link.consumer) + (link.status === 'compatible' ? ' -->' : ' -.->') + '|' + ids.get(link.provider);
    if (!routes.has(key)) routes.set(key, new Set());
    routes.get(key)?.add(link.contract);
  }
  for (const [key, contracts] of routes) {
    const [arrow, target] = key.split('|');
    const names = [...contracts].sort().slice(0, 3).join(', ') + (contracts.size > 3 ? ' +' + (contracts.size - 3) : '');
    graph.push('  ' + arrow + '|"' + names + '"| ' + target);
  }
  return graph.join('\n');
}
export function portfolio(ws: Workspace, args: Fields): Portfolio {
  const { projects: selection } = fields(args, ['projects']);
  if (!Array.isArray(selection) || !selection.length || selection.length > 16) throw new Error('Select 1 to 16 projects');
  const seen = new Set<string>();
  const names = selection.map((value: unknown): string => {
    const name = word(value, /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,149}$/u, 'direct project name');
    const stat = lstatSync(ws.path(name), { throwIfNoEntry: false });
    if (!stat?.isDirectory()) throw new Error('Expected a direct project directory');
    const key = stat.dev + '/' + stat.ino;
    if (seen.has(key)) throw new Error('Duplicate project');
    seen.add(key);
    return name;
  }).sort();

  const shared = new Map<string, Origin[]>();
  const projects = names.map((name): ProjectSummary => {
    const manifest = declarations(ws, name);
    const scan = analyze(ws.path(name), { skipHidden: true });
    for (const item of scan.recommendations) {
      const sample = item.evidence[0];
      // Matching filenames alone do not imply a shared capability.
      if (!sample || item.id.startsWith('local/module-')) continue;
      if (!shared.has(item.id)) shared.set(item.id, []);
      shared.get(item.id)?.push({ project: name, ...sample });
    }
    return {
      name, ...manifest, files: scan.files.length, edges: scan.edges.length, cycles: scan.cycles.length,
      languages: scan.languages, frameworks: scan.frameworks, integrations: scan.integrations.map(i => i.kind),
      warnings: scan.warnings, truncated: scan.truncated,
    };
  });
  const opportunities = [...shared].filter(([, items]) => items.length > 1)
    .map(([id, evidence]): Opportunity => ({ id, projects: evidence.map(item => item.project), evidence }))
    .sort((a, b) => b.projects.length - a.projects.length || a.id.localeCompare(b.id));
  const dependencies: Relationship[] = [];
  const mismatches: Relationship[] = [];
  const gaps: Gap[] = [];
  for (const consumer of projects) {
    for (const demand of consumer.consumes) {
      const local = demand.contract.startsWith('local/');
      let compatible = false;
      let unknown = false;
      let found = false;
      for (const provider of projects) {
        if (local && provider !== consumer) continue;
        for (const offer of provider.provides) {
          if (!offer.enabled || stem(offer.contract) !== stem(demand.contract)) continue;
          if (dependencies.length + mismatches.length >= 2048) throw new Error('Too many matching declarations. Select fewer projects.');
          found = true;
          const status = compare(demand, offer);
          const link: Relationship = {
            consumer: consumer.name, provider: provider.name, providerId: offer.id, contract: demand.contract, offered: offer.contract,
            contractRange: demand.contractRange, contractVersion: offer.contractVersion, status,
          };
          if (status === 'compatible' || status === 'unverified') dependencies.push(link);
          else mismatches.push(link);
          if (status === 'compatible') compatible = true;
          if (status === 'unverified') unknown = true;
        }
      }
      if (!compatible) gaps.push({ consumer: consumer.name, ...demand, reason: !found ? 'missing-provider' : unknown ? 'unverified' : 'incompatible' });
    }
  }
  return { projects, opportunities, dependencies, mismatches, gaps, diagram: diagram(projects, dependencies), truncated: projects.some(p => p.truncated) };
}
