import { posix } from 'node:path';
import { CONTRACTS } from '../runtime/catalog/src/contracts.mts';
import type { Evidence } from './analysis.mts';
import { productionFile } from './analysis-rank.mts';
import type { Declarations } from './declarations.mts';

export interface ContractSite extends Evidence {
  readonly contract: string;
  readonly kind: 'identifier' | 'provider' | 'consumer' | 'registration' | 'event' | 'test';
}

interface Binding {
  readonly directory: string;
  readonly pkg: string;
  readonly contract: string;
}
type Reference = {
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly pkg: string;
} & (
  | { readonly kind: 'provider'; readonly spiImport: string }
  | { readonly kind: 'consumer'; readonly operation?: string }
  | { readonly kind: 'test' }
);

interface Invocation {
  readonly start: number;
  readonly plan: Plan | undefined;
  argument: number;
  name?: string;
  line?: number;
}

interface Plan {
  readonly start: number;
  readonly variable: string;
  readonly receiver: string | undefined;
  contract: string | undefined;
  braces: number;
}

type Sites = Map<string, ContractSite[]>;
type Owners = Map<string, string | null>;

function reserve(owners: Owners, label: string, contract: string): void {
  if (!owners.has(label)) owners.set(label, contract);
  else if (owners.get(label) !== contract) owners.set(label, null);
}

