---
type: Guide
title: Connect an external provider to a generated kernel
description: Wire a host-owned Docker transport to an external contract, check the response and understand where isolation depends on the host.
status: stable
tags: [kernel, transport, isolation, docker]
generated:
  by: process:harness-spi-architect
  at: "2026-12-12T18:47:00Z"
stale_after: "2027-06-10T00:00:00Z"
---

# Connect an external provider to a generated kernel

An external kernel sends an authorized, projected request to a transport supplied by your application. The host authenticates callers, chooses a provider and owns the isolation controls. The optional `createDockerTransport` adapter runs a single request against an already available, digest-pinned image on a local Docker daemon. Architect exposes no MCP tool or CLI action for launching Docker.

## Generate the boundary

After [mapping the dependencies](analysis.md), submit this specification to `architect_plan`. Review the files and policy, then submit the same specification as `spec` with the returned `planId` to `architect_apply` from a write-enabled host.

```json
{
  "name": "scale",
  "symbol": "double",
  "caller": "calculator",
  "boundary": "external",
  "timeoutMs": 5000,
  "fixtures": [
    { "input": { "n": 3 }, "output": { "doubled": 6 } }
  ]
}
```

Omit local source, candidate and consumer paths for external providers. The generated directory `.harness-spi/scale/` includes the factory, models, policy, kernel and Docker adapter. The initial policy selects the provider ID `baseline`, authorizes the caller `calculator`, and requires the `authorize` guard and `project` redactor in both directions. Without a matching transport the kernel reports `ISOLATION_REQUIRED`.

## Wire trusted host code

Save the following module as `host.mts` at the application root. Pass in a trusted absolute Docker CLI path, a local Unix daemon socket path, an approved image reference ending in `@sha256:` and 64 lowercase hexadecimal digits, and your application's authorization function. Keep those values outside model and provider input. The application must bind the caller to a verified identity before invoking the kernel.

```ts
import { buildKernel } from './.harness-spi/scale/factory.mts';
import { createDockerTransport } from './.harness-spi/scale/isolated.mts';
import type { Kernel, KernelContext } from './.harness-spi/scale/kernel.mts';
import { isOutput, type Input, type Output } from './.harness-spi/scale/models.mts';

interface HostSettings {
  readonly binary: string;
  readonly socket: string;
  readonly image: string;
  authorize(context: KernelContext): boolean;
}

export function wire(settings: HostSettings): Kernel<Input, Output> {
  const isolated = createDockerTransport<Input, Output>({
    id: 'baseline',
    binary: settings.binary,
    socket: settings.socket,
    image: settings.image,
    timeoutMs: 4000,
    output: isOutput,
  });
  return buildKernel({
    isolated,
    guards: [{
      id: 'authorize',
      evaluate(context) {
        return { decision: settings.authorize(context) === true ? 'allow' : 'deny' };
      },
    }],
    redactors: [{
      id: 'project',
      redact(_context, data) {
        const value = 'n' in data ? data.n : data.doubled;
        if (!Number.isSafeInteger(value)) return { clean: false };
        return { clean: true, redactedPayload: data };
      },
    }],
  });
}
```

The numeric example accepts only safe integers after the generated validators check exact field shapes. Replace the projection for other data types. For an authenticated calculator session, invoke `kernel.invoke({caller:'calculator', contract:'local/scale@1', provider:'baseline', op:'double', params:{n:3}})`. Check `ok` before using the result. The kernel's `health()` validates wiring only. Test a real invocation on the intended host to verify transport availability.

## Implement the provider

The image entrypoint reads one UTF-8 JSON line on standard input, returns one newline-terminated response on standard output and exits successfully. For the following illustrative exchange, echo the actual request ID and return the configured provider ID.

```jsonl
{"spi":"0.2","id":"sample-1","contract":"local/scale@1","op":"double","params":{"n":3}}
{"spi":"0.2","id":"sample-1","provider":"baseline","ok":true,"result":{"doubled":6}}
```

The adapter caps input and output at 1 MiB each. A failed exit, extra lines, malformed response, wrong provider, mismatched request ID or invalid result fails the invocation. No local provider runs as a fallback.

## Confirm host controls

- Provision and verify image provenance separately. The adapter disables pulls and rejects declared image volumes. Inspect the image's own files, environment and entrypoint before approval.
- Use a dedicated local daemon with appropriate restrictions. The adapter passes an empty temporary client configuration and a private home directory. It does not forward registry credentials, workspace mounts or the daemon socket into the container.
- The run requests a read-only root filesystem, UID and GID 65532, no external network, no extra capabilities, disabled privilege elevation, a 128 MiB memory limit, half a CPU and 64 processes. The daemon and operating system determine which limits are enforced. Review their configuration and any runtime-managed filesystem mounts before relying on them.
- The adapter accepts local Unix sockets on Unix-like systems. Native Windows named pipes and remote Docker endpoints are unsupported. Hosts requiring stronger isolation can supply a different typed `IsolatedTransport<Input, Output>`.
- Timeout or cancellation stops the Docker client and requests forced removal by unique container name after dispatch. Cleanup is best effort and can outlive the kernel deadline. Monitor daemon failures and reconcile abandoned containers separately. Never repeat a state-changing operation solely because the client timed out.
