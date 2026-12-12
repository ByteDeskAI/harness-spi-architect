import { posix } from 'node:path';
import type { Source } from './analysis-scan.mts';
import { GoImports, type GoPackages } from './analysis-go.mts';

export interface Reference {
  readonly line: number;
  readonly specifier: string;
  readonly call: boolean;
}
export interface DependencyEdge {
  readonly from: string;
  readonly to: string;
  readonly line: number;
  readonly kind: 'local' | 'external' | 'unresolved';
  /** Original Go import when the target is a workspace-relative package directory. */
  readonly specifier?: string;
}
export interface IntegrationType {
  readonly kind: string;
  readonly name: string;
}
const ecosystems: readonly [RegExp, string][] = [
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
  [/^(?:kafkajs|nats|pika|kafka|amqplib|bullmq|celery|github\.com\/nats-io\/nats.go)(?:[./]|$)/, 'messaging', 'Message delivery'],
  [/^(?:openai|anthropic|@openai\/|@anthropic-ai\/|@google\/genai)/, 'model', 'Model inference'],
  [/^(?:@aws-sdk\/|aws-sdk|boto3|@azure\/|@google-cloud\/)/, 'cloud', 'Cloud services'],
  [/^(?:@modelcontextprotocol\/sdk|mcp)(?:[./]|$)/, 'mcp', 'MCP integration'],
];
const calls: readonly [RegExp, string, string, string][] = [
  [/\bfetch\s*\(/, 'fetch', 'http', 'HTTP client'],
  [/\bWebSocket\s*\(/, 'WebSocket', 'network', 'Network transport'],
  [/\b(?:open|os\.Open|os\.WriteFile|File\.ReadAllText)\s*\(/, 'open', 'filesystem', 'File storage'],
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
  if (language === 'JavaScript' || language === 'TypeScript') {
    for (const found of line.matchAll(/(?:\bfrom\s*|\bimport\s*|\b(?:require|import)\s*\(\s*)["']([^"'\s]{1,200})["']/gu)) {
      if (found[1]) yield found[1];
    }
  } else if (language === 'Python') {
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
export function* references(source: Source, lines: readonly string[], warnings: Set<string>): Generator<Reference> {
  let block = '';
  const go = source.language === 'Go' ? new GoImports() : undefined;
  const python = source.language === 'Python';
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
          line += /^(["`])[\w.~+/-]+\1$/u.test(value) ? '"' + value.slice(1, -1) + '"' : '?';
        } else {
          line += /^["'][\w:@./+-]+["']$/u.test(value) ? value : ' ';
        }
        bare += ' ';
        continue;
      }
      bare += char;
      line += char;
    }
    for (const specifier of go ? go.read(line, warnings) : imports(source.language, line.trim())) {
      if (specifier.length > 200 || specifier.includes('://') || specifier.includes('..//') || specifier.startsWith('/')) continue;
      yield { specifier, line: index + 1, call: false };
    }
    for (const [pattern, specifier] of calls) {
      if (pattern.test(bare)) yield { specifier, line: index + 1, call: true };
    }
  }
  if (go?.incomplete) warnings.add('Incomplete Go import declaration');
}
const jsExtensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
export function dependency(source: Source, ref: Reference, paths: ReadonlySet<string>, packages: GoPackages): DependencyEdge {
  if (source.language === 'Go') return packages.resolve(source, ref);
  const { specifier, line } = ref;
  const from = source.path;
  const dir = posix.dirname(from);
  const relative = specifier.startsWith('.');
  const candidates: string[] = [];
  if ((source.language === 'JavaScript' || source.language === 'TypeScript') && relative) {
    const file = posix.join(dir, specifier);
    candidates.push(file);
    if (/\.[cm]?jsx?$/u.test(file)) candidates.push(file.replace(/j(sx?)$/u, 't$1'));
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
  return { from, to: local ?? specifier, kind: local ? 'local' : relative ? 'unresolved' : 'external', line };
}
