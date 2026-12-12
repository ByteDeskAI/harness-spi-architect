---
type: Guide
title: Compare contracts across projects
description: Select sibling checkouts to identify shared integration points, declared providers, missing dependencies and version mismatches.
status: stable
tags: [portfolio, architecture, dependencies, contracts]
generated:
  by: process:harness-spi-architect
  at: "2026-12-12T20:17:00Z"
stale_after: "2027-06-12T20:17:00Z"
---

A checkout service consumes pricing and inventory contracts. Before changing either provider, use a portfolio scan to find the projects that declare a dependency and the versions they request.

## Select the scope

Set the workspace to the parent directory containing the actual checkout directories. Pass only their names to `architect_portfolio` in inspection mode.

```json
{"projects":["checkout","pricing","inventory"]}
```

From a plugin source checkout, the equivalent POSIX command looks like this. Replace the parent path and directory names with your own.

```sh
node scripts/architect.mts portfolio --root /work/services --json '{"projects":["checkout","pricing","inventory"]}'
```

Select 1 to 16 distinct direct children. Absolute paths, nested paths, hidden directories, symlinked checkouts and duplicate selections are rejected. If your usual workspace contains links to repositories, use the physical parent of the checkouts instead. Use separate scans for checkouts in different parents. Only the selected projects contribute evidence.

## Follow a declared dependency

Each project can have a root `capabilities.json`. The following excerpts show the relevant declaration fields.

**Checkout consumes a pricing contract.**

```json
{"consumes":[{"contract":"@team/pricing@1","contractRange":"^1.2.0","required":true}]}
```

**Pricing provides a compatible version.**

```json
{"provides":[{"id":"standard","contract":"@team/pricing@1","contractVersion":"1.3.0"}]}
```

Version `1.3.0` satisfies the requested range. A provider advertising `1.1.0` would produce a range mismatch. A provider advertising `@team/pricing@2` would produce an epoch mismatch. A matching channel without a declared provider version remains unverified. The scanner never substitutes the plugin release version for a contract version.

## Interpret the report

| Field | What to review |
| --- | --- |
| `projects` | Source counts, languages, frameworks, integrations and manifest declarations for each checkout. An absent manifest leaves its declarations empty. |
| `opportunities` | Repeated integration candidates supported by a file and line in at least two projects. Matching filenames alone do not create an opportunity. |
| `dependencies` | Compatible or version-unverified provider relationships. Check the status before selecting a provider. |
| `mismatches` | Different channels, unsupported consumer ranges or provider versions inconsistent with their declared channel. |
| `gaps` | Consumer requirements without a confirmed compatible offer. Check whether a dependency is optional or a provider lives outside the selection. |
| `diagram` | Mermaid graph of consumers pointing to providers. Solid arrows represent version matches. Dashed arrows represent unverified versions. Labels group contracts on the same route. |
| `truncated` | At least one source scan was incomplete. Check the individual project warnings before drawing conclusions. |

Disabled offers cannot satisfy a dependency. A `local/` contract is private to its own project. An internal provider may satisfy its own project’s demand without adding a cross-project arrow. If one provider matches and another does not, the incompatible offer still appears under `mismatches`, without creating a gap.

## Review coverage before changing code

The report uses declarations and [static source analysis](analysis.md). It does not contact a registry, run providers or verify live bindings. The source scanner skips hidden entries in portfolio mode. Normal scan limits apply to each checkout. Each manifest can declare up to 64 offers and 64 demands. Narrow the selection if comparisons exceed 2,048 matching offer and demand pairs. Invalid declaration data stops the scan.

Each offer and demand records the line of its contract key. Feature and transport lists support up to 64 identifiers each, with up to 100 characters per identifier. The single-project [analysis](analysis.md) checks required features for reuse suggestions. Portfolio compatibility reports compare versions. Inspect actual import sites and test operations before switching implementations.
