---
type: Overview
title: "What Harness SPI Architect does"
description: "Choose a starting point for discovery, kernel generation or provider migration."
status: stable
tags: [harness-spi-architect, overview]
generated:
  by: "process:harness-spi-architect"
  at: "2026-12-12T18:49:00Z"
stale_after: "2027-06-12T18:49:00Z"
---

# What Harness SPI Architect does

When several services import the same concrete implementation, changing it can require editing every caller. Architect helps you find those edges, put a typed contract between the caller and provider, and evaluate a replacement.

```text
Host → MCP → local CLI → inspect files → evidence and diagrams
                       → review plan  → write kernel and port
                       → verify       → compare → switch or restore
                       → Harness SPI  → SDKs, registry and provider tools

Caller → typed port → kernel → approved provider
                      ↓
            policy and stage trace
```

## Pick a starting point

| Goal | First step | Evidence to review |
| --- | --- | --- |
| Understand a repository | [Analyze](analysis.md) | Import locations, cycles, limits and recommendations |
| Find shared interfaces | [Portfolio](portfolio.md) | Declared providers, consumers and compatibility gaps |
| Wrap a legacy function | [Migration](migration.md) | Import diff, policy, tests and rollback |
| Author a new interface | [Generation](generation.md) | Contract, schemas, example cases and generated files |
| Isolate a provider | [Boundary design](security.md) | Caller identity, guard coverage, transport and timeout |

## How the pieces fit

The plugin provides an MCP server, an interactive Studio resource, a command-line client and a pinned Harness SPI runtime. Install it once per host. The generated TypeScript kernel can run inside a project independently. It does not need an AI session to resolve its configured operation.

Architect 0.1 targets explicit, reviewable changes. It scans eight languages using static heuristics. Automatic import changes cover a narrow asynchronous TypeScript pattern. Other integrations use generated SDKs, explicit adapters and application tests. A scan cannot prove runtime data flows or identify every dependency.

Read [installation](installation.md) to choose a host, then use the [tool directory](reference.md).
