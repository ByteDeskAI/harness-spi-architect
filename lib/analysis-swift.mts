import { posix } from 'node:path';
import type { DependencyEdge, Reference } from './analysis-languages.mts';
import { goPackagePath } from './analysis-go.mts';
import type { Inventory, Source } from './analysis-scan.mts';
import { excludedPath } from './reviewed-source.mts';
import { parseSwiftManifest, type SwiftDependency, type SwiftManifest, type SwiftTarget } from './swift-manifest.mts';
import { swiftImports, swiftTokens } from './swift-syntax.mts';

export interface SwiftTargetInfo { readonly name: string; readonly path: string }
export interface SwiftFileInfo { readonly swiftTarget?: SwiftTargetInfo; readonly swiftPackage?: string }
type Destination =
  | { readonly kind: 'local'; readonly path: string }
  | { readonly kind: 'external' }
  | { readonly kind: 'unresolved'; readonly reason: NonNullable<DependencyEdge['resolutionReason']> };
interface Module {
  readonly target: SwiftTarget;
  readonly info: SwiftTargetInfo | undefined;
  readonly imports: Map<string, Destination>;
  destination: Destination;
}
interface PackageScope {
  readonly path: string;
  readonly manifest: SwiftManifest;
  readonly modules: Map<string, Module>;
  readonly dependencies: Map<string, Destination>;
  readonly products: Map<string, Destination>;
}

const external: Destination = { kind: 'external' };
const missing: Destination = { kind: 'unresolved', reason: 'missing' };
const unsupported: Destination = { kind: 'unresolved', reason: 'unsupported' };

// All destinations are keys in the admitted inventory. Never open a path from Swift code.
function destination(base: string, path: string, sibling: boolean, warnings: Set<string>): Destination {
  const key = posix.join(base, path).replace(/\/$/u, '');
  if (!path || path.length > 512 || /^(?:\/|~|[A-Za-z]:)|[\x00-\x1f\\]/u.test(path)
    || key === '..' || key.startsWith('../') || (sibling ? path.replace(/^(?:\.\.\/)+/u, '') : path).split('/').includes('..')) {
    warnings.add('Unsafe or escaping SwiftPM path limits analysis');
    return unsupported;
  }
  return excludedPath(key) ? { kind: 'unresolved', reason: 'excluded' } : { kind: 'local', path: key };
}

function targetDirectory(target: SwiftTarget): string {
  const parent = target.kind === 'testTarget' ? 'Tests' : target.kind === 'plugin' ? 'Plugins' : 'Sources';
  return target.path ?? parent + '/' + target.name;
}

function moduleName(name: string): string {
  return name.replace(/[^\p{L}\p{N}_]/gu, '_').replace(/^[0-9]/u, '_');
}

function reference(from: string, line: number, specifier: string, target: Destination, owner?: SwiftTargetInfo, swiftPackage?: string): Reference {
  const site = { from, line, ...(owner ? { swiftTarget: owner } : {}), ...(swiftPackage ? { swiftPackage } : {}) };
  const resolved: DependencyEdge = target.kind === 'local' ? { ...site, kind: 'local', specifier, to: target.path }
    : target.kind === 'external' ? { ...site, kind: 'external', to: specifier }
    : { ...site, kind: 'unresolved', to: specifier, specifier, resolutionReason: target.reason };
  return { line, specifier, call: false, resolved };
}

// A package's target names are visible only in its own scope. Establish ownership
// before resolving references, so traversal order cannot affect sibling packages.
export class SwiftPackages {
  readonly #scopes = new Map<string, PackageScope>();
  readonly #owners = new Map<string, Module>();
  readonly #declarations = new Map<string, Reference[]>();
  readonly #warnings: Set<string>;
  #diagnostics = 0;
  readonly #directories = new Map<string, Module>();

