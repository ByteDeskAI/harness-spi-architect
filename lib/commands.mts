import { portfolio, type Portfolio } from './portfolio.mts';
import { extract, type Extraction } from './extract.mts';
import { SpiCodegenProfile } from '../runtime/lib/spi-codegen/profile.mts';
import type { GeneratedArtifactBundle } from '../runtime/lib/codegen-core/target.mts';
import fs from 'node:fs';
import { CONTRACTS } from '../runtime/catalog/src/contracts.mts';
import {
  analyze,
  checkGovernance,
  type DependencyRule,
  type Analysis,
  type Diagrams,
  type GovernanceReport,
  type ContractCandidate,
} from './analysis.mts';
import {
  plan,
  apply,
  check,
  rollback,
  status,
  switchProvider,
  type Outcome,
  type Preview,
  type Status,
} from './migration.mts';
import { definitions, slug, validateSpec, type Definitions } from './blueprint.mts';
import { Workspace, fields, word, type Fields } from './workspace.mts';
import { supportsReviewedSources, type ReviewedSource } from './reviewed-source.mts';
import { embedAnalysis } from '../studio/embed.mts';
import type { VerificationReport } from './verify.mts';

interface Design {
  readonly boundary: 'internal' | 'external';
  readonly pattern: string;
  readonly controls: readonly string[];
  readonly dependencies: readonly string[];
  readonly requiresHost: boolean;
  readonly guidance: string;
}
interface Assessment {
  readonly targetOnly: Analysis['targetOnly'];
  readonly reviewedSources?: readonly string[];
  readonly declarations: Analysis['declarations'];
  readonly contractSites: Analysis['contractSites'];
  readonly cycleReviews: Analysis['cycleReviews'];
  readonly processCalls: Analysis['processCalls'];
  readonly unresolved: Analysis['unresolved'];
  readonly fileCount: number;
  readonly dependencyCount: number;
  readonly cycles: Analysis['cycles'];
  readonly languages: readonly string[];
  readonly frameworks: readonly string[];
  readonly warnings: readonly string[];
  readonly truncated: boolean;
  readonly recommendations: readonly ContractCandidate[];
}
interface CatalogEntry {
  readonly id: string;
  readonly version: string;
  readonly operations: readonly string[];
  readonly summary: string;
}
interface Catalog {
  readonly contracts: readonly CatalogEntry[];
}
interface MapReport extends Diagrams {
  readonly targetOnly: Analysis['targetOnly'];
  readonly reviewedSources?: readonly string[];
  readonly unresolved: Analysis['unresolved'];
  readonly warnings: readonly string[];
  readonly truncated: boolean;
}
interface DesignReport {
  readonly options: readonly Design[];
  readonly assessment: Assessment;
}
interface DocumentReport {
  readonly ok: true;
  readonly file: string;
  readonly files: number;
}
export type Report =
  | Portfolio
  | Extraction
  | GeneratedArtifactBundle
  | Analysis
  | Assessment
  | MapReport
  | DesignReport
  | DocumentReport
  | GovernanceReport
  | Catalog
  | Definitions
  | Preview
  | Outcome
  | Status
  | VerificationReport;
