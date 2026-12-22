# LCEDA Pro Workbench

English | [简体中文](README.zh-CN.md)

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![MCP App](https://img.shields.io/badge/Antigravity-MCP%20App-0E6E52.svg)](plugin.json)

Interactive visual PCB and schematic workbench plugin for **Google Antigravity**, embedding [`easyeda-viewer`](https://github.com/easyeda/easyeda-viewer) (`v0.7.17`, Apache-2.0) and bridging safely to the local **JLCEDA Pro** (`lceda-pro`) / **EasyEDA Pro** (`easyeda-pro`) desktop CLI.

Inspect `.eprj3` and `.epro2` designs inside Antigravity's side pane, leave canvas annotations directly on schematics or PCBs, let your AI agent read those annotations and execute verified CLI edits, and immediately refresh & highlight modified components — all offline with zero external network requests.

## Architecture

```mermaid
flowchart LR
  User["User in Antigravity"]
  Agent["Antigravity Agent"]
  Pane["Side Pane MCP App (ui://lceda-workbench/app.html)"]
  Server["MCP Server (server/index.mjs)"]
  Store["Annotation & Selection Store (PLUGIN_DATA)"]
  FS["Local Projects (.eprj3 / .epro2)"]
  CLI["lceda-pro / easyeda-pro CLI"]

  User <-->|"Inspect, annotate, select"| Pane
  User <-->|"Review & approve edits"| Agent
  Agent <-->|"4 model-visible tools"| Server
  Pane <-->|"9 app-only tools + chunked gzip"| Server
  Server <-->|"Atomic JSON writes"| Store
  Server -->|"Validated read-only scan & pack"| FS
  Server -->|"execFile allowlisted actions"| CLI
  Agent -->|"Source API edits, save & DRC"| CLI
  CLI <-->|"Session-safe sync"| FS
```

## Features

- **Self-contained vector canvas:** Single-file HTML bundle (`ui/dist/index.html`, `< 5 MiB`) embedding `easyeda-viewer` (`v0.7.17`) and LeaferJS with strict default CSP (plus standalone `<meta>` CSP) and zero external CDN calls.
- **Broad format support:** Opens `.eprj3` project folders, `.epro2`, `.zip`, `.esch2`, `.epcb2`, `.epan2`, `.esym2`, and `.elibz2` files via gzip-compressed chunked transfer (`<= 384 KiB` raw per chunk).
- **Canvas annotations & selection sync:** `schemaVersion: 1` annotations (`group`: `"schematic" | "pcb"`, types `text`, `rectangle`, `circle`) with `pending` / `resolved` status and reply threads, plus live component selection metadata stored atomically under `${PLUGIN_DATA}/annotations/`.
- **Agent-in-the-loop workflow:** Agent opens the workbench, reads pending annotations and selection, performs design edits via the official desktop CLI, and calls `workbench_focus_components` (or `open_workbench`) with `reload: true` to refresh and highlight changed designators.
- **Safe CLI bridge:** Detects `lceda-pro` or `easyeda-pro` desktop installations, queries bridge health and run mode (`ONLINE` / `HALF_OFFLINE` / `OFFLINE`), and runs strictly allowlisted actions (`drc`, `export_bom`, `export_gerber`, `export_netlist`, `export_png`, `open_in_client`, `validate_file`, `switch_mode`, `update_component_attr`).
- **Lean runtime install:** Browser UI packages (`@modelcontextprotocol/ext-apps`, `fflate`, `leafer-ui`) are build-time `devDependencies` compiled into `ui/dist/index.html`; installed plugin targets install only `@modelcontextprotocol/sdk` and `zod` (`^4.6.6`).
- **Canvas export:** Exports `png` or `svg` snapshots (up to `15 MiB`) into `<projectDir>/exports/` or `${PLUGIN_DATA}/exports/`.

## Requirements

- **Google Antigravity** desktop app with MCP App plugin support.
- **Node.js `>= 20.0.0`** (with `npm`).
- **JLCEDA Pro (`lceda-pro`) or EasyEDA Pro (`easyeda-pro`) desktop client:**
  - Visual viewing and canvas annotations work **without** the CLI installed or running.
  - CLI features require desktop Pro **`>= 4.1.70`**.
  - Recommended **`4.1.118+` / `4.1.128`** for full async Source APIs and wait/persistence barriers.

## Installation

Install directly from a fresh clone into `~/.gemini/config/plugins/lceda-workbench` (automatically installs build dependencies if `node_modules` is absent, builds `ui/dist/index.html`, installs lean production dependencies with `--ignore-scripts`, and verifies MCP server startup):

```bash
git clone https://github.com/CarbonAnime/agy-lceda-workbench.git
cd agy-lceda-workbench
node scripts/install.mjs --build
```

Or run the build and install steps explicitly:

```bash
npm ci
npm run build:ui
node scripts/install.mjs
```

### Installer Options

```text
node scripts/install.mjs [--target=<dir>] [--build] [--link-deps] [--skip-npm] [--help]
```

- `--target=<dir>` — Install to a custom plugin directory instead of `~/.gemini/config/plugins/lceda-workbench` (symlinked targets, repository paths, home root, UNC paths, and OS system directories are rejected).
- `--build` — Install repository dependencies via `npm ci` if `node_modules` is missing, then run `npm run build:ui` before copying runtime files.
- `--link-deps` — Symlink (POSIX) or junction (Windows) repository `node_modules` instead of running `npm ci --omit=dev --ignore-scripts`.
- `--skip-npm` — Copy runtime files only without installing production dependencies or running the live server smoke verification.

The installer copies **only** runtime files (`plugin.json`, `mcp_config.json`, `package.json`, `package-lock.json`, `LICENSE`, `NOTICE`, `README*.md`, `assets/`, `skills/`, `rules/`, `server/`, and `ui/dist/index.html`) — never `.git`, `tests/`, `vendor/`, or `ui/src/`. Unless `--skip-npm` is passed, it verifies the installed server end-to-end with a live MCP `initialize` and `ui://lceda-workbench/app.html` read check.

After installing, open `[lceda-workbench](customization://lceda-workbench)` in Antigravity to confirm the plugin is enabled. If the newly installed directory does not yet appear in the UI cache, refresh or restart the Antigravity desktop app.

### Starter Prompts

- `打开 LCEDA 工作台并列出我最近的 PCB / 原理图工程`
- `读取当前工程的画布批注与选中器件，给出修改方案`
- `运行 DRC 检查，并在侧边栏刷新高亮受影响的器件`

## MCP Tools Reference

UI Resource: `ui://lceda-workbench/app.html` (`text/html;profile=mcp-app`, `prefersBorder: false`).
Server key in `mcp_config.json`: `workbench` (namespaced in Antigravity as `lceda-workbench_workbench`).

### Model + App Visible Tools (4)

| Tool | Purpose |
| --- | --- |
| `open_workbench` | Declares `aux_pane` (`hideFloatingComposer: true`) + `global` entrypoints. Opens or refreshes the side pane with optional `projectPath`, `docType`, `highlightDesignators`, `notice`, and `reload`. Works with `{}` (`< 128 KiB`). |
| `workbench_list_projects` | Scans configured project roots (plus optional ephemeral `extraDir`) and returns trimmed project metadata (`< 128 KiB`) plus `CliStatus`. |
| `workbench_get_annotations` | Retrieves persisted annotations (`statusFilter`: `"all" \| "pending" \| "resolved"`) and latest component selection (bounded `< 512 KiB` with optional `truncated` flag). |
| `workbench_focus_components` | Pushes a reload and designator highlight update to the open workbench pane (all inputs optional so `{}` returns a default view; no duplicate `+` menu entrypoint; `reload` defaults to `true` when `projectPath` is provided). |

### App-Only Tools (9)

| Tool | Purpose |
| --- | --- |
| `app_list_projects` | Refresh project list, recent paths, project roots, and CLI status for the UI. |
| `app_load_project_meta` | Pack, gzip-compress, fingerprint, and cache project files for chunked loading. |
| `app_load_project_chunk` | Stream compressed chunks (`<= 384 KiB` raw / `<= 512 KiB` base64) to the UI. |
| `app_check_project_changed` | Compare the current disk fingerprint against the loaded version. |
| `app_save_annotations` | Validate `projectPath` + item-level annotation schema and atomically persist `AnnotationSnapshot` (`<= 768 KiB`). |
| `app_save_selection` | Validate `projectPath` and persist the latest selected component (`SelectionInfo`). |
| `app_cli_status` | Query detected CLI edition, version, bridge health, and run mode. |
| `app_cli_action` | Execute an allowlisted CLI action (`drc`, `export_bom`, `export_gerber`, `export_netlist`, `export_png`, `open_in_client`, `validate_file`, `switch_mode`, `update_component_attr`). |
| `app_export_canvas_image` | Save a sanitized `.png` or `.svg` snapshot (`<= 15 MiB`) to `exports/`. |

### Server CLI Flags

The server accepts `--data-dir=<path>` (default `~/.gemini/antigravity/plugin_data/lceda-workbench`), `--html=<path>` (env `LCEDA_WORKBENCH_APP_HTML`), `--project-roots=<p1;p2>` (env `LCEDA_WORKBENCH_PROJECT_ROOTS`), and `--cli-path=<path>` (env `LCEDA_WORKBENCH_CLI_PATH`).

## Security Model

- **No shell interpolation:** CLI invocations use `execFile` argument arrays only (`shell: false`), never `exec`, `cmd.exe`, or concatenated shell strings; `scripts/install.mjs` resolves `npm-cli.js` directly without spawning `cmd.exe` and installs runtime dependencies with `--ignore-scripts`.
- **Allowlisted actions & templates:** `app_cli_action` runs fixed, audited JS templates with user inputs passed solely via `--args` JSON.
- **Session safety:** Headless sessions created by the bridge are always destroyed in `finally`; `origin: "user"` desktop sessions are never closed or aborted.
- **Path confinement:** Paths are resolved with `fs.realpathSync`, checked against traversal, symlinks, and Windows UNC/device paths, and restricted to configured `APP_PROJECT_DIR` roots, `--project-roots`, or explicitly opened project files — excluding system directories, sensitive dot-directories (`.ssh`, `.aws`, `.gnupg`, `.gemini/config`), and sensitive files (`.env*`, `*.pem`, `*.key`, etc.). Export targets re-verify realpath containment after directory creation.
- **Strict resource & CSP limits:** `64 MiB` max uncompressed project size, `500` files max per `.eprj3`, `768 KiB` max persisted annotations, `15 MiB` max canvas export, strict default Antigravity CSP with zero external `connectDomains`/`resourceDomains`/`frameDomains`, and a matching standalone `<meta>` CSP.

## Limitations

- **Read-only visual canvas:** The embedded viewer renders designs and stores annotations, but does not edit copper or schematic geometry directly. Edits follow the hybrid workflow: annotate in pane → agent applies CLI edit → pane reloads & highlights.
- **Complex manual layout:** Interactive trace routing, copper pour tuning, push-and-shove placement, and 3D inspection still require the desktop JLCEDA Pro / EasyEDA Pro client (`open_in_client`).
- **Edition requirements:** The browser edition of EasyEDA has no CLI, and legacy 6.x standard editions (`lceda.exe` / `easyeda.exe`) are unsupported.
- **CLI version drift:** EasyEDA Pro / JLCEDA Pro CLI commands and Source APIs evolve between releases. Always confirm exact signatures with the installed client's `--help` and progressive `doc` queries.

## Development & Verification

```bash
npm run check:server   # Syntax-check all server modules
npm run build:ui       # Type-check and build ui/dist/index.html
npm test               # Run node --test suite
```

## License & Attribution

Licensed under the [Apache License, Version 2.0](LICENSE). Third-party attributions are listed in [NOTICE](NOTICE), including `easyeda/easyeda-viewer` (`v0.7.17`, Apache-2.0, original license preserved in `vendor/easyeda-viewer/LICENSE` and compiled into `ui/dist/index.html`), LeaferJS, fflate, `@modelcontextprotocol/ext-apps`, `@modelcontextprotocol/sdk`, `zod`, and inline Lucide / Feather SVG icons.

EasyEDA, JLCEDA, and 嘉立创EDA are trademarks of their respective owners. This project is an independent community integration and is not officially affiliated with or endorsed by EasyEDA or JLCPCB.
