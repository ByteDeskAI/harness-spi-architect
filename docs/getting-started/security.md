---
type: Guide
title: "Design and verify a trust boundary"
description: "Choose an MCP profile, distinguish internal and external authority and handle missing policy checks."
status: stable
tags: [harness-spi-architect, security]
generated:
  by: "process:harness-spi-architect"
  at: "2026-12-12T18:49:00Z"
stale_after: "2027-06-12T18:49:00Z"
---

# Design and verify a trust boundary

## Control what the host can request

| MCP profile | What the server permits |
| --- | --- |
| `inspect` | Analysis, diagrams, in-memory planning and generation, status, governance, Architect Studio and SPI semantic version checks |
| `write` | Inspect plus reviewed apply, rollback and new HTML reports |
| `execute` | Inspect plus verification, comparison and benchmarks of trusted providers |
| `full` | All of the above, switching, upstream SPI resources and tools including registry administration |

Write and execute access are independent. The host chooses a profile at startup. The model cannot elevate it using tool arguments. Full access can run programs, read files, contact registries and change configuration outside the selected root through the underlying SPI facilities. Grant it only where all of those actions are authorized. Studio visibility metadata does not confer permission. Direct shell use is governed by the shell and its host.

## Choose an execution model

```text
authenticated caller
   ↓ exact contract, operation and provider
request schema → mandatory guards → field projection
   ↓
internal trusted provider   OR   isolated external transport
   ↓
response schema → mandatory guards → field projection → validated result
```

An internal kernel restricts dispatch within a cooperating application. Its provider has the process privileges of the caller. The generated port binds a fixed application identity, verifies exact fields and passes allowed data unchanged. It does not detect sensitive values in allowed fields. Use a custom host guard and redactor through `buildKernel` when data classification or per-user authorization matters.

An [external kernel](isolation.md) requires isolated transport. It refuses local module wiring. The host chooses the adapter, verifies the executable, authenticates callers and manages runtime permissions. A missing guard, missing redactor, invalid result, timeout or decision other than explicit allow fails the operation. Inspect stage names and error codes through the kernel result. Never treat a health check as evidence that a live isolation policy is functioning.

## Operate safely

Keep fixtures synthetic. The generated test suite and receipt contain those examples. Never put credentials, live records or sensitive production values into a specification. The scanner omits many common secret filenames but can still return sensitive names. The host may forward reports to its model provider.

Verification runs trusted local modules in short-lived Node processes with a reduced environment and restricted filesystem access. The Node permission mechanism cannot isolate hostile code. Use separate environments for untrusted sources. A timeout cannot undo a remote side effect. Keep concurrent writers away from migration paths and maintain a clean checkpoint.

See the [migration workflow](migration.md) and [access reference](reference.md).
