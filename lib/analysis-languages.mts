import type { SwiftTargetInfo } from './analysis-swift.mts';
import { posix } from 'node:path';
import { excludedPath, isAssetPath, type ImportTargets, type Source } from './analysis-scan.mts';
import { GoImports, type GoPackages } from './analysis-go.mts';
import { continuesTypeDeclaration, jsImports, jsLiteral } from './analysis-js.mts';

export interface Reference {
  readonly line: number;
  readonly specifier: string;
  readonly call: boolean;
  readonly resolved?: DependencyEdge;
  readonly dynamic?: boolean;
  readonly condition?: 'import' | 'require' | 'types';
}
export interface DependencyEdge {
  readonly from: string;
  readonly to: string;
  readonly line: number;
  readonly kind: 'local' | 'external' | 'unresolved';
  /** A verified local destination whose implementation was not analyzed. */
  readonly targetOnly?: 'asset' | 'protected';
  readonly dynamic?: boolean;
  readonly typeOnly?: boolean;
  /** Swift module owning this import or manifest dependency, when established. */
  readonly swiftTarget?: SwiftTargetInfo;
  /** Package identity in an explicit SwiftPM product dependency. */
  readonly swiftPackage?: string;
  /** Original package, target or module name. */
  readonly specifier?: string;
  readonly resolutionReason?: 'excluded' | 'unsupported' | 'missing';
}
export interface IntegrationType {
  readonly kind: string;
  readonly name: string;
}
const ecosystems: readonly [RegExp, string][] = [
  [/^(?:preact|@preact\/signals)(?:\/|$)/, 'Preact'],
  [/^(react|react-dom)(?:\/|$)/, 'React'], [/^next(?:\/|$)/, 'Next.js'], [/^@angular\//, 'Angular'],
  [/^vue(?:\/|$)/, 'Vue'], [/^express$/, 'Express'], [/^fastify$/, 'Fastify'], [/^@nestjs\//, 'NestJS'],
  [/^django(?:\.|$)/, 'Django'], [/^flask(?:\.|$)/, 'Flask'], [/^fastapi(?:\.|$)/, 'FastAPI'],
  [/^org\.springframework\./, 'Spring'], [/^Microsoft\.AspNetCore/, 'ASP.NET Core'],
  [/^github\.com\/gin-gonic\/gin/, 'Gin'], [/^axum$/, 'Axum'], [/^harness-spi(?:\/|$)/, 'Harness SPI'],
];
const services: readonly [RegExp, string, string][] = [
  [/^(?:node:)?(?:fs(?:\/promises)?|fs-extra|pathlib|io\/fs|os\/file|System\.IO|java\.nio\.file|std::fs)$/, 'filesystem', 'File storage'],
  [/^(?:node:)?(?:child_process|subprocess|os\/exec|std::process)$/, 'process', 'Process execution'],
  [/^(?:node:)?(?:http[s]?|net\/http|requests|urllib(?:\..*)?|httpx|aiohttp|axios|got|undici|node-fetch|reqwest|System\.Net\.Http|java\.net\.http(?:\..*)?)$/, 'http', 'HTTP client'],
  [/^(?:ws|socket\.io|websockets|net|node:net)$/, 'network', 'Network transport'],
  [/^(?:pg|psycopg2?|pymongo|sqlite3?|node:sqlite|better-sqlite3|mysql2?|@prisma\/client|mongodb|mongoose|typeorm|knex|sequelize|redis|ioredis|sqlalchemy|database\/sql|java\.sql)(?:[./]|$)/, 'database', 'Persistence'],
  [/^(?:kafkajs|nats|pika|kafka|amqplib|bullmq|celery|@nats-io\/[\w.-]+|github\.com\/nats-io\/nats\.go)(?:[./]|$)/, 'messaging', 'Message delivery'],
  [/^(?:openai|anthropic|@openai\/|@anthropic-ai\/|@google\/genai)/, 'model', 'Model inference'],
  [/^(?:@aws-sdk\/|aws-sdk|boto3|@azure\/|@google-cloud\/)/, 'cloud', 'Cloud services'],
  [/^(?:@modelcontextprotocol\/sdk|mcp)(?:[./]|$)/, 'mcp', 'MCP integration'],
];
// A call signal is a fixed label, never a source expression or its arguments.
type CallPattern = readonly [pattern: RegExp, label: string, kind: string, title: string, languages?: readonly string[]];
const browser = ['JavaScript', 'TypeScript'];
const nodeProcessCalls = ['spawnSync', 'spawn', 'execFileSync', 'execFile'].map((name): CallPattern => [
  new RegExp(String.raw`(?<![\w$.])(?<!\.\s*)(?<!\b(?:function|async|static|new)\s+)${name}\s*\((?![^()]*\)\s*\{)`, 'u'),
  name, 'process', 'Process execution', browser,
]);
const calls: readonly CallPattern[] = [
  ...nodeProcessCalls,
  [/(?<![\w.])(?<!\.\s*)exec\.Command\s*\(/u, 'exec.Command', 'process', 'Process execution', ['Go']],
  [/(?<![\w.])(?<!\.\s*)exec\.CommandContext\s*\(/u, 'exec.CommandContext', 'process', 'Process execution', ['Go']],
  [/(?<![\w$.])(?<!\.\s*)(?<!\b(?:function|async|static)\s+)(?:(?:window|globalThis|self)\.)?fetch\s*\(/u,
    'fetch', 'http', 'HTTP client', browser],
  [/\bnew\s+(?:(?:window|globalThis|self)\.)?WebSocket\s*\(/u, 'WebSocket', 'network', 'Network transport', browser],
  [/\bnew\s+(?:(?:window|globalThis|self)\.)?EventSource\s*\(/u, 'EventSource', 'network', 'Network transport', browser],
  [/(?<![\w.])(?<!\.\s*)(?<!\bdef\s+)(?:(?:builtins|io)\.)?open\s*\(/u, 'open', 'filesystem', 'File storage', ['Python']],
  [/(?<![\w.])os\.(?:Open(?:File|Root)?|ReadFile|WriteFile|Create(?:Temp)?|Mkdir(?:All|Temp)?|ReadDir|Remove(?:All)?|Rename|Stat|Lstat)\s*\(/u,
    'os file access', 'filesystem', 'File storage', ['Go']],
  [/(?<![\w.])(?:System\.IO\.)?File\.(?:Open(?:Read|Write|Text)?|Create(?:Text)?|ReadAll(?:Bytes|Text|Lines)|WriteAll(?:Bytes|Text|Lines)|AppendAll(?:Text|Lines)|Copy|Move|Delete)(?:Async)?\s*\(/u,
    'File access', 'filesystem', 'File storage', ['C#']],
  [/\b(?:process\.env|os\.environ|os\.getenv|os\.Getenv|System\.getenv|env::var)\b/, 'environment', 'configuration', 'Configuration'],
];

export function framework(specifier: string): string | undefined {
  return ecosystems.find(([expression]) => expression.test(specifier))?.[1];
}
export function integration(ref: Reference): IntegrationType | undefined {
  if (ref.call) {
    const match = calls.find(([, symbol]) => symbol === ref.specifier);
    return match ? { kind: match[2], name: match[3] } : undefined;
  }
  const match = services.find(([expression]) => expression.test(ref.specifier));
  return match ? { kind: match[1], name: match[2] } : undefined;
}
function* imports(language: string, line: string): Generator<string> {
  if (language === 'Python') {
    const from = /^from\s+([.\w]+)\s+import\s+(.+)/u.exec(line);
    if (from?.[1]) {
      if (/^\.+$/u.test(from[1])) {
        for (const name of (from[2] ?? '').split(',')) {
          const first = /\w+/u.exec(name)?.[0];
          if (first) yield from[1] + first;
        }
      } else yield from[1];
    } else if (/^import\s+/u.test(line)) {
      for (const name of line.slice(7).split(',')) {
        const first = /[\w.]+/u.exec(name)?.[0];
        if (first) yield first;
      }
    }
  } else if (language === 'Rust') {
    const match = /^(?:pub\s+)?(use|mod)\s+([\w:]+)/u.exec(line);
    if (match?.[2]) yield match[1] === 'mod' ? './' + match[2] : match[2];
  } else {
    const match = /^(?:import|using)\s+(?:static\s+)?([\w.]+)/u.exec(line);
    if (match?.[1]) yield match[1];
  }
}
// A narrow source inventory. Strip comments and quoted literals before looking for calls.
// Module names are retained, never the arguments passed to operations.
export function* references(source: Source, lines: readonly string[], warnings: Set<string>,
  observe?: (line: string, number: number) => void): Generator<Reference> {
  let block = '';
  let pendingType = false;
  const go = source.language === 'Go' ? new GoImports() : undefined;
  const python = source.language === 'Python';
  const js = source.language === 'JavaScript' || source.language === 'TypeScript';
  for (const [index, raw] of lines.entries()) {
    if (!raw || raw.length > 4096) {
      if (raw.length > 4096) warnings.add('Long source lines skipped');
      continue;
    }
    let line = '';
    let bare = '';
    for (let i = 0; i < raw.length; i++) {
      if (block) {
        const end = raw.indexOf(block, i);
        if (end < 0) break;
        i = end + block.length - 1;
        block = '';
        continue;
      }
      if (python ? raw[i] === '#' : raw.startsWith('//', i)) break;
      if (!python && raw.startsWith('/*', i)) { block = '*/'; line += ' '; i++; continue; }
      const char = raw.charAt(i);
      if (python && (char === "'" || char === '"') && raw.startsWith(char.repeat(3), i)) {
        block = char.repeat(3); i += 2; continue;
      }
      if (char === '"' || char === "'" || char.charCodeAt(0) === 96) {
        const first = i;
        while (++i < raw.length && raw[i] !== char) if (raw[i] === '\\') i++;
        // Keep only single module literals, excluding quoted fragments of code.
        if (i >= raw.length && char.charCodeAt(0) === 96) block = char;
        const value = raw.slice(first, i + 1);
        if (go) {
          // Leave an opaque marker so an unsupported import cannot silently pass governance.
          line += /^(["`])[\w.:@~+/-]+\1$/u.test(value) ? '"' + value.slice(1, -1) + '"' : '?';
        } else if (js) {
          line += jsLiteral(value);
        } else {
          line += /^["'][\w:@./+-]+["']$/u.test(value) ? value : ' ';
        }
        bare += ' ';
        continue;
      }
      bare += char;
      line += char;
    }
    // Reviewed files contribute imports only. No contract, process or other
    // call-site evidence is collected from their implementation.
    if (!source.reviewed) observe?.(line, index + 1);
    if (js) {
      // The line parser cannot prove a literal target continued on a later line.
      if (source.reviewed && /(?:\bfrom|\bimport|\b(?:import|require)\s*\()\s*$/u.test(line)) {
        warnings.add('Incomplete JavaScript import in a reviewed source');
      }
      yield* jsImports(line, index + 1, pendingType, source.language === 'TypeScript');
      if (source.language === 'TypeScript') pendingType = continuesTypeDeclaration(line, pendingType);
    } else {
      for (const specifier of go ? go.read(line, warnings) : imports(source.language, line.trim())) {
        if (specifier.length > 200 || specifier.includes('://') || specifier.includes('..//') || specifier.startsWith('/')) continue;
        yield { specifier, line: index + 1, call: false };
      }
    }
    if (source.reviewed) continue;
    for (const [pattern, specifier, , , languages] of calls) {
      if ((!languages || languages.includes(source.language)) && pattern.test(bare)) {
        yield { specifier, line: index + 1, call: true };
      }
    }
  }
  if (go?.incomplete) warnings.add('Incomplete Go import declaration');
}
const jsExtensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
function unresolved(file: string): NonNullable<DependencyEdge['resolutionReason']> {
  if (excludedPath(file)) return 'excluded';
  if (/\.d\.[cm]?ts$/iu.test(file)) return 'unsupported';
  return 'missing';
}

export function dependency(source: Source, ref: Reference, paths: ReadonlySet<string>, packages: GoPackages, targets: ImportTargets): DependencyEdge {
  const edge = resolveDependency(source, ref, paths, packages, targets);
  if (source.language === 'TypeScript' && ref.condition === 'types') return { ...edge, typeOnly: true };
  return ref.dynamic ? { ...edge, dynamic: true } : edge;
}

function resolveDependency(source: Source, ref: Reference, paths: ReadonlySet<string>, packages: GoPackages, targets: ImportTargets): DependencyEdge {
  if (source.language === 'Go') {
    const edge = packages.resolve(source, ref);
    if (edge.kind !== 'unresolved') return edge;
    const path = source.goModule ? ref.specifier.slice(source.goModule.name.length + 1) : ref.specifier;
    if (source.goModule && path && ref.specifier.startsWith(source.goModule.name + '/')) {
      const to = posix.join(source.goModule.dir, path);
      if (targets.goPackage(to, source.goModule)) {
        return { ...edge, kind: 'local', to, specifier: ref.specifier, targetOnly: 'protected' };
      }
    }
    return { ...edge, resolutionReason: excludedPath(path) ? 'excluded' : 'missing' };
  }
  const { specifier, line } = ref;
  const from = source.path;
  const dir = posix.dirname(from);
  const relative = specifier.startsWith('.');
  const candidates: string[] = [];
  const pkg = source.jsPackage;
  if (pkg && (specifier === pkg.name || specifier.startsWith(pkg.name + '/'))) {
    const file = pkg.exports.get(specifier)?.[ref.condition ?? 'import'];
    if (file && paths.has(file)) return { from, line, to: file, kind: 'local', specifier };
    if (file && !excludedPath(file) && targets.file(file) === 'asset') {
      return { from, line, to: file, kind: 'local', specifier, targetOnly: 'asset' };
    }
    return {
      from, line, to: specifier, kind: 'unresolved', specifier,
      resolutionReason: file ? unresolved(file) : 'unsupported',
    };
  }
  if ((source.language === 'JavaScript' || source.language === 'TypeScript') && relative) {
    const file = posix.join(dir, specifier);
    if (paths.has(file)) return { from, line, to: file, kind: 'local' };
    const targetOnly = targets.file(file);
    if (targetOnly) return { from, line, to: file, kind: 'local', specifier, targetOnly };
    // An emitted .mjs/.cjs/.js/.jsx name may refer to reviewed TypeScript.
    // A real protected JS target must retain priority over this substitution.
    if (/\.[cm]?jsx?$/u.test(file)) {
      const sourceFile = file.replace(/j(sx?)$/u, 't$1');
      if (paths.has(sourceFile)) return { from, line, to: sourceFile, kind: 'local' };
    }
    // Missing or blocked assets must not resolve to a similarly named source or index.
    if (isAssetPath(file) || excludedPath(file)) {
      return { from, to: specifier, kind: 'unresolved', line, resolutionReason: unresolved(file) };
    }
    for (const extension of jsExtensions) candidates.push(file + extension, file + '/index' + extension);
  } else if (source.language === 'Python') {
    const level = /^\.+/u.exec(specifier)?.[0].length ?? 0;
    const file = specifier.slice(level).replaceAll('.', '/');
    const roots = relative ? [posix.join(dir, '../'.repeat(level - 1))] : ['.', 'src', dir];
    for (const root of roots) candidates.push(posix.join(root, file + '.py'), posix.join(root, file, '__init__.py'));
  } else if (source.language === 'Rust' && (relative || specifier.startsWith('crate::'))) {
    const file = specifier.replace(/^crate::/u, '').split('::')[0] ?? '';
    const root = relative ? dir : 'src';
    candidates.push(posix.join(root, file + '.rs'), posix.join(root, file, 'mod.rs'));
  } else if (source.language === 'Java' || source.language === 'Kotlin') {
    const suffix = source.language === 'Java' ? 'java' : 'kt';
    const file = specifier.replaceAll('.', '/') + '.' + suffix;
    candidates.push(file, 'src/' + file, 'src/main/java/' + file, 'src/main/kotlin/' + file);
  }
  const local = candidates.find(path => paths.has(path));
  if (local) return { from, to: local, kind: 'local', line };
  if (relative) return { from, to: specifier, kind: 'unresolved', line, resolutionReason: unresolved(posix.join(dir, specifier)) };
  return { from, to: specifier, kind: 'external', line };
}
