import { isValidContractId, isValidProviderId } from '../runtime/lib/paths.mts';
import { isValidSemver, isValidSemverRange } from '../runtime/lib/semver.mts';
import { fields, parse, word, type Fields } from './workspace.mts';

export interface Offer {
  readonly id: string | null;
  readonly contract: string;
  readonly contractVersion: string | null;
  readonly enabled: boolean;
  readonly features?: readonly string[];
  readonly transports?: readonly string[];
  readonly line: number;
}
export interface Demand {
  readonly contract: string;
  readonly contractRange: string | null;
  readonly required: boolean | null;
  readonly requiredFeatures?: readonly string[];
  readonly line: number;
}
export interface Declarations {
  readonly manifest: 'present' | 'absent';
  readonly provides: readonly Offer[];
  readonly consumes: readonly Demand[];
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

function labels(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error('Expected up to 64 identifiers');
  return value.map((item: unknown) => word(item, /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/u, 'identifier'));
}

interface Locations { readonly provides: number[]; readonly consumes: number[] }

// Read positions only after JSON validation. Match direct contract keys in the two root arrays,
// ignoring quoted examples, unrelated objects and nested provider configuration.
function locations(text: string): Locations {
  const result: Locations = { provides: [], consumes: [] };
  let section: number[] | undefined;
  let depth = 0;
  let line = 1;
  let literal = '';
  let keyLine = 1;
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:]|\r\n?|\n/gu)) {
    if (token === '\n' || token.startsWith('\r')) line++;
    else if (token === '{' || token === '[') {
      if (depth === 2 && token === '{') section?.push(0);
      depth++;
    } else if (token === '}' || token === ']') depth--;
    else if (token === ':') {
      if (depth !== 1 && depth !== 3) continue;
      const key: unknown = JSON.parse(literal);
      if (depth === 1) {
        section = key === 'provides' || key === 'consumes' ? result[key] : undefined;
        if (section) section.length = 0;
      } else if (section && key === 'contract') section[section.length - 1] = keyLine;
    } else {
      literal = token;
      keyLine = line;
    }
  }
  return result;
}

/** Project only declaration metadata. Never report launch arguments, credentials or raw parse errors. */
export function parseDeclarations(text: string | undefined): Declarations {
  if (text === undefined) return { manifest: 'absent', provides: [], consumes: [] };
  try {
    const raw = parse(text);
    const offers = entries(raw.provides);
    const demands = entries(raw.consumes);
    const lines = locations(text);
    const provides = offers.map((item, index): Offer => {
      const line = lines.provides[index];
      if (!line || (item.id !== undefined && !isValidProviderId(item.id))) throw new Error();
      const version = item.contractVersion;
      if (version !== undefined && (typeof version !== 'string' || version.length > 100 || !isValidSemver(version))) throw new Error();
      if (item.enabled !== undefined && typeof item.enabled !== 'boolean') throw new Error();
      return {
        id: item.id ?? null, contract: contract(item.contract), contractVersion: version ?? null,
        enabled: item.enabled !== false, line,
        ...(item.features !== undefined ? { features: labels(item.features) } : {}),
        ...(item.transports !== undefined ? { transports: labels(item.transports) } : {}),
      };
    });
    const consumes = demands.map((item, index): Demand => {
      const line = lines.consumes[index];
      const range = item.contractRange;
      if (!line || (range !== undefined && (typeof range !== 'string' || !range.trim() || range.length > 160 || !isValidSemverRange(range)))) throw new Error();
      if (item.required !== undefined && typeof item.required !== 'boolean') throw new Error();
      return {
        contract: contract(item.contract), contractRange: range ?? null, required: item.required ?? null, line,
        ...(item.requiredFeatures !== undefined ? { requiredFeatures: labels(item.requiredFeatures) } : {}),
      };
    });
    return { manifest: 'present', provides, consumes };
  } catch {
    throw new Error('Invalid or oversized contract declarations');
  }
}