const registration = /(?<![\w$.])(?<!\.\s*)(?:spi\.RegisterOp\s*\(\s*[\w.]+\s*,|registerOperation\s*\()\s*(["'])([\w.-]+)\1\s*,/gu;
const provider = /(?<![\w$.])(?<!\.\s*)spi\.NewProviderServer\s*\(\s*(?:spi\.([A-Z]\w{0,99})|(["'])([\w@./-]+)\2)\s*,/u;
const singleton = /(?<![\w$.])(?<!\.\s*)InvokeSingleton\[[\w.*,\s]{1,240}\]\s*\(/u;
const resolved = /^\s*(?:return\s+|\w[\w,\s]{0,119}:?=\s*)?invokeResolved\[[\w.*,\s]{1,240}\]\s*\(/u;
const planDeclaration = /^\s*([A-Za-z_]\w{0,99})\s*:=\s*(?:([\w.]{1,200})\.ResolveCandidates\s*\(\s*([A-Z]\w{0,99})\s*,\s*|ResolutionPlan\s*\{)/u;
const literal = /(["'])([\w@./-]{1,200})\1/gu;
const imported = /\b(?:from|import)\s*$|\b(?:import|require)\s*\(\s*$/u;

/** Static samples from sanitized source lines. A match never establishes a live binding. */
export class ContractEvidence {
  readonly #declared = new Set<string>();
  readonly #provided = new Set<string>();
  readonly #consumed = new Set<string>();
  readonly #operations: Owners = new Map();
  readonly #events: Owners = new Map();
  readonly #samples: Sites = new Map();
  readonly #limit: number;
  readonly #bindings = new Map<string, Binding | null>();
  readonly #references: Reference[] = [];
  #file = '';
  #pkg = '';
  #spiImport: string | undefined;
  #constBlock = false;
  #depth = 0;
  #previousLine = 0;
  #plan: Plan | undefined;
  #invoking: Invocation | undefined;

  constructor(declarations: Declarations | null) {
    for (const offer of declarations?.provides ?? []) {
      this.#declared.add(offer.contract);
      this.#provided.add(offer.contract);
    }
    for (const demand of declarations?.consumes ?? []) {
      this.#declared.add(demand.contract);
      this.#consumed.add(demand.contract);
    }
    // Each of the six kinds gets up to twelve samples per channel, at most 768 in total.
    this.#limit = Math.min(12, Math.floor(128 / Math.max(1, this.#declared.size)));
    for (const spec of CONTRACTS) {
      if (!this.#declared.has(spec.id)) continue;
      if (this.#provided.has(spec.id)) {
        for (const op of Object.keys(spec.operations)) reserve(this.#operations, op, spec.id);
      }
      for (const event of spec.events ?? []) reserve(this.#events, event.type, spec.id);
    }
  }

  #add(groups: Sites, site: ContractSite): void {
    const key = site.contract + ':' + site.kind;
    const bucket = groups.get(key) ?? [];
    if (bucket.length >= this.#limit) return;
    if (bucket.some(s => s.file === site.file && s.line === site.line && s.symbol === site.symbol)) return;
    bucket.push(site);
    groups.set(key, bucket);
  }

  observe(file: string, line: string, number: number): void {
    if (!this.#declared.size || line.length > 4096 || /^\s*(?:\/\/|\/\*|#)/u.test(line)) return;
    const test = !productionFile(file);
    const server = provider.exec(line);
    if (file.endsWith('.go')) this.#go(file, line, number, server?.[1], test);
    for (const match of line.matchAll(literal)) {
      const symbol = match[2];
      if (!symbol || imported.test(line.slice(0, match.index))) continue;
      const channel = this.#declared.has(symbol);
      const contract = channel ? symbol : this.#events.get(symbol);
      if (!contract) continue;
      const kind = test ? 'test' : !channel ? 'event'
        : server?.[3] === symbol && this.#provided.has(symbol) ? 'provider' : 'identifier';
      this.#add(this.#samples, { file, line: number, contract, kind, symbol });
    }
    for (const match of line.matchAll(registration)) {
      const symbol = match[2];
      const contract = symbol && this.#operations.get(symbol);
      if (contract && symbol) this.#add(this.#samples, {
        file, line: number, contract, kind: test ? 'test' : 'registration', symbol,
      });
    }
  }

  // Resolve only unambiguous package constants. Tests may precede their definitions in scan order.
  #go(file: string, line: string, number: number, server: string | undefined, test: boolean): void {
    if (file !== this.#file) {
      this.#file = file;
      this.#pkg = '';
      this.#spiImport = undefined;
      this.#constBlock = false;
      this.#depth = 0;
      this.#plan = undefined;
      this.#invoking = undefined;
    }
    const pkg = /^\s*package\s+(\w+)/u.exec(line)?.[1];
    if (pkg) this.#pkg = pkg;
    if (!this.#pkg) return;
    if (!this.#depth && !test) {
      const path = /^\s*(?:import\s+)?"([\w.-]+(?:\/[\w.-]+)*\/spi)"\s*$/u.exec(line)?.[1];
      if (path) this.#spiImport = path;
      if (/^\s*const\s*\(/u.test(line)) this.#constBlock = true;
      if (/^\s*\)/u.test(line)) this.#constBlock = false;
      const match = /^\s*(const\s+)?([A-Z]\w{0,99})(?:\s+string)?\s*=\s*"([\w@./-]+)"\s*;?\s*$/u.exec(line);
      const name = match?.[2];
      const contract = match?.[3];
      if (name && contract && (match?.[1] || this.#constBlock)) {
        if (this.#bindings.has(name)) this.#bindings.set(name, null);
        else if (this.#declared.has(contract) && this.#bindings.size < 512) {
          this.#bindings.set(name, { directory: posix.dirname(file), pkg: this.#pkg, contract });
        }
      }
    }
    for (const brace of line.matchAll(/[{}]/gu)) this.#depth += brace[0] === '{' ? 1 : -1;
    if (this.#references.length >= 1024) return;
    if (server && this.#spiImport && !test) {
      this.#references.push({ file, line: number, name: server, pkg: this.#pkg, kind: 'provider', spiImport: this.#spiImport });
    } else if (!test && this.#consumed.size) {
      // A skipped source line could have reassigned a local or changed scopes.
      if (number !== this.#previousLine + 1) {
        this.#plan = undefined;
        if (this.#invoking?.plan) this.#invoking = undefined;
      }
      this.#previousLine = number;
      const name = /\b\w+\.ResolveCandidates\s*\(\s*([A-Z]\w{0,99})\s*,/u.exec(line)?.[1];
      const plan = this.#readPlan(line, number);
      if (name) {
        this.#invoking = undefined;
        this.#references.push({ file, line: number, name, pkg: this.#pkg, kind: 'consumer' });
      } else this.#invocation(line, number, plan);
    } else if (test && file.endsWith('_test.go')) {
      for (const match of line.matchAll(/\[\s*([A-Z]\w{0,99})\s*\]/gu)) {
        if (this.#references.length >= 1024) break;
        if (match[1]) this.#references.push({ file, line: number, name: match[1], pkg: this.#pkg, kind: 'test' });
      }
    }
  }

  // Track a short declaration only until the next statement. Keep identifiers
  // and brace depth, never the selection options or provider arguments.
  #readPlan(line: string, number: number): Plan | undefined {
    let plan = this.#plan;
    this.#plan = undefined;
    if (plan && number > plan.start + 8) plan = undefined;
    const declaration = planDeclaration.exec(line);
    if (declaration?.[1]) {
      line = line.slice(declaration[0].length);
      const receiver = declaration[2];
      plan = { start: number, variable: declaration[1], receiver, contract: declaration[3], braces: 1 };
      if (receiver) {
        if (/^[\w.]+\s*\)\s*$/u.test(line)) {
          plan.braces = 0;
          this.#plan = plan;
          return;
        }
        const options = /^ResolveOptions\s*\{/u.exec(line);
        if (!options) return;
        line = line.slice(options[0].length);
      }
    } else if (!plan) return;
    else if (!plan.braces && line.trim()) return plan;

    if (!plan.contract && line.trim()) {
      // Only the first, top-level field of a literal may supply the contract.
      const contract = /^\s*Contract\s*:\s*([A-Z]\w{0,99})\s*[,}]/u.exec(line)?.[1];
      if (!contract) return;
      plan.contract = contract;
    }
    for (const brace of line.matchAll(/[{}]/gu)) {
      plan.braces += brace[0] === '{' ? 1 : -1;
      if (plan.braces === 0 && line.slice(brace.index + 1).trim() !== (plan.receiver ? ')' : '')) return;
    }
    this.#plan = plan;
    return undefined;
  }

  // Read only simple context and receiver expressions, a constant or plan, and a literal operation.
  // Drop ambiguous calls rather than carrying argument text across source lines.
  #invocation(line: string, number: number, plan: Plan | undefined): void {
    const bound = plan && resolved.exec(line);
    const head = bound ?? singleton.exec(line);
    if (head) this.#invoking = { start: number, argument: 0, plan: bound ? plan : undefined };
    const call = this.#invoking;
    if (!call) return;
    this.#invoking = undefined;
    if (number > call.start + 8) return;
    const rest = head ? line.slice(head.index + head[0].length) : line;
    for (const part of rest.split(',', 4)) {
      const arg = part.trim();
      if (!arg) break;
      if (call.argument < 2) {
        if (!/^\w+(?:\.\w+)*$/u.test(arg)) return;
        if (call.argument === 1 && call.plan?.receiver && arg !== call.plan.receiver) return;
      } else if (call.argument === 2) {
        if (call.plan ? arg !== call.plan.variable : !/^[A-Z]\w{0,99}$/u.test(arg)) return;
        const target = call.plan ? call.plan.contract : arg;
        if (!target) return;
        call.name = target;
        call.line = number;
      } else {
        const operation = /^"([\w.-]{1,100})"$/u.exec(arg)?.[1];
        if (operation && call.name && call.line) this.#references.push({
          file: this.#file, pkg: this.#pkg, kind: 'consumer', name: call.name, line: call.plan ? number : call.line, operation,
        });
        return;
      }
      call.argument++;
    }
    this.#invoking = call;
  }

  list(): readonly ContractSite[] {
    const linked: Sites = new Map();
    for (const ref of this.#references) {
      const binding = this.#bindings.get(ref.name);
      if (!binding) continue;
      const { contract, pkg, directory } = binding;
      if (ref.kind === 'provider') {
        if (pkg !== 'spi' || !this.#provided.has(contract) || !ref.spiImport.endsWith('/' + directory)) continue;
      } else if (pkg !== ref.pkg || directory !== posix.dirname(ref.file)) continue;
      let symbol = contract;
      if (ref.kind === 'consumer') {
        if (!this.#consumed.has(contract)) continue;
        if (ref.operation) {
          const spec = CONTRACTS.find(item => item.id === contract);
          if (!spec || !Object.hasOwn(spec.operations, ref.operation)) continue;
          symbol = ref.operation;
        }
      }
      this.#add(linked, { file: ref.file, line: ref.line, kind: ref.kind, contract, symbol });
    }
    const groups = new Map(this.#samples);
    for (const [key, references] of linked) {
      // Keep room for package-level tests even if earlier literal examples filled the bucket.
      const direct = groups.get(key) ?? [];
      const keep = Math.max(this.#limit - references.length, Math.floor(this.#limit / 2));
      groups.set(key, [...direct.slice(0, keep), ...references].slice(0, this.#limit));
    }
    return [...groups.values()].flat();
  }
}
