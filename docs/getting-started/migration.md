---
type: Guide
title: "Migrate a pricing provider"
description: "Wrap an existing async TypeScript function, compare a candidate and restore the original caller."
status: stable
tags: [harness-spi-architect, migration]
generated:
  by: "process:harness-spi-architect"
  at: "2026-12-13T08:45:00Z"
stale_after: "2027-06-13T08:45:00Z"
---

Run this walkthrough from a [source checkout](installation.md) using Node.js 22.18 or later. Work on a disposable copy. The example has three small modules, synthetic fixture data and no external services.

## 1. Map the change

```sh
cli="$PWD/scripts/architect.mts"
demo="$(mktemp -d)"
cp -R examples/quote/. "$demo/"
node "$cli" analyze --root "$demo"
node "$cli" extract --root "$demo" \
  --json '{"name":"pricing","source":"legacy.mts","symbol":"quote"}'
```

The checkout imports `quote` directly from `legacy.mts`. The extractor reads the signature and suggests fields. Replace placeholder values with meaningful expected results. The included `plan.json` already covers zero, two and six units and selects a new provider.

```json
{
  "name": "pricing",
  "source": "legacy.mts",
  "candidate": "replacement.mts",
  "symbol": "quote",
  "consumers": ["checkout.mts"],
  "fixtures": [
    {"input":{"units":2},"output":{"cents":250}},
    {"input":{"units":0},"output":{"cents":0}},
    {"input":{"units":6},"output":{"cents":750}}
  ]
}
```

## 2. Review the plan and apply

```sh
node "$cli" plan --root "$demo" --input "$demo/plan.json" > "$demo/preview.json"
cat "$demo/preview.json"
```

Expect the contract `local/pricing@1`, the provider `baseline`, one import change and a list of file hashes. Check the affected source and trust policy. The digest binds the plan to the canonical workspace, input files, normalized specification and generated artifacts. A digest detects stale plans. It does not authenticate an approver.

```sh
id="$(node -p "require(process.argv[1]).planId" "$demo/preview.json")"
node "$cli" apply --root "$demo" --input "$demo/plan.json" --plan-id "$id"
cat "$demo/checkout.mts"
node "$cli" spi contract lint "$demo/.harness-spi/pricing" --json
```

Only the named import changes. The code now imports a guarded port. Keep the receipt and generated files together. For an MCP client, send the same JSON as the `architect_plan` arguments, then pass `{ "spec": <reviewed object>, "planId": <returned digest> }` to `architect_apply` under an approved write profile.

## 3. Compare behavior

Only run trusted code with synthetic inputs. These commands load modules and can repeat calls. Avoid production writes, notifications, billing operations and network side effects.

```sh
request='{"name":"pricing"}'
node "$cli" verify --root "$demo" --json "$request"
node "$cli" compare --root "$demo" --json "$request"
node "$cli" benchmark --root "$demo" --json "$request"
```

Each result identifies the implementation, fixture and verdict. Comparison requires both providers to satisfy the expected results. Benchmarks repeat each fixture ten times and report median and 95th percentile durations. Treat these as local measurements. The fixture set cannot prove equivalence outside its examples.

## 4. Switch and restore

```sh
node "$cli" switch --root "$demo" --json '{"name":"pricing","target":"candidate"}'
node "$cli" status --root "$demo" --json "$request"
node --input-type=module -e 'const m = await import(process.argv[1]); console.log(await m.checkout(6))' "$demo/checkout.mts"
node "$cli" rollback --root "$demo" --json "$request"
cmp "$demo/checkout.mts" examples/quote/checkout.mts
```

The caller prints `750`. Switching compares implementations, changes the binding and retests the generated port. A failed post-switch test triggers restoration. To keep the contract and return to the old implementation, switch to `baseline` instead of rolling back. Restart long-lived application processes after switching.

Rollback restores the exact import and removes the unchanged generated artifacts. Unexpected edits cause a refusal. Review source control, preserve your edits and reconcile the drift before retrying. Keep a Git checkpoint for crash recovery. External side effects and application data are outside this rollback.

## Supported source patterns

Keep source paths within 240 characters. Each consumer, generated file and receipt must fit within 1 MiB to allow rollback. The planner checks top-level tokens and rejects ambiguous declarations, interpolated templates and overloads. Use one named `export async function` accepting one bounded JSON-compatible object (scalars, optional/nullable fields, typed arrays, and nested objects) and returning another. TypeScript consumers may use standalone, aliased (`import { quote as calc }`), or multi-symbol named leading imports (with leading block comments or multiline prior imports) with an explicit relative file extension; multi-symbol imports split the migrated symbol onto a companion port import and restore byte-for-byte on rollback. Barrel re-exports and automatic rewriting of JavaScript consumers remain outside the supported subset. The host must be able to load TypeScript modules. Use your own adapter for different call shapes. See [generation](generation.md) and [security](security.md).
