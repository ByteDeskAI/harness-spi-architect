---
type: Guide
title: Map a codebase and check its boundaries
description: Trace imports to source locations, rank contract candidates, read dependency diagrams and check forbidden imports.
status: stable
tags: [architecture, analysis, contracts, governance]
generated:
  by: process:harness-spi-architect
  at: "2026-12-12T18:40:00Z"
stale_after: "2027-06-10T00:00:00Z"
---

# Map a codebase and check its boundaries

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
| Unresolved edge | Check a relative path manually before relying on a rule that matches the target file. |
| Cycle | Review the group of mutually reachable modules. Break the dependency at a stable interface. The list order does not describe a call sequence. |
| Integration | Confirm a likely boundary such as HTTP, database access or process execution. An import alone cannot establish runtime behavior. |

The dependency diagram shows up to 80 distinct edges. Solid arrows indicate resolved local imports. Dashed arrows indicate external or unresolved imports. The context diagram groups integrations around the application. Use the edge list for the complete set of reported dependencies.

## Choose the first contract

Start with a module used by several callers or one that participates in a cycle. The scanner ranks up to 50 candidates using caller count, cycle membership and observed integration signals. A score helps prioritize review. It is neither a probability nor a security rating.

- A `local/` candidate is a proposed application contract. Validate the operation name and expected inputs, outputs and failure behavior with the owning team.
- A `policy-guard@1` suggestion points to a potential file write, command or network decision. Review whether that operation needs enforcement.
- A missing recommendation does not clear a module for unrestricted use. Check dynamically chosen providers, runtime configuration and unrecognized syntax manually.

For a worked example, use the bundled quote service. On a clean checkout the scanner finds the import from `checkout.mts` to `legacy.mts` on line 1. The draft `local/module-legacy@1` names a file. The example plan gives the contract a domain name, `local/pricing@1`, and uses the same `quote` operation for the baseline and replacement. Inspect the plan’s proposed consumer edit before applying it.

```sh
node scripts/architect.mts analyze --root examples/quote
node scripts/architect.mts plan --input examples/quote/plan.json --root examples/quote
```

Try the [boundary lab](https://harness-spi-architect.helms.ai/boundaries) to compare internal dispatch with a host-supplied isolated transport. The lab uses simulated data.

## Prevent direct imports from returning

After introducing a port, use `architect_govern` with a rule that forbids direct imports from core code into concrete adapters. The same check is available from a POSIX shell.

```sh
node scripts/architect.mts govern --root . --json '{"rules":[{"from":"src/core/**","to":"src/adapters/**"}]}'
```

Rules match direct edges using project-relative paths with forward slashes. A single asterisk matches within a path segment. Two asterisks can span directories. An external package rule can use a target such as `node:fs`. Add a `reason` string to explain the replacement path. Check both `violations` and `truncated` before accepting a result. The gate fails on any matching edge or an incomplete scan. It cannot block a live process.

## Know the coverage

The scanner recognizes common literal imports in JavaScript, TypeScript, Python, Go, Rust, Java, Kotlin and C#. Resolution is strongest for relative JS and TS imports, Python modules and straightforward Java, Kotlin and Rust paths. Go and C# references are reported by name. Computed imports, aliases, generated code and indirect calls can be missed.

The scanner skips symlinks, multiply linked files, common build and dependency directories, `.harness-spi`, binary files and common secret filenames. It reads a restricted set of path patterns from nested `.gitignore`, `.ignore` and `.harness-spiignore` files. Use simple globs and negation. Unsupported or unreadable rules cause the affected subtree to be skipped with a warning. Explicitly exclude sensitive source directories. Filename checks cannot identify every secret.

| Scan limit | Maximum |
| --- | --- |
| Source files | 2,000 |
| Individual source file | 384 KiB |
| Total source text | 12 MiB |
| Directory entries | 25,000 |
| Nested directories | 20 levels |
| Source line length | 4,096 characters |
| Source references | 10,000 |

If a limit affects the result, inspect the warnings and run again with a narrower root. Adjust path rules to match that root. See the [overview](overview.md) for the rest of the migration workflow.
