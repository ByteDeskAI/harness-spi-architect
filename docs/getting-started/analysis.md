---
type: Guide
title: Map a codebase and check its boundaries
description: Trace imports to source locations, rank contract candidates, read dependency diagrams and check forbidden imports.
status: stable
tags: [architecture, analysis, contracts, governance]
generated:
  by: process:harness-spi-architect
  at: "2026-12-17T15:15:00Z"
stale_after: "2027-06-17T15:15:00Z"
---

Suppose a checkout service imports a pricing adapter directly. You want to replace pricing without editing every caller. Start with the import graph, confirm the call sites and then choose a contract.

After [installation](installation.md), ask the harness to run `architect_analyze` and `architect_map` in the project. For a local checkout with Node.js 22.18 or later, run the following commands from the plugin root. Replace `.` with the project directory you want to inspect.

```sh
node scripts/architect.mts analyze --root .
node scripts/architect.mts map --root .
```

The scanner reads source locally. It does not execute application code, install dependencies or send code to a registry. Its output includes paths, module names and symbols. Review those details before sharing a report with another party.

## Follow the evidence

Consider this line at the top of `src/core/checkout.ts` in a project that contains `src/adapters/pricing.ts`.

```ts
import { quote } from '../adapters/pricing.js';
```

The scanner resolves the JavaScript extension to the TypeScript source when there is no matching JavaScript file. Look for this entry in the dependency edges.

```json
{
  "from": "src/core/checkout.ts",
  "to": "src/adapters/pricing.ts",
  "line": 1,
  "kind": "local"
}
```

| Finding | How to use it |
| --- | --- |
| Files and frameworks | Identify likely entry points and the languages that need adapters. |
| Local edge | Open the reported file and line. Check the function signature, side effects and error handling. |
| External edge | Inspect the import. A package name can also be a project alias the scanner could not resolve. |
| Unresolved edge | Check the target path, module boundary and scan exclusions before relying on a rule that matches the target. |
| Cycle | Review the group of mutually reachable modules. Break the dependency at a stable interface. The list order does not describe a call sequence. |
| Integration | Confirm a likely boundary such as HTTP, database access or process execution. An import alone cannot establish runtime behavior. |

The dependency diagram shows up to 80 distinct edges, prioritizing cycle paths and local application imports. Solid arrows indicate resolved local imports. Dashed arrows indicate external or unresolved imports. The context diagram groups integrations around the application. Use the edge list for the complete set of reported dependencies.

In Studio, open Review to inspect each cycle. The `cycleReviews` field shows whether the group still contains a cycle after removing literal JavaScript and TypeScript `import()` calls and explicit TypeScript `import type` or `export type` declarations. These edges carry `dynamic` or `typeOnly` markers in the map. Governance still checks both kinds. A group can contain both static and dynamic loops. Inspect conditional calls and mixed declarations manually before predicting runtime behavior.

## Trace a JavaScript package

For JavaScript and TypeScript self references, Architect uses the nearest `package.json` and looks up literal package exports. A resolved edge retains the original `specifier` and points to an inventoried file. Either target spelling works in governance. The scanner supports direct strings and common `import`, `require`, `types`, `node` and `default` conditions. Check wildcard exports, arrays and custom conditions manually. The scanner never opens paths supplied by an export.

Starting in 0.3.1, Architect also marks simple inline TypeScript type aliases and generic arguments such as `loader<typeof import("./module")>()` as type-only. The expression `const value = typeof import("./module")` still loads the module. Check nested types and multiline expressions manually.

The scanner strips the recognized asset flags `?url`, `?url&inline`, `?url&no-inline` and `?raw` from literal text, image, web font, CSS and JSON imports. Use the path without the query in a governance rule. Other query strings are omitted. External assets remain package references. For a relative asset, Architect checks the exact file path and marks the local edge `targetOnly: "asset"`. A missing `theme.css` cannot resolve to `theme.css.ts`. Assets do not enter the source graph. Package and capability manifests retain their separate, bounded metadata checks.

Framework detection includes React and Preact. Integration evidence includes scoped NATS imports, browser event streams, WebSockets and language-specific filesystem operations. A generic JavaScript method named `open` cannot establish file access.

## Trace a Swift package

