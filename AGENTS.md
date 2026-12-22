# AGENTS.md — agy-lceda-workbench

Antigravity MCP App plugin providing an interactive visual PCB/schematic workbench for JLCEDA Pro / EasyEDA Pro (`.eprj3` / `.epro2`), embedding `vendor/easyeda-viewer` and bridging to the local `lceda-pro` / `easyeda-pro` CLI.

## Directory Ownership
- `server/`: Node.js ESM MCP server (`@modelcontextprotocol/sdk`), project scanner/chunked loader, annotation persistence, file watcher, and safe `lceda-pro` CLI bridge.
- `ui/`: Single-file TypeScript MCP App (`@modelcontextprotocol/ext-apps` + `@viewer/embed`) bundled to `ui/dist/index.html` via Vite (`vite-plugin-singlefile`).
- `vendor/easyeda-viewer/`: Upstream Apache-2.0 rendering engine (`v0.7.17`). Do not modify unless explicitly assigned.
- `tests/`: `node --test` unit/integration/MCP E2E tests and UI smoke checks.
- `skills/`, `rules/`, `assets/`, `scripts/`, `plugin.json`, `mcp_config.json`, `README*.md`, `NOTICE`: Antigravity plugin bundle metadata, installer, and docs.
- `CONTRACT.md`: Authoritative MCP tool/resource/schema contract shared by `server/`, `ui/`, and `tests/`.

## Core Verification Commands
- Server syntax check: `npm run check:server`
- UI typecheck & single-file build: `npm run build:ui`
- Full test suite: `npm test`

## Hard Rules
- Zero arbitrary code execution or shell interpolation: invoke `lceda-pro` / `easyeda-pro` via `execFile` argument arrays only, with strictly allowlisted actions.
- Validate all filesystem paths against path traversal and enforce allowed project/export roots.
- Single-file UI HTML must remain self-contained (zero external network requests, strict default CSP, `< 5 MiB`).
- Never commit personal paths, tokens, secrets, or proprietary third-party sample boards.
- Keep `vendor/easyeda-viewer/LICENSE` and top-level `LICENSE`/`NOTICE` intact (Apache-2.0).
- Every agent touching files must stay strictly within its assigned `OWNS` scope and report repo-relative paths + 1-based line numbers.
