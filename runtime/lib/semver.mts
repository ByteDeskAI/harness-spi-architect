// Zero-dependency Strict TypeScript SemVer 2.0.0 Engine + Value Object Classes & Option C Epoch Helpers.

export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const PARTIAL_VER_RE =
  /^v?([0-9]+|x|X|\*)(?:\.([0-9]+|x|X|\*)(?:\.([0-9]+|x|X|\*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?)?)?$/;

const COMP_TOKEN_RE = /^(<=|>=|<|>|=|\^|~)?(.+)$/;

const CONTRACT_STEM_RE =
  /^(?:(?:@[a-z0-9][a-z0-9-]{0,38}|local|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)\/)?[a-z][a-z0-9-]{1,62}$/;

const EPOCH_RE = /^(?:([1-9]\d*)|0\.(0|[1-9]\d*))$/;

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
  readonly build: readonly string[];
  readonly raw: string;
}

export interface ParsedContractEpoch {
  readonly epoch: string;
  readonly major: number;
  readonly minor: number | null;
  readonly preReleaseChannel: boolean;
}

export interface ParsedContractRef {
  readonly contract: string;
  readonly contractVersion: string | null;
  readonly contractRange: string | null;
}

export interface SemverCore {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

export interface SemverComparator {
  readonly op: '=' | '>' | '>=' | '<' | '<=';
  readonly ver: SemverCore;
  readonly wildcard?: boolean;
}

export function parseSemver(input: unknown): ParsedSemver | null {
  const s = String(input ?? '').trim();
  const m = s.match(SEMVER_RE);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
    build: m[5] ? m[5].split('.') : [],
    raw: s,
  };
}

export function isValidSemver(input: unknown): boolean {
  return parseSemver(input) !== null;
}