Swift analysis starts in **Architect 0.6.0**. Check the installed plugin version or the MCP initialization result in `serverInfo.version`. To verify support in a workspace, look for `Swift` in `languages` and confirm the expected `.swift` paths in `files`. A scanned `Package.swift` counts once and can carry a `swiftPackage` name. Check for implementation files as well. An older scanner can report empty results without a warning.

Scan from a directory containing the package and its local dependencies. Architect reads source text only. It never evaluates the manifest, invokes Swift, builds targets or fetches dependencies. A standalone Swift file still contributes imports. Without a package scope, those modules appear as external names.

Suppose the manifest declares a target named `Orders` with a dependency on `Pricing`. A file at `Sources/Orders/Checkout.swift` begins with the following line.

```swift
@preconcurrency import struct Pricing.Quote
```

If the inventory includes Swift source for the `Pricing` target, the import contributes this edge.

```json
{
  "from": "Sources/Orders/Checkout.swift",
  "line": 1,
  "swiftTarget": { "name": "Orders", "path": "Sources/Orders" },
  "kind": "local",
  "specifier": "Pricing",
  "to": "Sources/Pricing"
}
```

The manifest declaration also contributes an edge with its own file and line. Maps and cycle checks group both by target directory. In Studio, select the target to see its members and dependencies. For governance, match `from` against the evidence file, target name or directory. Match `to` against the import name, target name or directory. A rule from `Orders` to `Pricing` finds both sites. A rule from `Sources/Orders/Checkout.swift` finds only the source import.

| Evidence | How Architect interprets it |
| --- | --- |
| Swift imports | Reads module roots from plain, attributed, access-qualified and scoped imports. Includes every conditional branch. A cycle can combine branches that never run together. |
| SwiftPM targets | Uses the nearest `Package.swift`. Matches literal target, executable, test, macro and plugin declarations to inventoried Swift files under `Sources/<name>`, `Tests/<name>`, `Plugins/<name>` or a literal target path. |
| Target dependencies | Resolves string, `.byName` and `.target` entries against exact local target names. An unqualified product can also resolve when every package dependency is local and exactly one declares the product. Unmatched names remain unresolved. |
| Package dependencies | Keeps the declared name, registry ID or repository basename. Local package paths must lead to an inventoried manifest inside the scan root. Remote declarations stay external. |
| Product dependencies | An explicit `.product` edge retains the package identity in `swiftPackage`, which governance can also match. A local product needs one unambiguous target. External modules and products are references by name, with no check that they are installed. |

Review `warnings`, `unresolved` and `truncated` before relying on the diagram. Computed declarations, manifest mutations, version-specific manifests, source lists or exclusions, aliases, binary and system targets, and missing or ambiguous local targets can prevent a complete scan. Warnings preserve the evidence that was available. Check generated code, build settings, custom operators and compiler-specific syntax separately. Architect does not emulate the compiler or establish which configuration is active.

## Trace a Go import

Go package resolution requires Architect 0.1.2 or later. Earlier versions show imports from the same module as external dependencies.

Scan from a directory that includes the project's `go.mod`. Architect reads the nearest module declaration for each Go file. For example, suppose `go.mod` declares `module example.org/app` and `cmd/main.go` imports `example.org/app/internal/store`. If the scanner finds a package there, the import produces one edge even when several files implement the package.

```json
{
  "from": "cmd/main.go",
  "line": 4,
  "to": "internal/store",
  "kind": "local",
  "specifier": "example.org/app/internal/store"
}
```

Select `internal/store` in Studio to inspect its source files, imports and callers. A package at the scan root uses `.`. The graph groups imports by package directory when finding cycles and counting callers for package recommendations. Test files and files whose names start with `_` or `.` retain their own evidence and governance checks. They do not establish a package or contribute to its cycles.

Governance rules can target the directory or the full import path. For example, `internal/store/**` and `example.org/app/internal/store/**` both match the package and its subpackages. Use the full import path to distinguish a local package such as `example.org/app/log` from the standard library's `log`.

Nested modules have their own scope. Imports outside the enclosing module, including standard library names, remain external. An in-module import with no eligible source files is unresolved. Check for ignored paths, excluded filenames or a nested module. These gaps, invalid or skipped module declarations, and unsupported import syntax such as escaped literals flag the scan as incomplete and prevent a passing governance result.

This static scan does not run Go, evaluate build constraints, follow `replace` directives or interpret `go.work`. Without an enclosing `go.mod` in the scan, Go imports are reported by name.

## Choose the first contract

