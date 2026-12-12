# Harness SPI Architect

Map a codebase, generate a guarded application kernel and replace a provider behind a tested contract. Run with Node.js 22.18 or later. The plugin includes a pinned Harness SPI runtime and an offline interactive Studio.

```text
/plugin install harness-spi-architect --marketplace ryanhelms/marketplace
```

From a checkout, try the sample without changing files.

```sh
node scripts/architect.mts analyze --root examples/quote
node scripts/architect.mts plan --root examples/quote --input examples/quote/plan.json
```

[Documentation](https://harness-spi-architect.helms.ai/docs) · [Install and configure](https://harness-spi-architect.helms.ai/docs/getting-started/installation) · [Run the migration](https://harness-spi-architect.helms.ai/docs/getting-started/migration) · [Access and trust](https://harness-spi-architect.helms.ai/docs/getting-started/security) · [Tool reference](https://harness-spi-architect.helms.ai/docs/getting-started/reference)

Start MCP with `node scripts/architect.mts mcp --root /absolute/project`. The default profile is inspect. Review source and fixtures before enabling writes or executing providers.