function rule(value: unknown): DependencyRule {
  const raw = fields(value, ['from', 'to', 'reason']);
  return {
    from: word(raw.from, /^.{1,240}$/, 'from'),
    to: word(raw.to, /^.{1,240}$/, 'to'),
    ...(raw.reason !== undefined ? { reason: word(raw.reason, /^.{1,250}$/, 'reason') } : {}),
  };
}
function assess(scan: Analysis): Assessment {
  return {
    declarations: scan.declarations,
    contractSites: scan.contractSites,
    cycleReviews: scan.cycleReviews,
    processCalls: scan.processCalls,
    unresolved: scan.unresolved,
    targetOnly: scan.targetOnly,
    ...(scan.reviewedSources ? { reviewedSources: scan.reviewedSources } : {}),
    fileCount: scan.files.length,
    dependencyCount: scan.edges.length,
    cycles: scan.cycles,
    languages: scan.languages,
    frameworks: scan.frameworks,
    warnings: scan.warnings,
    truncated: scan.truncated,
    recommendations: scan.recommendations,
  };
}
function design(scan: Analysis): DesignReport {
  const options: Design[] = (['internal', 'external'] as const).map((boundary) => {
    const external = boundary === 'external';
    const selected = scan.edges.filter((e) => !e.targetOnly && e.kind === (external ? 'external' : 'local'));
    return {
      boundary,
      pattern: external ? 'Isolated provider via host transport' : 'Trusted injected provider',
      requiresHost: external,
      guidance: external
        ? 'External imports include standard libraries. Apply host isolation to separately operated or untrusted providers.'
        : 'Check ownership and privileges before injecting a local implementation. Keep private helpers direct.',
      dependencies: [...new Set(selected.map((e) => e.to))].sort(),
      controls: [
        'Authenticated caller',
        'Contract, operation and provider allowlist',
        'Exact request and response shapes',
        'Guards and field projection in both directions',
        'Deadline and redacted trace',
        ...(external
          ? ['Host isolation', 'Explicit filesystem and network policy', 'No local fallback']
          : []),
      ],
    };
  });
  return { options, assessment: assess(scan) };
}
export function execute(command: string, args: Fields, ws: Workspace, reviewedSources: readonly ReviewedSource[] = []): Report {
  if (reviewedSources.length && !supportsReviewedSources(command))
    throw new Error('--reviewed-source is only for dependency scans and MCP startup');
  switch (command) {
    case 'portfolio':
      return portfolio(ws, args);
    case 'extract':
      return extract(ws, args);
    case 'generate': {
      fields(args, ['language', 'spec']);
      const language = word(args.language, /^(ts|py|go|bridge)$/, 'language');
      const { contract, tck } = definitions(validateSpec(args.spec));
      const { coreBundle, spiFiles } = new SpiCodegenProfile().generateForTarget(contract, tck, language, {
        emitDescriptor: false,
      });
      return { ...coreBundle, files: [...coreBundle.files, ...spiFiles] };
    }
    case 'contract':
      return definitions(validateSpec(args));
    case 'plan':
      return plan(ws, args);
    case 'apply':
      return apply(ws, args);
    case 'switch':
      fields(args, ['name', 'target']);
      return switchProvider(ws, slug(args.name), args.target);
    case 'status':
      fields(args, ['name']);
      return status(ws, slug(args.name));
    case 'rollback':
      fields(args, ['name']);
      return rollback(ws, slug(args.name));
    case 'verify':
    case 'compare':
    case 'benchmark':
      fields(args, ['name']);
      return check(ws, slug(args.name), command);
    case 'govern': {
      fields(args, ['rules']);
      if (!Array.isArray(args.rules) || args.rules.length === 0)
        throw new Error('Provide at least one forbidden dependency rule');
      return checkGovernance(analyze(ws.root, { reviewedSources }), args.rules.map(rule));
    }
  }
  fields(args, []);
  if (command === 'catalog')
    return {
      contracts: CONTRACTS.map((c) => ({
        id: c.id,
        version: c.version,
        summary: c.summary,
        operations: Object.keys(c.operations),
      })),
    };
  const scan = analyze(ws.root, { reviewedSources });
  switch (command) {
    case 'analyze':
    case 'studio':
      return scan;
    case 'map':
      return {
        ...scan.diagrams,
        unresolved: scan.unresolved,
        targetOnly: scan.targetOnly,
        ...(scan.reviewedSources ? { reviewedSources: scan.reviewedSources } : {}),
        truncated: scan.truncated,
        warnings: scan.warnings,
      };
    case 'assess':
      return assess(scan);
    case 'design':
      return design(scan);
    case 'document': {
      const file = '.harness-spi/report.html';
      const data = embedAnalysis(
        fs.readFileSync(new URL('../studio/index.html', import.meta.url), 'utf8'),
        scan,
      );
      ws.commit([{ file, before: null, after: data }]);
      return { ok: true, file, files: scan.files.length };
    }
    default:
      throw new Error('Unknown command ' + command);
  }
}