For Go consumers, look for a contract lookup and its individual operations in `contractSites`. Architect recognizes a local plan created by `ResolveCandidates` or by a `ResolutionPlan` literal whose first field is `Contract`. A following `invokeResolved` call must use that plan and name a literal operation declared by the contract. The scanner deliberately skips ambiguous assignments and indirect calls. Verify the selected provider with a runtime test.

Inspect the root `capabilities.json` declarations first. The `analyze`, `assess` and `design` reports show the declared offers and demands, with line numbers. The highest-ranked suggestions appear in Studio. Scores order the review. They cannot establish safety, conformance or runtime availability.

| Action | Interpretation |
| --- | --- |
| `reuse` | An enabled offer declares a version consistent with its channel, covers requested version ranges and lists the required features from the pinned catalog and local demands. Confirm the implementation and transport before relying on it. |
| `review` | Check a declaration, an existing catalog contract, or a shared implementation. A missing version, disabled provider or feature gap needs attention. |
| `propose` | Review a possible integration boundary against existing adapters and project-specific contracts. |

The scanner groups multiple declarations of the same contract into one recommendation. A declared `agent-messaging@1` takes precedence over a generic delivery port. A declared `policy-guard@1` replaces the duplicate policy suggestion. For modules, the score weights cycles, distinct callers, the spread of callers across directories and evidence of network, process or file access. Test and fixture paths stay available in the graph and governance but do not raise production rankings. The list contains at most 50 candidates, each with source evidence.

- A `local/` candidate is a proposed application contract. Validate the operation name and expected inputs, outputs and failure behavior with the owning team.
- A `policy-guard@1` suggestion points to a potential file write, command or network decision. Review whether that operation needs enforcement.
- A missing recommendation does not clear a module for unrestricted use. Check dynamically chosen providers, runtime configuration and unrecognized syntax manually.

For a worked example, use the bundled quote service. On a clean checkout the scanner finds the import from `checkout.mts` to `legacy.mts` on line 1. The draft `local/module-legacy@1` names a file. The example plan gives the contract a domain name, `local/pricing@1`, and uses the same `quote` operation for the baseline and replacement. Inspect the plan’s proposed consumer edit before applying it.

```sh
node scripts/architect.mts analyze --root examples/quote
node scripts/architect.mts plan --input examples/quote/plan.json --root examples/quote
```

