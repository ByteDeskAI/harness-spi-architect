# Documentation Log

## 2026-12-17

- Documented the [live SPI delivery test](getting-started/maintenance.md#test-spi-delivery) for checking GitHub App access without releasing a plugin.

- Documented the [coverage ratchet](getting-started/maintenance.md#coverage-ratchet), local prerequisites, changed-code checks and automatic promotion on main.

- [Architect 0.7.1](getting-started/maintenance.md) — Refresh dependencies with Harness SPI 0.16.1 (d94f3737e332).

- Added [documentation validation](getting-started/maintenance.md#automated-dependency-updates) before dependency PR publication and grouped same-day updates.

- Documented [automated dependency updates](getting-started/maintenance.md#automated-dependency-updates), published runtime verification and the checks required for a patch release.

- Updated the [runtime pin procedure](getting-started/maintenance.md#upgrade-harness-spi) and [offline channel reference](getting-started/reference.md) for Architect 0.7.0 with Harness SPI 0.16.1.

- Documented [Swift and SwiftPM analysis](getting-started/analysis.md#trace-a-swift-package) in Architect 0.6.0, including target resolution, dependency evidence, [feature detection](getting-started/reference.md) and governance for incomplete scans.

## 2026-12-14

- Version 0.5.1 uses the `helms-ai` marketplace name in install commands. The Codex launcher finds the plugin under either catalog name.

- Added canonical `operations.spec.json` (`OperationSpec v1`) for all 20 local `architect_*` tools, added the `HARNESS_SPI_ARCHITECT_READ_ONLY=true` MCP read-only guard in [security](getting-started/security.md) and [reference](getting-started/reference.md), and added a 5-layer MCP conformance and launcher test suite.
- Updated the [overview](getting-started/overview.md) and MCP adapter so local `architect_*` tools execute in-process through the shared command API instead of spawning the CLI subprocess.

## 2026-12-13

- Synced the shared Rulebook guidance with the current Helms AI package names and GitHub organization.

- Documented [Plugin Forge checks](getting-started/maintenance.md#check-staged-changes-with-plugin-forge) for staged changes and repository drift.
- Released Architect 0.5.0 with nested/optional/nullable/array/union [contract extraction and generation](getting-started/generation.md), multi-symbol and aliased [import rewrites](getting-started/migration.md#supported-source-patterns), and a unified [Harness SPI 0.13.0 runtime pin](getting-started/maintenance.md#upgrade-harness-spi).
- Architect 0.4.3 [pins the catalog separately](getting-started/maintenance.md#upgrade-harness-spi) to use the public Rulebook Engine 0.1.1 fixtures with Harness SPI 0.9.0.
- Switched the project and site to the public `rulebook-global-hub` pack `plugin-full`. Added [instructions for checking the source of generated rules](getting-started/maintenance.md).
- Updated [installation](getting-started/installation.md) and [release checks](getting-started/maintenance.md) for 0.4.2 after the transfer to Helms-AI. The marketplace alias remains `ryanhelms`.

## 2026-12-12

- Released 0.4.1 to resolve [reviewed TypeScript sources](getting-started/analysis.md) imported with JavaScript extensions.

- Released 0.4.0 with [reviewed source imports](getting-started/analysis.md), [CLI and MCP startup options](getting-started/reference.md) and [approval guidance](getting-started/security.md).

- Released 0.3.3 with [path-only resolution and Go operation evidence](getting-started/analysis.md). Added [strict checkout validation](getting-started/maintenance.md) alongside package validation.

- Released 0.3.2. Updated [site and Studio setup](getting-started/maintenance.md) to use the `@helms-ai` design and documentation packages from GitHub Packages. Deployment setup now uses the Helms AI vault and preserves existing encrypted payloads.

- Documented inline type imports and safe asset query normalization in the [analysis guide](getting-started/analysis.md) for 0.3.1.

- Added source evidence for contract bindings, possible process calls and cycle composition to the [analysis guide](getting-started/analysis.md) for 0.3.0.

- Documented [contract reuse and import coverage](getting-started/analysis.md) in Architect 0.2.0, including package exports, Preact, browser streams and language-specific file access.

- Prepared Architect 0.1.2 with [Go package discovery](getting-started/analysis.md) and matching launchers for all three hosts.

- Added [Go package resolution](getting-started/analysis.md) to dependency maps, cycle checks, contract ranking, governance and Studio. Missing in-module packages now flag incomplete coverage.

- Kept lab routing outside the [shared template](getting-started/maintenance.md) and removed duplicate article titles. Documented both [host install commands](getting-started/installation.md).

- Released Architect 0.1.1 with [marketplace-safe runtime pinning](getting-started/maintenance.md). The bundled package stays at SPI 0.9.0 across marketplace version bumps.

- Require one top-level asynchronous export before [planning import edits](getting-started/migration.md).

- Enforced per-file limits at planning and switching so the [rollback command](getting-started/migration.md) can read every managed file.

- Introduced [Architect](getting-started/overview.md) 0.1.0 with a pinned Harness SPI runtime and three host launchers. Added [analysis](getting-started/analysis.md), [typed migration](getting-started/migration.md), [isolation](getting-started/isolation.md), [SDK generation](getting-started/generation.md), [portfolio](getting-started/portfolio.md), Studio and [tool reference](getting-started/reference.md) guides.
