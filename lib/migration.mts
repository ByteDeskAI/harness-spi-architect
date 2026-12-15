import { requireAsyncExport } from './extract.mts';
import fs from 'node:fs';
import { generate, policy, relative, slug, validateSpec, type Binding, type Spec } from './blueprint.mts';
import { digest, fields, format, parse, word, Workspace, type Change } from './workspace.mts';
import { verify, type VerificationReport } from './verify.mts';
import type { KernelPolicy } from './kernel.mts';

interface ImportChange {
  readonly file: string;
  readonly line: number;
  readonly from: string;
  readonly to: string;
}
interface FileHash {
  readonly file: string;
  readonly hash: string;
}
interface ImportSlot {
  readonly file: string;
  readonly index: number;
  readonly before: string;
  readonly after: string;
}
interface Receipt {
  readonly version: 1;
  readonly spec: Spec;
  readonly binding: Binding;
  readonly original: readonly FileHash[];
  readonly inputs: readonly FileHash[];
  readonly slots?: readonly ImportSlot[];
}
export interface Preview {
  readonly planId: string;
  readonly policy: KernelPolicy;
  readonly files: readonly FileHash[];
  readonly changes: readonly ImportChange[];
  readonly dependencies: readonly FileHash[];
  readonly requiresHost: boolean;
  readonly checks: readonly string[];
}
interface Build {
  readonly preview: Preview;
  readonly changes: readonly Change[];
}
export interface Status {
  readonly ok: boolean;
  readonly binding: Binding;
  readonly policy: KernelPolicy;
  readonly drift: readonly string[];
  readonly fixtureCount: number;
  readonly requiresHost: boolean;
}
export interface Outcome {
  readonly ok: boolean;
  readonly name: string;
  readonly action: string;
  readonly files: readonly string[];
  readonly verification?: VerificationReport;
}
interface State {
  readonly receipt: Receipt;
  readonly raw: string;
  readonly status: Status;
  readonly revert: readonly Change[];
}
function snapshot(file: string, text: string): FileHash {
  return { file, hash: digest(text) };
}
function receiptFile(name: string): string {
  return '.harness-spi/' + name + '/receipt.json';
}
function portFile(spec: Spec): string {
  return '.harness-spi/' + spec.name + '/port.mts';
}
function inputs(ws: Workspace, spec: Spec): FileHash[] {
  const list: FileHash[] = [];
  for (const file of [spec.source, spec.candidate]) {
    if (!file) continue;
    const text = ws.read(file);
    requireAsyncExport(text, spec.symbol);
    list.push(snapshot(file, text));
  }
  return list;
}
interface Edit {
  readonly text: string;
  readonly detail: ImportChange;
  readonly slot?: ImportSlot;
}

interface ParsedNamedImport {
  readonly leadingBraceSpace: string;
  readonly trailingBraceSpace: string;
  readonly items: readonly string[];
  readonly quote: '"' | "'";
  readonly specifier: string;
  readonly semi: string;
  readonly trailing: string;
}

function parseNamedImportLine(line: string): ParsedNamedImport | null {
  const m = /^import[ \t]+\{([ \t]*)([^}]+?)([ \t]*)\}[ \t]+from[ \t]+(["'])([^"']+)\4(;?)([ \t]*\r?)$/.exec(line);
  if (!m) return null;
  const rawBody = m[2]!;
  const items = rawBody.split(',').map((part) => part.trim()).filter(Boolean);
  if (!items.length) return null;
  // Reject comments or nested braces inside the specifier list.
  if (items.some((item) => !/^(?:type[ \t]+)?[A-Za-z_$][\w$]*(?:[ \t]+as[ \t]+[A-Za-z_$][\w$]*)?$/.test(item))) {
    return null;
  }
  return {
    leadingBraceSpace: m[1]!,
    trailingBraceSpace: m[3]!,
    items,
    quote: m[4] as '"' | "'",
    specifier: m[5]!,
    semi: m[6]!,
    trailing: m[7]!,
  };
}

function isValueImportOf(item: string, symbol: string): boolean {
  const m = /^([A-Za-z_$][\w$]*)(?:[ \t]+as[ \t]+[A-Za-z_$][\w$]*)?$/.exec(item);
  return m?.[1] === symbol;
}

function validPreamble(lines: readonly string[]): boolean {
  let inBlock = false;
  let inImport = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (i === 0 && trimmed.startsWith('#!')) continue;
    if (inBlock) {
      if (trimmed.includes('*/')) {
        const after = trimmed.slice(trimmed.indexOf('*/') + 2).trim();
        inBlock = false;
        if (after && !after.startsWith('//')) return false;
      }
      continue;
    }
    if (inImport) {
      if (/from[ \t]+["'][^"']+["'];?$/.test(trimmed)) inImport = false;
      continue;
    }
    if (!trimmed || trimmed.startsWith('//')) continue;
    if (trimmed === "'use strict';" || trimmed === '"use strict";' || trimmed === "'use strict'" || trimmed === '"use strict"') continue;
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) {
        inBlock = true;
      } else {
        const after = trimmed.slice(trimmed.indexOf('*/') + 2).trim();
        if (after && !after.startsWith('//')) return false;
      }
      continue;
    }
    if (trimmed.startsWith('import ')) {
      if (/from[ \t]+["'][^"']+["'];?$/.test(trimmed) || /^import[ \t]+["'][^"']+["'];?$/.test(trimmed)) {
        continue;
      }
      if (trimmed.includes('{') && !trimmed.includes('}')) {
        inImport = true;
        continue;
      }
      return false;
    }
    return false;
  }
  return !inBlock && !inImport;
}