Try the [boundary lab](https://harness-spi-architect.helms.ai/boundaries) to compare internal dispatch with a host-supplied isolated transport. The lab uses simulated data.

## Trace a declaration to code

Open Contracts in Studio and expand Source evidence for a declared channel. In `analyze`, `assess` and the assessment in `design`, use `contractSites` to find matching identifiers, provider construction, operation registrations, consumer calls, event literals and test references. Review a provider and one of its handlers together. Confirm that the consumer requests the same operation and that a test covers its failure behavior.

The scanner samples up to 12 locations per channel and kind, with at most 768 locations overall. It recognizes selected literal registrations and events that map uniquely to a declared channel in the pinned catalog. Go evidence can also use unambiguous package constants, with up to 512 names and 1,024 references. Indirect or aliased calls may be absent. A test reference cannot establish conformance. An event literal may only be a hint to retrieve data.

Open Boundaries to inspect `processCalls`. These are possible Node process launches such as `spawnSync` and Go calls such as `exec.CommandContext`. The scanner records the function label and location only. Confirm the target, identity, fallback behavior and permissions at the call site. A matching function name alone cannot prove that a process ran.

## Prevent direct imports from returning

After introducing a port, use `architect_govern` with a rule that forbids direct imports from core code into concrete adapters. The same check is available from a POSIX shell.

```sh
node scripts/architect.mts govern --root . --json '{"rules":[{"from":"src/core/**","to":"src/adapters/**"}]}'
```

Rules match direct edges using project-relative paths with forward slashes. A single asterisk matches within a path segment. Two asterisks can span directories. An external package rule can use a target such as `node:fs`. Add a `reason` string to explain the replacement path. Check both `violations` and `truncated` before accepting a result. The gate fails on any matching edge or an incomplete scan. It cannot block a live process.

## Know the coverage

The scanner recognizes common literal imports in JavaScript, TypeScript, Python, Go, Swift, Rust, Java, Kotlin and C#. It resolves relative JS and TS imports, Python modules, Go packages in the same module and straightforward Java, Kotlin and Rust paths. C# references are reported by name. Computed imports, aliases, generated code and indirect calls can be missed.

An empty inventory or a scan containing only Swift package manifests sets `truncated` and fails governance. Check the root, file list and ignore patterns. SwiftPM build and workspace state under `.build` and `.swiftpm` stays outside the inventory.

The scanner skips symlinks, multiply linked files, common build and dependency directories, `.harness-spi`, binary files and common secret filenames. It reads a restricted set of path patterns from nested `.gitignore`, `.ignore` and `.harness-spiignore` files. Use simple globs and negation. Unsupported or unreadable rules cause the affected subtree to be skipped with a warning. Explicitly exclude sensitive source directories. Filename checks cannot identify every secret.

The `targetOnly` totals count import sites. Studio lists these matches under dependency review. A protected local edge confirms a destination from filesystem metadata. Architect can check explicit relative JavaScript and TypeScript filenames, a direct child of a vendor directory and same-module Go packages in directories named for secrets or credentials. A Go package requires a regular, singly linked, non-test Go file. A nested module or an ignore file inside such a directory prevents the match.

By default, Architect leaves protected files unopened. You can enforce a direct rule against a normalized destination, including the full Go import name. An import to a protected file with no reviewed source keeps `truncated` true because dependencies leaving that file are unknown. Path-only destinations do not count as analyzed source files or earn contract recommendations. Verified assets alone do not block a passing gate.

The `unresolved` counts group unverified imports by `resolutionReason`. An `excluded` path matches a protected name with no eligible match. An `unsupported` target can be a type declaration or an unsupported package export. A `missing` target has no match in the admitted inventory and may be ignored. Check exclusions, missing files, unsupported package exports and unreadable manifests before relying on the graph.

| Scan limit | Maximum |
| --- | --- |
| Source files | 2,000 |
| Individual source file, `go.mod`, `package.json` or root `capabilities.json` | 384 KiB |
| Total source and manifest text | 12 MiB |
| Directory entries | 25,000 |
| Nested directories | 20 levels |
| Source line length outside Swift | 4,096 characters |
| Swift tokens per file | 65,536 |
| Swift interpolation and manifest delimiter nesting | 32 and 64 levels respectively |
| SwiftPM declarations and dependency entries across the workspace | 10,000 |
| Detailed Swift syntax warnings | 32 |
| Source references | 10,000 |

If a limit affects the result, inspect the warnings and run again with a narrower root. Adjust path rules to match that root. See the [overview](overview.md) for the rest of the migration workflow.

## Review protected source imports

For a relative JavaScript import, approve the actual source path. If `./check-secrets.mjs` refers to `check-secrets.mts`, approve the `.mts` file. Architect also maps `.cjs` to `.cts`, `.js` to `.ts` and `.jsx` to `.tsx`. An existing JavaScript target takes precedence and requires its own approval if protected.

A file such as `lib/secrets.mjs` may contain application code for handling credentials. Check that the file holds source code safe to analyze. Obtain its SHA-256 digest from a trusted, reviewed revision. Pass that digest and the exact path relative to the workspace root using `--reviewed-source`. Repeat the flag for each approved file, including every eligible Go file in a protected package and its tests. Keep the approved values outside the scanned repository.

For example, set `REVIEWED_SHA256` to the approved lowercase hexadecimal digest of `lib/secrets.mjs` before running the following check. This rule detects a direct dependency from that file on `node:net`.

```sh
node scripts/architect.mts govern --root . --reviewed-source "$REVIEWED_SHA256:lib/secrets.mjs" --json '{"rules":[{"from":"lib/secrets.mjs","to":"node:net"}]}'
```

Architect accepts up to 64 distinct pins. Eligible files are Go, JavaScript or TypeScript sources with secret, credential or token names, or direct children of a secrets or credentials directory. Direct JavaScript and TypeScript files in a vendor directory are also eligible. Hidden files, key material, environment files, links, ignored files, nested manifests and ordinary scan limits still restrict access. The scanner checks the exact bytes before parsing imports. It collects no call-site or contract details from reviewed implementations.

Use `reviewedSources` to confirm the accepted paths. In Studio, open **Review** to browse those files. A stale digest, missing file, incomplete Go package or remaining protected destination keeps the scan incomplete. Review changed code before replacing a digest. A clear result covers the supported static imports in this scan. Dynamic names, generated code and runtime behavior still require separate checks.