function comparePreIdentifiers(a: readonly string[], b: readonly string[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a[i];
    const bi = b[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^[0-9]+$/.test(ai);
    const bNum = /^[0-9]+$/.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function compareSemver(a: string | SemverCore | null | undefined, b: string | SemverCore | null | undefined): number {
  const pa = typeof a === 'string' ? parseSemver(a) : a;
  const pb = typeof b === 'string' ? parseSemver(b) : b;
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  const aPre = pa.prerelease || [];
  const bPre = pb.prerelease || [];
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  return comparePreIdentifiers(aPre, bPre);
}

export function semverEpoch(version: string | SemverCore | null | undefined): string | null {
  const sv = typeof version === 'string' ? parseSemver(version) : version;
  if (!sv) return null;
  return sv.major > 0 ? String(sv.major) : `0.${sv.minor}`;
}

export function parseContractEpoch(contractId: unknown): ParsedContractEpoch | null {
  const s = String(contractId ?? '').trim();
  const at = s.lastIndexOf('@');
  if (at <= 0) return null;
  const epochStr = s.slice(at + 1);
  const m = epochStr.match(EPOCH_RE);
  if (!m) return null;
  if (m[1] !== undefined) {
    return { epoch: epochStr, major: Number(m[1]), minor: null, preReleaseChannel: false };
  }
  return { epoch: epochStr, major: 0, minor: Number(m[2]), preReleaseChannel: true };
}

export function channelToDefaultVersion(contractId: unknown): string | null {
  const ep = parseContractEpoch(contractId);
  if (!ep) return null;
  return ep.major > 0 ? `${ep.major}.0.0` : `0.${ep.minor}.0`;
}

export function channelToDefaultRange(contractId: unknown): string | null {
  const def = channelToDefaultVersion(contractId);
  return def ? `^${def}` : null;
}

export function contractVersionMatchesChannel(contractId: unknown, version: string | SemverCore | null | undefined): boolean {
  const ep = parseContractEpoch(contractId);
  const sv = typeof version === 'string' ? parseSemver(version) : version;
  if (!ep || !sv) return false;
  if (ep.major > 0) return sv.major === ep.major;
  return sv.major === 0 && sv.minor === ep.minor;
}

export function resolveProviderContractVersion(descriptor: { contract?: string; contractVersion?: string } | null | undefined): string | null {
  if (!descriptor || typeof descriptor !== 'object') return null;
  if (descriptor.contractVersion && isValidSemver(descriptor.contractVersion)) {
    return String(descriptor.contractVersion).trim();
  }
  return channelToDefaultVersion(descriptor.contract);
}

function isWild(part: string | undefined): boolean {
  return part === undefined || part === '' || part === '*' || part === 'x' || part === 'X';
}

function makeVer(major: number, minor = 0, patch = 0, prerelease: readonly string[] = []): SemverCore {
  return { major, minor, patch, prerelease };
}

interface PartialVer {
  majorWild: boolean;
  minorWild: boolean;
  patchWild: boolean;
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly string[];
}

function parsePartial(str: string): PartialVer | null {
  const m = String(str || '').trim().match(PARTIAL_VER_RE);
  if (!m) return null;
  const majorWild = isWild(m[1]);
  const minorWild = isWild(m[2]);
  const patchWild = isWild(m[3]);
  return {
    majorWild,
    minorWild,
    patchWild,
    major: majorWild ? 0 : Number(m[1]),
    minor: minorWild ? 0 : Number(m[2]),
    patch: patchWild ? 0 : Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

function expandComparatorToken(token: string): SemverComparator[] | null {
  const trimmed = token.trim();
  if (!trimmed || trimmed === '*' || trimmed === 'x' || trimmed === 'X') {
    return [{ op: '>=', ver: makeVer(0, 0, 0), wildcard: true }];
  }
  const m = trimmed.match(COMP_TOKEN_RE);
  if (!m) return null;
  const op = (m[1] || '=') as '=' | '>' | '>=' | '<' | '<=' | '^' | '~';
  const p = parsePartial(m[2] ?? '');
  if (!p) return null;

  if (op === '^') {
    if (p.majorWild) return [{ op: '>=', ver: makeVer(0, 0, 0), wildcard: true }];
    const lower = makeVer(p.major, p.minor, p.patch, p.prerelease);
    let upper: SemverCore;
    if (p.major > 0) upper = makeVer(p.major + 1, 0, 0);
    else if (!p.minorWild && p.minor > 0) upper = makeVer(0, p.minor + 1, 0);
    else if (!p.minorWild && !p.patchWild) upper = makeVer(0, 0, p.patch + 1);
    else if (!p.minorWild) upper = makeVer(0, 1, 0);
    else upper = makeVer(1, 0, 0);
    return [
      { op: '>=', ver: lower },
      { op: '<', ver: upper },
    ];
  }

  if (op === '~') {
    if (p.majorWild) return [{ op: '>=', ver: makeVer(0, 0, 0), wildcard: true }];
    const lower = makeVer(p.major, p.minor, p.patch, p.prerelease);
    const upper = p.minorWild ? makeVer(p.major + 1, 0, 0) : makeVer(p.major, p.minor + 1, 0);
    return [
      { op: '>=', ver: lower },
      { op: '<', ver: upper },
    ];
  }

  if (p.majorWild) {
    return op === '=' || op === '>=' || op === '<=' ? [{ op: '>=', ver: makeVer(0, 0, 0), wildcard: true }] : null;
  }

  if (p.minorWild) {
    if (op === '=') return [{ op: '>=', ver: makeVer(p.major, 0, 0) }, { op: '<', ver: makeVer(p.major + 1, 0, 0) }];
    if (op === '>') return [{ op: '>=', ver: makeVer(p.major + 1, 0, 0) }];
    if (op === '<=') return [{ op: '<', ver: makeVer(p.major + 1, 0, 0) }];
    return [{ op, ver: makeVer(p.major, 0, 0) }];
  }

  if (p.patchWild) {
    if (op === '=') return [{ op: '>=', ver: makeVer(p.major, p.minor, 0) }, { op: '<', ver: makeVer(p.major, p.minor + 1, 0) }];
    if (op === '>') return [{ op: '>=', ver: makeVer(p.major, p.minor + 1, 0) }];
    if (op === '<=') return [{ op: '<', ver: makeVer(p.major, p.minor + 1, 0) }];
    return [{ op, ver: makeVer(p.major, p.minor, 0) }];
  }

  return [{ op, ver: makeVer(p.major, p.minor, p.patch, p.prerelease) }];
}

function parseComparatorSet(setStr: string): SemverComparator[] | null {
  const trimmed = String(setStr || '').trim();
  if (!trimmed) return null;

  const hyphen = trimmed.match(/^([^\s]+)\s+-\s+([^\s]+)$/);
  if (hyphen) {
    const low = parsePartial(hyphen[1] ?? '');
    const high = parsePartial(hyphen[2] ?? '');
    if (!low || !high || low.majorWild || high.majorWild) return null;
    const comps: SemverComparator[] = [{ op: '>=', ver: makeVer(low.major, low.minor, low.patch, low.prerelease) }];
    if (high.minorWild) comps.push({ op: '<', ver: makeVer(high.major + 1, 0, 0) });
    else if (high.patchWild) comps.push({ op: '<', ver: makeVer(high.major, high.minor + 1, 0) });
    else comps.push({ op: '<=', ver: makeVer(high.major, high.minor, high.patch, high.prerelease) });
    return comps;
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const comps: SemverComparator[] = [];
  for (const tok of tokens) {
    const expanded = expandComparatorToken(tok);
    if (!expanded) return null;
    comps.push(...expanded);
  }
  return comps.length > 0 ? comps : null;
}

export function parseSemverRange(rangeStr: unknown): SemverComparator[][] | null {
  if (typeof rangeStr !== 'string' || !rangeStr.trim()) return null;
  const sets = rangeStr.split('||').map((s) => parseComparatorSet(s));
  if (sets.some((s) => s === null)) return null;
  return sets as SemverComparator[][];
}

export function isValidSemverRange(rangeStr: unknown): boolean {
  return parseSemverRange(rangeStr) !== null;
}

function testComparator(sv: SemverCore, comp: SemverComparator): boolean {
  if (comp.wildcard) return true;
  const cmp = compareSemver(sv, comp.ver);
  if (comp.op === '=') return cmp === 0;
  if (comp.op === '>') return cmp > 0;
  if (comp.op === '>=') return cmp >= 0;
  if (comp.op === '<') return cmp < 0;
  if (comp.op === '<=') return cmp <= 0;
  return false;
}

export function satisfiesSemver(
  version: string | SemverCore | null | undefined,
  rangeStr: string,
  { includePrerelease = false }: { includePrerelease?: boolean } = {},
): boolean {
  const sv = typeof version === 'string' ? parseSemver(version) : version;
  if (!sv) return false;
  const sets = parseSemverRange(rangeStr);
  if (!sets) return false;

  for (const comps of sets) {
    let allMatch = true;
    for (const c of comps) {
      if (!testComparator(sv, c)) {
        allMatch = false;
        break;
      }
    }
    if (!allMatch) continue;

    if (!includePrerelease && sv.prerelease.length > 0) {
      const allowedTuple = comps.some(
        (c) =>
          c.ver.prerelease.length > 0 &&
          c.ver.major === sv.major &&
          c.ver.minor === sv.minor &&
          c.ver.patch === sv.patch,
      );
      if (!allowedTuple) continue;
    }
    return true;
  }
  return false;
}

export function maxSatisfying(
  versions: ReadonlyArray<string | ParsedSemver>,
  rangeStr: string,
  opts: { includePrerelease?: boolean } = {},
): string | null {
  const matching = (Array.isArray(versions) ? versions : [])
    .map((v) => (typeof v === 'string' ? parseSemver(v) : v))
    .filter((v): v is ParsedSemver => Boolean(v) && satisfiesSemver(v, rangeStr, opts));
  if (matching.length === 0) return null;
  matching.sort((a, b) => compareSemver(b, a));
  return matching[0]?.raw ?? null;
}

export function parseContractRef(ref: unknown): ParsedContractRef | null {
  const raw = String(ref ?? '').trim();
  const at = raw.lastIndexOf('@');
  if (at <= 0) return null;
  const stem = raw.slice(0, at);
  const spec = raw.slice(at + 1);
  if (!CONTRACT_STEM_RE.test(stem)) return null;

  if (EPOCH_RE.test(spec)) {
    return { contract: `${stem}@${spec}`, contractVersion: null, contractRange: null };
  }

  const exact = parseSemver(spec);
  if (exact) {
    const epoch = semverEpoch(exact);
    return { contract: `${stem}@${epoch}`, contractVersion: exact.raw, contractRange: exact.raw };
  }

  const rangeMatch = spec.match(/^(?:\^|~|>=|>|=)(\d+)\.(\d+)/);
  if (rangeMatch && isValidSemverRange(spec)) {
    const maj = Number(rangeMatch[1]);
    const min = Number(rangeMatch[2]);
    const epoch = maj > 0 ? String(maj) : `0.${min}`;
    return { contract: `${stem}@${epoch}`, contractVersion: null, contractRange: spec };
  }

  return null;
}

// --- Immutable OOP Value Objects for ergonomic TypeScript consumers ---

export class SemverVersion implements ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
  readonly build: readonly string[];
  readonly raw: string;

  private constructor(parsed: ParsedSemver) {
    this.major = parsed.major;
    this.minor = parsed.minor;
    this.patch = parsed.patch;
    this.prerelease = Object.freeze([...parsed.prerelease]);
    this.build = Object.freeze([...parsed.build]);
    this.raw = parsed.raw;
    Object.freeze(this);
  }

  static parse(input: string): SemverVersion {
    const p = parseSemver(input);
    if (!p) throw new Error(`Invalid SemVer 2.0.0 version: "${input}"`);
    return new SemverVersion(p);
  }

  static tryParse(input: unknown): SemverVersion | null {
    const p = parseSemver(input);
    return p ? new SemverVersion(p) : null;
  }

  epoch(): string {
    return this.major > 0 ? String(this.major) : `0.${this.minor}`;
  }

  isPrerelease(): boolean {
    return this.prerelease.length > 0;
  }

  compareTo(other: string | SemverVersion): number {
    return compareSemver(this, other);
  }

  satisfies(range: string | SemverRange, opts?: { includePrerelease?: boolean }): boolean {
    return satisfiesSemver(this, typeof range === 'string' ? range : range.raw, opts);
  }

  matchesChannel(contractId: string): boolean {
    return contractVersionMatchesChannel(contractId, this);
  }

  toString(): string {
    return this.raw;
  }
}

export class SemverRange {
  readonly raw: string;

  private constructor(raw: string) {
    this.raw = raw;
    Object.freeze(this);
  }

  static parse(input: string): SemverRange {
    if (!isValidSemverRange(input)) throw new Error(`Invalid SemVer range: "${input}"`);
    return new SemverRange(input.trim());
  }

  static tryParse(input: unknown): SemverRange | null {
    return typeof input === 'string' && isValidSemverRange(input) ? new SemverRange(input.trim()) : null;
  }

  test(version: string | SemverVersion, opts?: { includePrerelease?: boolean }): boolean {
    return satisfiesSemver(version, this.raw, opts);
  }

  maxSatisfying(versions: ReadonlyArray<string | SemverVersion>, opts?: { includePrerelease?: boolean }): string | null {
    return maxSatisfying(versions, this.raw, opts);
  }

  toString(): string {
    return this.raw;
  }
}
