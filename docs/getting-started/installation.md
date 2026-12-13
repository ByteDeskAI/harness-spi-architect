---
type: Guide
title: "Install and connect a host"
description: "Configure Claude Code, Codex, Antigravity or a standard MCP client. Verify the tools and permission profile."
status: stable
tags: [harness-spi-architect, installation]
generated:
  by: "process:harness-spi-architect"
  at: "2026-12-13T05:18:00Z"
stale_after: "2027-06-13T05:18:00Z"
---

Use Node.js 22.18 or newer on the host. The installed plugin includes the framework runtime and Studio. The developer checkout also contains examples, source for the website and tests.

Helms-AI hosts the [marketplace](https://github.com/Helms-AI/marketplace). Its registered name remains `ryanhelms`, so existing installations can keep using `harness-spi-architect@ryanhelms`.

## Claude Code

```sh
claude plugin marketplace add Helms-AI/marketplace
claude plugin install harness-spi-architect@ryanhelms
```

Restart the host and ask it to call `architect_catalog`.

## Codex

```sh
codex plugin marketplace add https://github.com/Helms-AI/marketplace
codex plugin add harness-spi-architect@ryanhelms
```

If the marketplace is already registered, skip the first command. You can also install Architect from the plugin browser. Restart the session. If your host uses a different plugin cache layout, set `HARNESS_SPI_ARCHITECT_ROOT` to the absolute installed directory.

## Antigravity

Copy the entire `plugins/harness-spi-architect` folder from the marketplace into the host's plugin directory, for example `~/.gemini/config/plugins/harness-spi-architect`. Keep the native manifest and `mcp_config.json` together. Reload plugins.

## Any stdio MCP host

Clone the [source](https://github.com/Helms-AI/harness-spi-architect) or use the packaged directory. Adapt these absolute paths to your installation and the project you want to inspect.

```json
{
  "mcpServers": {
    "harness-spi-architect": {
      "command": "node",
      "args": ["/path/to/plugin/scripts/architect.mts", "mcp", "--root", "/path/to/project", "--access", "inspect"]
    }
  }
}
```

The working directory is the default project root. Set `ARCHITECT_ROOT` or use `--root` when the host starts servers outside your project. Keep the installation separate from the analyzed project. Native launchers honor `ARCHITECT_ACCESS`. Command-line options override environment settings.

## Verify the connection

Inspect `tools/list`. Expect 20 Architect tools and 60 upstream tools including three for the SPI Studio app. The default inspection profile allows 13 Architect tools and `spi_semver_check`. The other tools remain discoverable and require additional permissions. Call `architect_analyze` with `{}` to check the workspace. Open `architect_studio` in a host with MCP Apps support. For clients without a UI, use the CLI's `document` operation to write an offline report. See [permissions](security.md).

If a tool is unavailable, inspect the host's configured profile and restart the server after an authorized change. A second standalone SPI server can advertise duplicate tool names. Configure one server for that workspace.
