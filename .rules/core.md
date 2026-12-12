---
description: "Architect implementation rules"
mode: always
---

# Harness SPI Architect

- Use strict Node TypeScript with built-in modules only at runtime. Preserve the MCP to CLI boundary.
- Use only workspace-relative paths, reject linked or escaping paths, default to read-only inspection, and validate every untrusted input.
- Keep pinned upstream runtime sources reproducible. Never hand-edit vendored code.
- Run npm run verify before release. Include a clean-package handshake, a test of a denied operation, and a reversible migration.
