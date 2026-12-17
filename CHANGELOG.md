# Changelog

## 0.7.1 (2026-12-17)

- Refresh dependencies with Harness SPI 0.16.1 (d94f3737e332).

## 0.7.0 (2026-12-17)

- Embed Harness SPI 0.16.1 with repository and release read contracts, plugin lifecycle 0.2 and the original lifecycle 0.1 channel. Keep channel definitions, conformance suites and generated types together during catalog updates.
- Include the upstream Swift 6 SDK generator and retain read-only SwiftPM analysis.

## 0.6.0 (2026-12-17)

- Trace Swift imports and SwiftPM target, product and package dependencies in analysis, maps, Studio and governance through the existing CLI and MCP tools. The scanner reads manifests without running Swift or fetching dependencies.
- Report unsupported syntax, unresolved targets and gaps in Swift source coverage. Empty and manifest-only scans fail governance. Reject linked workspace roots.

## 0.5.1 (2026-12-14)

- Install commands use the `helms-ai` marketplace name. The marketplace catalog was renamed from `ryanhelms`.

## 0.5.0 — 2026-12-13

- Support nested objects, optional fields, nullable fields (`T | null`), typed arrays, and string-literal unions in `extract`, `blueprint`, generated `models.mts` validators, and isolated `verify` fingerprinting.
- Support multi-symbol named imports (splitting the migrated symbol onto a companion port import), aliased named imports (`import { sym as alias }`), and leading block comments/multiline imports in `migration`, preserving exact byte-for-byte rollback.
- Unified the pinned Harness SPI runtime and catalog onto Harness SPI 0.13.0.

## 0.4.3 — 2026-12-13

- Use the public Rulebook hub in the Rulebook Engine 0.1.1 conformance fixtures. Pin the catalog separately to keep the Harness SPI 0.9.0 runtime unchanged.

## 0.4.2 — 2026-12-13

- Restore GitHub setup checks after the move to Helms-AI. Update repository and marketplace links, keep the ryanhelms install alias and select the dependency sync app by repository owner.

## 0.4.1 — 2026-12-12

- Resolve reviewed TypeScript files referenced by their emitted JavaScript names. An exact JavaScript target keeps priority.

## 0.4.0 — 2026-12-12

- Check imports from operator-approved source files by exact path and SHA-256. Show reviewed files in Studio and keep governance incomplete on changed or missing approvals.

## 0.3.3 — 2026-12-12

- Resolve asset and protected imports by path, distinguish Go operations invoked through a selected provider, and validate Claude project instructions separately from the shipped plugin.

## 0.3.2 — 2026-12-12

- Build Studio and the site with the Helms AI design packages and use the transferred deployment vault.

## 0.3.1 — 2026-12-12

- Distinguish inline TypeScript type imports from runtime loads and trace known asset imports without recording query strings.

## 0.3.0 — 2026-12-12

- Trace declared contracts to provider, consumer and test sites. Review possible process calls and distinguish static cycles from dynamic or type-only imports in Studio and scan reports.

## 0.2.0 — 2026-12-12

- Prioritize declared SPI contracts, resolve JavaScript package self references, explain coverage gaps and rank boundaries using cycles, coupling and integration evidence.

## 0.1.2 — 2026-12-12

- Resolve Go imports within each module, trace package cycles and preserve source evidence in Studio and governance checks.

## 0.1.1 — 2026-12-12

- Protect the embedded framework version and integrity hashes when the marketplace updates its release number.

## 0.1.0 — 2026-12-12

- Added local source maps, contract extraction, multi-project comparisons, governance checks and Studio.
- Added guarded kernel generation, explicit external transport, fixture comparisons, reviewed import changes and rollback.
- Included Harness SPI 0.9.0, cross-harness launchers and offline SDK generation.
