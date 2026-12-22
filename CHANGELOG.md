# Changelog

All notable changes to `agy-lceda-workbench` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-22

### Added
- Antigravity MCP App plugin (`lceda-workbench`) with strict default CSP (plus standalone `<meta>` CSP) and single-file self-contained UI resource (`ui://lceda-workbench/app.html`).
- Offline PCB, schematic, panel, symbol, and footprint viewer powered by vendored `easyeda-viewer` (`v0.7.17`) and LeaferJS.
- Project scanner and chunked gzip loader supporting `.eprj3`, `.epro2`, `.zip`, `.esch2`, `.epcb2`, `.epan2`, `.esym2`, and `.elibz2`.
- Persistent canvas annotation store (`schemaVersion: 1`, `group`: `"schematic" | "pcb"`, `text` / `rectangle` / `circle`, pending/resolved status, replies, `<= 768 KiB`) and component selection sync.
- 4 model+app visible tools (`open_workbench` with optional `reload` and `aux_pane`/`global` entrypoints, `workbench_list_projects`, `workbench_get_annotations`, and `workbench_focus_components` with optional args and no duplicate `+` entrypoint) plus 9 app-only tools for loading, persistence, image export, and CLI actions.
- Safe `lceda-pro` / `easyeda-pro` CLI bridge using `execFile` argument arrays, strict action allowlisting, path/symlink/UNC validation, and automatic cleanup of headless sessions.
- Lean runtime packaging installing only `@modelcontextprotocol/sdk` and `zod` (`^4.6.6`) while bundling browser UI dependencies into `ui/dist/index.html`.
- Zero-dependency cross-platform plugin installer (`scripts/install.mjs`) supporting fresh-clone `--build`, canonicalized target/symlink/system-dir guards, shell-free `npm-cli.js` discovery, `--ignore-scripts`, and live MCP runtime verification.
- Bundled agent skill (`skills/lceda-workbench/SKILL.md`), always-on plugin rules (`rules/AGENTS.md`), dual-theme SVG logo (`assets/logo.svg`), Apache-2.0 `NOTICE`, and bilingual documentation (`README.md`, `README.zh-CN.md`).
