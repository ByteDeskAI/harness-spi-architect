# ByteDeskAI · Harness SPI Architect

<img align="right" width="200" alt="Codex at ByteDesk HQ" src="./codex.png">

Map an existing codebase and separate provider-specific code from the application.

[Explore this tool](https://bytedesk.ai/open-source/harness-spi-architect) · [ByteDeskAI open source](https://bytedesk.ai/open-source)

## Client example

A legacy reporting system mixes storage calls into its report templates.

Codex identifies the storage boundary, prepares an adapter and compares the old and new reports before switching providers.

<br clear="right">

## Work with this fork

```sh
git clone https://github.com/ByteDeskAI/harness-spi-architect.git
cd harness-spi-architect
```

See the [technical guide](../README.md) for prerequisites and usage. This fork keeps the upstream package names and protocol identifiers for compatibility. Published packages and hosted services referenced in the technical guide belong to their respective maintainers.

## Source and license

ByteDeskAI edition of [Helms-AI/harness-spi-architect](https://github.com/Helms-AI/harness-spi-architect), based on [c06ae0345](https://github.com/Helms-AI/harness-spi-architect/tree/c06ae034512512d3072aacad48af5c698061a5b4). The original [MIT license](../LICENSE) and copyright notices are preserved.

ByteDeskAI added the project presentation, character artwork and client example. ByteDeskAI branding identifies this fork.
