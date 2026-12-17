---
type: Reference
title: "Command and MCP directory"
description: "Find the required fields, permissions, CLI forms and runtime tools available in this release."
status: stable
tags: [harness-spi-architect, reference]
generated:
  by: "process:harness-spi-architect"
  at: "2026-12-17T16:33:00Z"
stale_after: "2027-06-17T16:33:00Z"
---

From a checkout use `node scripts/architect.mts <command> --root <directory>`. For MCP, prefix the command with `architect_` and pass the same JSON object. The server selects the workspace. Run `help` for full JSON schemas, or inspect `operations.spec.json` for the canonical OperationSpec v1 contract of all 20 local `architect_*` tools. The MCP profile is a minimum grant. Set `HARNESS_SPI_ARCHITECT_READ_ONLY=true` to strip and block write `architect_*` tools regardless of profile. See [how the profiles work](security.md).

Architect 0.6.0 adds [static Swift and SwiftPM analysis](analysis.md#trace-a-swift-package) to the existing inspection commands. Check `serverInfo.version` at MCP initialization and confirm expected Swift files in the analysis. A scan without supported source files or with only Swift package manifests cannot pass governance.

For [reviewed source imports](analysis.md), repeat `--reviewed-source <sha256>:<relative-path>` with `analyze`, `map`, `assess`, `design`, `studio` or `govern`. For MCP, supply those options when starting `mcp`. Requests cannot change this selection. The server passes it only to those six inspection commands. Each scan verifies the approved bytes again.

| Command | Profile | Required fields | Behavior |
| --- | --- | --- | --- |
| `analyze` | `inspect` | None | Map dependencies, integrations, cycles and declared capabilities. Rank contract candidates without executing workspace code. |
| `extract` | `inspect` | `name`, `source`, `symbol` | Infer a private draft from a TypeScript async export. Replace placeholder examples before use. |
| `generate` | `inspect` | `spec`, `language` | Generate a typed SDK and examples in memory from a local contract specification. |
| `portfolio` | `inspect` | `projects` | Inspect explicitly named direct child checkouts and compare contract declarations. |
| `map` | `inspect` | None | Generate Mermaid dependency and context diagrams with scan warnings. |
| `assess` | `inspect` | None | Rank contract opportunities and summarize evidence and coverage. |
| `design` | `inspect` | None | Compare internal and isolated integration designs using observed source evidence. |
| `catalog` | `inspect` | None | List pinned SPI contracts and operations offline. |
| `studio` | `inspect` | None | Open the interactive map via MCP Apps. The CLI returns the same analysis as JSON. |
| `document` | `write` | None | Write an offline report at .harness-spi/report.html. Refuses to overwrite. |
| `govern` | `inspect` | `rules` | Check forbidden direct imports. Partial scans fail the check. |
| `contract` | `inspect` | `name`, `symbol`, `fixtures` | Build a private contract and linked TCK from bounded synthetic JSON fixtures. |
| `plan` | `inspect` | `name`, `symbol`, `fixtures` | Preview a guarded kernel and optional import rewrites. Review the returned planId before applying. |
| `apply` | `write` | `spec`, `planId` | Write a previously reviewed spec and planId in this workspace. Does not run providers. |
| `status` | `inspect` | `name` | Check kernel policy, active provider and managed file drift. |
| `verify` | `execute` | `name` | Run trusted application code and validate the active binding against synthetic cases. |
| `compare` | `execute` | `name` | Execute both trusted providers on fixtures. Use only side-effect-safe code. |
| `benchmark` | `execute` | `name` | Repeat trusted, side-effect-safe fixture runs and measure durations. |
| `switch` | `full` | `name`, `target` | Compare both providers, switch the binding, test and restore if the check fails. |
| `rollback` | `write` | `name` | Reverse reviewed import edits and remove unchanged generated files. Refuses drift. |

## Inputs and results

Choose one of `--json`, `--input` or `--stdin`. Paths passed to `--input` resolve from the current shell directory. Source paths inside specifications resolve from the workspace. JSON input is limited to 1 MiB. The CLI returns JSON and exits unsuccessfully on failed checks. Allow up to 330 seconds for a switch with maximum provider timeouts. Check the binding before retrying any interrupted operation. A failed MCP call can return a structured report with `isError`. Review nested results and scan warnings as well.

The [migration guide](migration.md) defines a full specification. Choose a lowercase hyphenated capability name, an exported function name and 1 to 100 synthetic fixtures. Add `caller`, `timeoutMs` (1 to 60000) and `boundary` as needed. A plan with no `source` generates the host factory and private contract. Supplying a trusted source adds a working port and test. A candidate is optional until comparison. The CLI accepts the original specification with `--plan-id` as an alternative to the nested apply object.

## Use the embedded framework

Architect 0.7.0 includes the [pinned Harness SPI runtime](maintenance.md#upgrade-harness-spi). The offline `catalog` and `architect_catalog` results include these channels.

| Channel | Operations |
| --- | --- |
| `marketplace-repository@0.1` | `resolve-ref` and `read-file` for a repository revision |
| `marketplace-release@0.1` | `find-release` and `read-asset` for a version and verified asset |
| `plugin-lifecycle@0.2` | `inspect`, `diff`, `plan` and optional `adopt`, `repair`, `prepare-release`, `apply` and `verify-release` |

The existing `plugin-lifecycle@0.1` contract remains available. Listing a contract neither registers a provider nor grants permission to invoke it. The embedded `spi_codegen` supports `lang` set to `swift` with full host access. [Swift architecture analysis](analysis.md#trace-a-swift-package) still runs in inspection mode.

Run `node scripts/architect.mts spi --help` to discover the bundled version's CLI. Arguments after `spi` belong to the underlying command. The plugin keeps this entry point separate from the higher-level migration actions.

| Task | Selected upstream MCP tools |
| --- | --- |
| Find a definition | `spi_search`, `spi_contract_resolve`, `spi_schemas_get`, `spi_patterns_list` |
| Draft and generate | `spi_construct_plan`, `spi_codegen`, `spi_contract_init`, `spi_contract_diff` |
| Inspect and test | `spi_doctor`, `spi_explain`, `spi_tck_verify`, `spi_compare_providers` |
| Manage providers | `spi_providers_list`, `spi_plugin_sync`, `spi_bind`, `spi_invoke` |
| Maintain registries | `spi_registry_build`, `spi_contract_publish`, `spi_federate_sync`, `spi_feed` |
| Pin definitions | `spi_lock_generate`, `spi_lock_verify`, `spi_semver_check` |

The bundled [SPI MCP directory](https://harness-spi.helms.ai/docs/reference/mcp-tools) is discoverable through `tools/list`. A restricted host sees descriptions marking unavailable operations. Only `spi_semver_check` is callable among those upstream tools without full access. The three app-only SPI operations belong to the SPI Studio UI. The full framework has its own permissions, network access and configuration. Review the registry, working directory and trusted executables before using it.

## Resolve common problems

- **Empty map** — confirm the host root, ignore patterns and [language coverage](analysis.md).
- **Stale plan** — review a new preview after changes, including changes to the plugin version.
- **File drift** — compare managed files with a known checkpoint before rollback.
- **Missing isolation** — attach an [isolated host transport](isolation.md). A local provider cannot complete an external binding.
- **Unavailable tool** — change the host profile only if the user authorizes that scope. Restart the MCP server.
