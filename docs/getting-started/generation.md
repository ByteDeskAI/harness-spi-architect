---
type: Guide
title: "Generate SDKs and contract tests"
description: "Create a private specification, inspect conformance rules and generate TypeScript, Python, Go or bridge files."
status: stable
tags: [harness-spi-architect, generation]
generated:
  by: "process:harness-spi-architect"
  at: "2026-12-13T08:45:00Z"
stale_after: "2027-06-13T08:45:00Z"
---

A contract describes the request, expected response and behavior. The provider contains business logic. First run `architect_catalog` to check the twelve pinned contracts and 47 operations. If an existing contract fits, reuse it via the [SPI tool surface](reference.md).

## From a function

`architect_extract` takes a repository-relative TypeScript source, exported symbol and private capability name. It recognizes top-level async exports with one argument and an explicit Promise result. The input and output can be inline records, local interfaces or local object type aliases with scalar, optional (`?`), nullable (`T | null`), typed array (`T[]`, `readonly T[]`, `Array<T>`), string-literal union, and bounded-depth nested object fields. Imported generic types, intersections, heterogeneous unions, and cyclic types still require a manual draft.

The result includes evidence, candidate importers, a contract, a test suite and a proposed spec. Confirm field meanings, add real synthetic examples and select the callers yourself. Inferred zero values are placeholders. See the [pricing exercise](migration.md).

## From examples

```sh
node scripts/architect.mts contract --input examples/quote/plan.json
node scripts/architect.mts generate --json '{
  "language":"ts",
  "spec":{"name":"pricing","symbol":"quote",
    "fixtures":[{"input":{"units":2},"output":{"cents":250}}]}
}'
```

The contract uses a private `local/` namespace, version 1.0.0, singleton selection and fail-closed behavior. The TCK includes each expected value and an unsupported-operation check. Review all expectations before relying on the suite.

## Select the target

| Language argument | Contents |
| --- | --- |
| `ts` | Models, validators, client, provider, mock, fixture tests and SPI binding |
| `py` | Python models and helpers, runtime kernel, mock and unittest suite |
| `go` | Go module, typed helpers, runtime kernel and Go tests |
| `bridge` | Shell, Ruby, Rust and Swift bridges with a Bash smoke test |

`generate` returns a JSON file list in memory. Review each path and write selected files into a new directory. Run generated tests in isolation. Provider templates still need business logic. The optional TypeScript SPI binding imports framework types. Use the framework's [code generation guide](https://harness-spi.helms.ai/docs/workflows/codegen) for target requirements and testing.

## Change an existing contract

Use `spi_contract_diff` for a version compatibility report. If only an implementation changes, keep the same contract and compare the new provider. For breaking changes, retain the previous channel, map its input, output and error behavior through an adapter and migrate each consumer after both suites pass. Verify locks separately from provider identity. A schema diff cannot detect every behavioral change.