  constructor({ sources, skippedDirectories }: Inventory, warnings: Set<string>) {
    this.#warnings = warnings;
    const files = sources.filter(source => source.language === 'Swift');
    let remaining = 10_000;
    for (const file of files) {
      if (file.path !== file.swiftManifest) continue;
      const issues = new Set<string>();
      const manifest = parseSwiftManifest(swiftTokens(file.text, issues), issues);
      this.#report(file, issues);
      remaining -= manifest.packages.length + manifest.targets.length + manifest.products.length;
      for (const target of manifest.targets) remaining -= target.dependencies.length;
      for (const product of manifest.products) remaining -= product.targets.length;
      if (remaining < 0) {
        warnings.add('SwiftPM declaration limit reached');
        break;
      }
      this.#scopes.set(file.path, { path: file.path, manifest, modules: new Map(), dependencies: new Map(), products: new Map() });
    }
    for (const scope of this.#scopes.values()) this.#index(scope);
    if (!this.#scopes.size) return;
    for (const file of sources) {
      const go = goPackagePath(file.path);
      const colliding = go && this.#directories.get(go);
      if (colliding) {
        colliding.destination = unsupported;
        warnings.add('SwiftPM target shares its directory with a Go package');
      }
    }
    for (const path of skippedDirectories) {
      let dir = posix.dirname(path);
      while (!this.#directories.has(dir) && dir !== '.') dir = posix.dirname(dir);
      if (this.#directories.has(dir)) warnings.add('Skipped directory or link in a SwiftPM target limits analysis');
    }
    for (const file of files) {
      if (!file.swiftManifest || file.swiftManifest === file.path) continue;
      const scope = this.#scopes.get(file.swiftManifest);
      if (!scope) continue;
      let dir = posix.dirname(file.path);
      let owner: Module | undefined;
      for (;;) {
        const candidate = this.#directories.get(dir);
        if (candidate && scope.modules.get(moduleName(candidate.target.name)) === candidate) {
          if (owner) {
            warnings.add('Overlapping SwiftPM target paths limit module resolution');
            owner.destination = candidate.destination = unsupported;
            owner = undefined;
            break;
          }
          owner = candidate;
        }
        if (dir === '.') break;
        dir = posix.dirname(dir);
      }
      if (!owner) warnings.add('Swift source outside recognized SwiftPM targets limits module resolution');
      if (owner?.info && owner.destination !== unsupported) {
        owner.destination = { kind: 'local', path: owner.info.path };
        this.#owners.set(file.path, owner);
      }
    }
    for (const scope of this.#scopes.values()) this.#products(scope);
    for (const scope of this.#scopes.values()) this.#resolve(scope);
  }

  #report(file: Source, issues: ReadonlySet<string>): void {
    for (const issue of issues) {
      if (++this.#diagnostics <= 32) this.#warnings.add(file.path + ' — ' + issue);
      else this.#warnings.add('Additional Swift diagnostics omitted');
    }
  }

  #index(scope: PackageScope): void {
    const base = posix.dirname(scope.path);
    for (const target of scope.manifest.targets) {
      const name = moduleName(target.name);
      const directory = target.kind === 'binaryTarget' || target.kind === 'systemLibrary' ? unsupported
        : destination(base, targetDirectory(target), false, this.#warnings);
      const info = directory.kind === 'local' ? { name: target.name, path: directory.path } : undefined;
      const item: Module = { target, info, imports: new Map(), destination: info ? missing : directory };
      const previous = scope.modules.get(name);
      const shared = info && this.#directories.get(info.path);
      if (previous || shared) {
        this.#warnings.add('Ambiguous SwiftPM module name or target directory');
        item.destination = unsupported;
        if (previous) previous.destination = unsupported;
        if (shared) shared.destination = unsupported;
      }
      scope.modules.set(name, item);
      if (info) this.#directories.set(info.path, item);
    }
    for (const pkg of scope.manifest.packages) {
      const id = pkg.name.toLowerCase();
      // Preserve distinct remote identities even if two packages export the same module.
      let target: Destination = pkg.path === undefined ? { kind: 'external' } : destination(base, pkg.path, true, this.#warnings);
      if (target.kind === 'local') {
        const path = posix.join(target.path, 'Package.swift');
        target = this.#scopes.has(path) && path !== scope.path ? { kind: 'local', path } : missing;
      }
      scope.dependencies.set(id, scope.dependencies.has(id) ? unsupported : target);
    }
  }

  #namedTarget(scope: PackageScope, name: string): Destination | undefined {
    const local = scope.modules.get(moduleName(name));
    return local?.target.name === name ? local.destination : undefined;
  }

  #products(scope: PackageScope): void {
    for (const product of scope.manifest.products) {
      const targets = product.targets.map(name => this.#namedTarget(scope, name) ?? missing);
      const duplicate = scope.products.has(product.name);
      if (duplicate || targets.some(target => target.kind !== 'local')) {
        this.#warnings.add('Ambiguous or unresolved SwiftPM product declaration');
      }
      scope.products.set(product.name, !duplicate && targets.length === 1 ? targets[0] ?? missing : unsupported);
    }
  }

  #dependency(scope: PackageScope, dep: SwiftDependency): Destination {
    if (dep.kind !== 'product') {
      const local = this.#namedTarget(scope, dep.name);
      if (local || dep.kind === 'target') return local ?? missing;
    }
    if (!dep.package) {
      // Unqualified dependencies need one provable provider. A remote package
      // has no inspected product list and cannot establish uniqueness.
      let match: Destination | undefined;
      for (const pkg of scope.dependencies.values()) {
        if (pkg.kind !== 'local') return missing;
        const product = this.#scopes.get(pkg.path)?.products.get(dep.name);
        if (!product) continue;
        if (match) return unsupported;
        match = product;
      }
      return match ?? missing;
    }
    const pkg = scope.dependencies.get(dep.package.toLowerCase());
    if (pkg?.kind !== 'local') return pkg ?? missing;
    return this.#scopes.get(pkg.path)?.products.get(dep.name) ?? missing;
  }

  #resolve(scope: PackageScope): void {
    const declarations: Reference[] = [];
    this.#declarations.set(scope.path, declarations);
    for (const pkg of scope.manifest.packages) {
      declarations.push(reference(scope.path, pkg.line, pkg.name, scope.dependencies.get(pkg.name.toLowerCase()) ?? missing));
    }
    for (const target of scope.manifest.targets) {
      const owner = scope.modules.get(moduleName(target.name));
      if (owner?.destination.kind !== 'local') this.#warnings.add('SwiftPM target has no unambiguous Swift source directory');
      for (const dep of target.dependencies) {
        const resolved = this.#dependency(scope, dep);
        declarations.push(reference(scope.path, dep.line, dep.name, resolved, owner?.info, dep.package));
        const imported = resolved.kind === 'local' ? this.#directories.get(resolved.path)?.target.name : dep.name;
        if (!imported || !owner) continue;
        const name = moduleName(imported);
        const previous = owner.imports.get(name) ?? scope.modules.get(name)?.destination;
        if (previous === unsupported || (previous && previous !== resolved && previous.kind !== 'unresolved' && resolved.kind !== 'unresolved')) {
          this.#warnings.add('Ambiguous SwiftPM dependency and module name');
          owner.imports.set(name, unsupported);
        } else owner.imports.set(name, resolved);
      }
    }
  }

  info(file: Source): SwiftFileInfo {
    const swiftPackage = this.#scopes.get(file.path)?.manifest.name;
    const owner = this.#owners.get(file.path);
    const swiftTarget = owner?.destination.kind === 'local' ? owner.info : undefined;
    return { ...(swiftPackage ? { swiftPackage } : {}), ...(swiftTarget ? { swiftTarget } : {}) };
  }

  *references(file: Source): Generator<Reference> {
    const scope = file.swiftManifest && file.path !== file.swiftManifest ? this.#scopes.get(file.swiftManifest) : undefined;
    const owner = this.#owners.get(file.path);
    const issues = new Set<string>();
    const { swiftTarget } = this.info(file);
    for (const ref of swiftImports(swiftTokens(file.text, issues), issues)) {
      const local = scope?.modules.get(ref.specifier)?.destination;
      const declared = owner?.imports.get(ref.specifier);
      const resolved = declared === unsupported ? unsupported : local ?? declared ?? external;
      yield reference(file.path, ref.line, ref.specifier, resolved, swiftTarget);
    }
    this.#report(file, issues);
    yield* this.#declarations.get(file.path) ?? [];
  }
}