function rewrite(spec: Spec, file: string, text: string, reverse = false, slot?: ImportSlot): Edit {
  if (!spec.source) throw new Error('An import requires a baseline');
  const legacy = relative(file, spec.source);
  const port = relative(file, portFile(spec));
  const from = reverse ? port : legacy;
  const to = reverse ? legacy : port;
  const lines = text.split('\n');

  const parsedLines = lines.map((line) => parseNamedImportLine(line));
  const matches = parsedLines.flatMap((parsed, index) => {
    if (!parsed || parsed.specifier !== from) return [];
    const symbolPositions = parsed.items.flatMap((item, pos) => (isValueImportOf(item, spec.symbol) ? [pos] : []));
    return symbolPositions.length > 0 ? [{ index, parsed, symbolPositions }] : [];
  });
  const alreadyTarget = parsedLines.some(
    (parsed) => parsed && parsed.specifier === to && parsed.items.some((item) => isValueImportOf(item, spec.symbol)),
  );
  if (matches.length !== 1 || matches[0]!.symbolPositions.length !== 1 || alreadyTarget) {
    throw new Error('Expected one standalone or named import of ' + spec.symbol + ' from ' + from + ' in ' + file);
  }

  const hit = matches[0]!;
  const index = hit.index;
  const pos = hit.symbolPositions[0]!;
  if (!validPreamble(lines.slice(0, index))) {
    throw new Error('Only leading, standalone or named imports can be rewritten: ' + file);
  }

  // Case 1: Reversing a multi-symbol split import (merge port import back into the preceding legacy import).
  if (reverse && slot) {
    const prevIdx = index - 1;
    const prevParsed = prevIdx >= 0 ? parsedLines[prevIdx] : null;
    if (!prevParsed || prevParsed.specifier !== legacy || hit.parsed.items.length !== 1) {
      throw new Error('Cannot reverse split import cleanly: ' + file);
    }
    const symbolClause = hit.parsed.items[0]!;
    if (slot.index < 0 || slot.index > prevParsed.items.length) {
      throw new Error('Invalid import rollback slot: ' + file);
    }
    const restored = [...prevParsed.items];
    restored.splice(slot.index, 0, symbolClause);
    const rebuilt =
      'import {' +
      prevParsed.leadingBraceSpace +
      restored.join(', ') +
      prevParsed.trailingBraceSpace +
      '} from ' +
      prevParsed.quote +
      legacy +
      prevParsed.quote +
      prevParsed.semi +
      prevParsed.trailing;
    if (lines[prevIdx] !== slot.after || rebuilt !== slot.before) {
      throw new Error('Consumer import drifted from recorded split: ' + file);
    }
    lines.splice(prevIdx, 2, slot.before);
    return { text: lines.join('\n'), detail: { file, line: prevIdx + 1, from, to } };
  }

  // Case 2: Standalone single-symbol named import (including aliased `import { sym as alias } from '...'`).
  if (hit.parsed.items.length === 1) {
    lines[index] = lines[index]!.replace(from, to);
    return { text: lines.join('\n'), detail: { file, line: index + 1, from, to } };
  }

  // Case 3: Forward rewrite of a multi-symbol named import — split migrated symbol onto a companion port import line.
  if (reverse) {
    throw new Error('Unexpected multi-symbol port import during rollback: ' + file);
  }
  const originalLine = lines[index]!;
  const symbolClause = hit.parsed.items[pos]!;
  const remaining = hit.parsed.items.filter((_, i) => i !== pos);
  const updatedLegacy =
    'import {' +
    hit.parsed.leadingBraceSpace +
    remaining.join(', ') +
    hit.parsed.trailingBraceSpace +
    '} from ' +
    hit.parsed.quote +
    legacy +
    hit.parsed.quote +
    hit.parsed.semi +
    hit.parsed.trailing;
  const companionPort =
    'import { ' +
    symbolClause +
    ' } from ' +
    hit.parsed.quote +
    port +
    hit.parsed.quote +
    hit.parsed.semi +
    hit.parsed.trailing;
  lines.splice(index, 1, updatedLegacy, companionPort);
  return {
    text: lines.join('\n'),
    detail: { file, line: index + 1, from, to },
    slot: { file, index: pos, before: originalLine, after: updatedLegacy },
  };
}
function assertReversible(changes: readonly Change[]): void {
  for (const { file, after } of changes) {
    if (after !== null && Buffer.byteLength(after) > 1_048_576) {
      throw new Error('Migration would exceed the 1 MiB rollback limit at ' + file);
    }
  }
}
function build(ws: Workspace, spec: Spec): Build {
  const deps = inputs(ws, spec);
  if (fs.existsSync(ws.path('.harness-spi/' + spec.name)))
    throw new Error('Existing migration directory. Use status or a new name.');
  const changes: Change[] = generate(spec, 'baseline').map((a) => ({
    file: a.file,
    before: null,
    after: a.content,
  }));
  const imports: ImportChange[] = [];
  const original: FileHash[] = [];
  const slots: ImportSlot[] = [];
  for (const file of spec.consumers) {
    const before = ws.read(file);
    const edit = rewrite(spec, file, before);
    changes.push({ file, before, after: edit.text });
    imports.push(edit.detail);
    original.push(snapshot(file, before));
    if (edit.slot) slots.push(edit.slot);
  }
  const record: Receipt = {
    version: 1,
    spec,
    binding: 'baseline',
    inputs: deps,
    original,
    ...(slots.length > 0 ? { slots } : {}),
  };
  changes.push({ file: receiptFile(spec.name), before: null, after: format(record) });
  assertReversible(changes);
  const files = changes.map((c) => snapshot(c.file, c.after!));
  const planId = digest(JSON.stringify([ws.root, record, files]));
  return {
    preview: {
      planId,
      policy: policy(spec, 'baseline'),
      files,
      changes: imports,
      dependencies: deps,
      requiresHost: !spec.source,
      checks: spec.source
        ? [
            'Review fixture coverage and source changes',
            'Run verify against trusted code',
            'Compare before switching',
            'Run application regressions',
          ]
        : [
            'Supply host authorization and projection ports',
            spec.boundary === 'external'
              ? 'Attach a trusted isolation adapter'
              : 'Attach a trusted implementation',
            'Verify the host integration',
          ],
    },
    changes,
  };
}
export function plan(ws: Workspace, raw: unknown): Preview {
  return build(ws, validateSpec(raw)).preview;
}
export function apply(ws: Workspace, raw: unknown): Outcome {
  const request = fields(raw, ['spec', 'planId']);
  const spec = validateSpec(request.spec);
  const result = build(ws, spec);
  if (request.planId !== result.preview.planId)
    throw new Error('Missing or stale planId. Review a fresh plan for this workspace.');
  try {
    ws.commit(result.changes);
  } catch (error) {
    const dir = ws.path('.harness-spi/' + spec.name);
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    throw error;
  }
  return { ok: true, action: 'apply', name: spec.name, files: result.changes.map((c) => c.file) };
}
function hashes(raw: unknown): FileHash[] {
  if (!Array.isArray(raw)) throw new Error('Bad receipt');
  return raw.map((r: unknown) => {
    const f = fields(r, ['file', 'hash']);
    return { file: word(f.file, /^.{1,240}$/, 'file'), hash: word(f.hash, /^[a-f0-9]{64}$/, 'digest') };
  });
}
function parseSlots(raw: unknown): ImportSlot[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error('Bad receipt slots');
  return raw.map((r: unknown) => {
    const f = fields(r, ['file', 'index', 'before', 'after']);
    const idx = f.index;
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx > 128) throw new Error('Bad slot index');
    return {
      file: word(f.file, /^.{1,240}$/, 'file'),
      index: idx,
      before: word(f.before, /^.{1,1024}$/, 'before'),
      after: word(f.after, /^.{1,1024}$/, 'after'),
    };
  });
}
function load(ws: Workspace, name: string): State {
  const raw = ws.read(receiptFile(slug(name)));
  const item = parse(raw);
  const spec = validateSpec(item.spec);
  const binding = item.binding;
  if (item.version !== 1 || spec.name !== name || (binding !== 'baseline' && binding !== 'candidate'))
    throw new Error('Invalid migration receipt');
  const slots = parseSlots(item.slots);
  const receipt: Receipt = {
    version: 1,
    spec,
    binding,
    inputs: hashes(item.inputs),
    original: hashes(item.original),
    ...(slots ? { slots } : {}),
  };
  const drift: string[] = [];
  if (format(receipt) !== raw || receipt.original.length !== spec.consumers.length)
    throw new Error('Receipt changed');
  const revert: Change[] = [];
  const modules = inputs(ws, spec);
  if (JSON.stringify(modules) !== JSON.stringify(receipt.inputs)) drift.push('provider sources');
  for (const a of generate(spec, binding)) {
    if (ws.current(a.file) !== a.content) drift.push(a.file);
    revert.push({ file: a.file, before: a.content, after: null });
  }
  const slotByFile = new Map((slots ?? []).map((s) => [s.file, s]));
  for (const [index, file] of spec.consumers.entries()) {
    const text = ws.read(file);
    const expected = receipt.original[index]!;
    try {
      const before = rewrite(spec, file, text, true, slotByFile.get(file)).text;
      if (expected.file !== file || digest(before) !== expected.hash) drift.push(file);
      revert.push({ file, before: text, after: before });
    } catch {
      drift.push(file);
    }
  }
  revert.push({ file: receiptFile(name), before: raw, after: null });
  return {
    raw,
    receipt,
    revert,
    status: {
      ok: !drift.length,
      binding,
      policy: policy(spec, binding),
      drift,
      fixtureCount: spec.fixtures.length,
      requiresHost: !spec.source,
    },
  };
}
function clean(ws: Workspace, name: string): State {
  const state = load(ws, name);
  if (!state.status.ok) throw new Error('Refusing to overwrite drift: ' + state.status.drift.join(', '));
  return state;
}
export function status(ws: Workspace, name: string): Status {
  return load(ws, name).status;
}
export function check(
  ws: Workspace,
  name: string,
  mode: 'verify' | 'compare' | 'benchmark',
): VerificationReport {
  const { spec, binding } = clean(ws, name).receipt;
  return verify(ws, spec, mode, binding);
}
export function switchProvider(ws: Workspace, name: string, target: unknown): Outcome {
  const current = clean(ws, name);
  const { spec, binding } = current.receipt;
  if (target !== 'baseline' && target !== 'candidate') throw new Error('Select baseline or candidate');
  if (!spec.candidate) throw new Error('No candidate');
  if (binding === target) return { ok: true, action: 'switch', name, files: [] };
  const verification = verify(ws, spec, 'compare', binding);
  if (!verification.ok) return { ok: false, action: 'switch', name, files: [], verification };
  if (clean(ws, name).raw !== current.raw) throw new Error('Migration changed during comparison');
  const changes: Change[] = [];
  const previous = generate(spec, binding);
  for (const artifact of generate(spec, target)) {
    const before = previous.find((a) => a.file === artifact.file)!.content;
    if (before !== artifact.content) changes.push({ file: artifact.file, before, after: artifact.content });
  }
  changes.push({
    file: receiptFile(name),
    before: current.raw,
    after: format({ ...current.receipt, binding: target }),
  });
  assertReversible(changes);
  ws.commit(changes);
  try {
    const confirmed = check(ws, name, 'verify');
    if (!confirmed.ok) throw new Error('Switched implementation failed its contract suite');
  } catch (error) {
    ws.commit(changes.map((c) => ({ file: c.file, before: c.after, after: c.before })));
    throw error;
  }
  return { ok: true, name, action: 'switch', files: changes.map((c) => c.file), verification };
}
export function rollback(ws: Workspace, name: string): Outcome {
  const { revert } = clean(ws, name);
  ws.commit(revert);
  const dir = ws.path('.harness-spi/' + name);
  if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  return { ok: true, name, action: 'rollback', files: revert.map((c) => c.file) };
}
