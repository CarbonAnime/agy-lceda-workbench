# CONTRACT.md — LCEDA Pro Workbench MCP & UI Interface Contract

This document is the single source of truth for `server/`, `ui/`, `tests/`, and `plugin-bundle`.

## 1. Plugin & MCP App Identity
- Plugin directory & `plugin.json` `name`: `lceda-workbench`
- `displayName`: `LCEDA Pro Workbench`
- `mcp_config.json` server key: `workbench` (Antigravity namespaces it as `lceda-workbench_workbench`)
- MCP App UI Resource URI: `ui://lceda-workbench/app.html`
- MCP App UI Resource MIME: `text/html;profile=mcp-app`
- Resource `_meta`: `{ "ui": { "prefersBorder": false } }` (strict default CSP: zero external `connectDomains`/`resourceDomains`/`frameDomains`)
- Server CLI flags:
  - `--data-dir=<path>` (or `--data-dir <path>`), defaults to `~/.gemini/antigravity/plugin_data/lceda-workbench`
  - `--html=<path>` (or `--html <path>`), defaults to `<PLUGIN_ROOT>/ui/dist/index.html`, overrideable via env `LCEDA_WORKBENCH_APP_HTML`
  - `--project-roots=<path1;path2>` optional override for testing (env `LCEDA_WORKBENCH_PROJECT_ROOTS`)
  - `--cli-path=<path>` optional override for testing (env `LCEDA_WORKBENCH_CLI_PATH`)

## 2. Error & Success Envelopes
All MCP tools return BOTH `content` (`[{ type: "text", text }]`) and `structuredContent`.
- Success: `structuredContent: { ok: true, ...payload }`
- Failure: `{ isError: true, content: [{ type: "text", text: "[CODE] message" }], structuredContent: { ok: false, code, error } }`
- Standard error codes: `INVALID_ARGS`, `PATH_DENIED`, `NOT_FOUND`, `FILE_TOO_LARGE`, `CLI_UNAVAILABLE`, `CLI_FAILED`, `LOAD_EXPIRED`, `INTERNAL_ERROR`.

## 3. Shared Data Shapes

### `CliStatus`
```ts
interface CliStatus {
  installed: boolean;
  distribution: "lceda-pro" | "easyeda-pro" | null;
  executable: string | null;
  version: string | null;
  onPath: boolean;
  mode: "ONLINE" | "HALF_OFFLINE" | "OFFLINE" | "UNKNOWN";
  doctor: {
    ok: boolean;
    connected: boolean;
    endpoint: string | null;
    bridgeVersion: string | null;
    versionMatch: boolean | null;
  } | null;
  checkedAt: string;
}
```

### `ProjectEntry`
```ts
interface ProjectEntry {
  id: string;            // stable sha256(normalizedPath).slice(0, 16)
  name: string;          // display name (folder/file basename without ext)
  path: string;          // absolute path with forward slashes
  kind: "eprj3" | "epro2" | "zip" | "esch2" | "epcb2" | "epan2" | "esym2" | "elibz2";
  updatedAt: string;     // ISO timestamp of newest file
  fileCount: number;
  totalBytes: number;
  rootLabel: string;     // e.g. "LCEDA-Pro/projects", "recent", "custom"
}
```

### `SelectionInfo`
```ts
interface SelectionInfo {
  documentId: string | null;
  documentTitle: string | null;
  docType: string | null;
  kind: string | null;
  designator: string | null;
  name: string | null;
  net: string | null;
  layer: string | null;
  footprint: string | null;
  value: string | null;
  id: string | null;
  bbox: { x: number; y: number; width: number; height: number } | null;
  attrs: Record<string, string>;
  updatedAt: string;
}
```

### `AnnotationSnapshot` (Compatible with `easyeda-viewer` v0.7.17 / annotation API v1.5.0, `schemaVersion: 1`)
```ts
interface AnnotationSnapshot {
  schemaVersion: 1;
  projectId: string;
  revision: string;
  documents: Array<{ id: string; nodeId: string; group: "schematic" | "pcb"; title: string }>;
  annotations: Array<{
    id: string;
    documentId: string;
    group: "schematic" | "pcb";
    type: "text" | "rectangle" | "circle";
    geometry: Record<string, number>; // text: {x,y}; rectangle/circle: {x,y,width,height} (circle width===height>0)
    text: string;
    creator: { id: string; name: string };
    createdAt: string;
    updatedAt: string;
    status: "pending" | "resolved";
    replies: Array<{ id: string; text: string; creator: { id: string; name: string }; createdAt: string }>;
  }>;
}
```

## 4. Model + App Visible Tools (4 tools)

### 4.1 `open_workbench`
- `_meta`:
  ```json
  {
    "ui": { "resourceUri": "ui://lceda-workbench/app.html" },
    "com.google.antigravity/ui": {
      "entrypoints": [
        { "type": "aux_pane", "title": "LCEDA Workbench", "hideFloatingComposer": true },
        { "type": "global", "title": "LCEDA Workbench" }
      ]
    }
  }
  ```
- `inputSchema` (all optional; must succeed with `{}`):
  - `projectPath?: string`
  - `docType?: "PCB" | "SCH_PAGE" | "SCH" | "PANEL" | "SYMBOL" | "FOOTPRINT"`
  - `highlightDesignators?: string[]`
  - `notice?: string`
  - `reload?: boolean`
- `structuredContent`:
  ```json
  {
    "ok": true,
    "event": "open_workbench",
    "pluginVersion": "1.0.0",
    "cli": {},
    "projects": [],
    "projectRoots": [],
    "activeProjectPath": "string | null",
    "docType": "string | null",
    "highlightDesignators": [],
    "notice": "string | null",
    "reload": false
  }
  ```
- Size invariant: response MUST remain compact (`< 128 KiB`), never embedding raw project files.

### 4.2 `workbench_list_projects`
- `inputSchema`: `{ extraDir?: string }`
- Returns `{ ok: true, projects: ProjectEntry[], projectRoots: string[], cli: CliStatus }` (trimmed to stay safely `< 128 KiB`; `extraDir` is scanned ephemerally and never added as a permanent session root).

### 4.3 `workbench_get_annotations`
- `inputSchema`: `{ projectPath?: string, projectId?: string, statusFilter?: "all" | "pending" | "resolved" }`
- Returns `{ ok: true, projectId, projectPath, annotations: AnnotationSnapshot | null, pendingCount, resolvedCount, selection: SelectionInfo | null, truncated?: boolean }` (bounded safely `< 512 KiB`).

### 4.4 `workbench_focus_components`
- `_meta`: `{ "ui": { "resourceUri": "ui://lceda-workbench/app.html" } }` (no duplicate `aux_pane` entrypoint so Antigravity's `"+"` menu shows one clean `"LCEDA Workbench"` entry).
- `inputSchema` (all optional so `{}` never throws validation errors): `{ projectPath?: string, designators?: string[], docType?: "PCB" | "SCH_PAGE" | "SCH" | "PANEL" | "SYMBOL" | "FOOTPRINT", notice?: string, reload?: boolean }`
- Pushes UI update to open workbench pane (`event: "focus_components"`, or falls back to default discovery view when `projectPath` is omitted) with `activeProjectPath`, `highlightDesignators`, `docType`, `notice`, `reload` (defaults to `true` when `projectPath` is supplied), `projects`, `projectRoots`, `cli`.

## 5. App-Only Tools (`_meta: { ui: { visibility: ["app"] } }`, 9 tools)

### 5.1 `app_list_projects`
- Input: `{ extraDir?: string, refreshCli?: boolean }`
- Output: `{ ok: true, projects: ProjectEntry[], projectRoots: string[], recentPaths: string[], cli: CliStatus }`

### 5.2 `app_load_project_meta`
- Input: `{ projectPath: string }`
- Reads project files from disk (supports `.eprj3` directory, `.epro2`, `.zip`, `.esch2`, `.epcb2`, `.epan2`, `.esym2`, `.elibz2`).
- Packs into a binary framed buffer (or JSON manifest + binary entries) compressed with `zlib.gzipSync`:
  - Packed payload format before gzip: UTF-8 JSON `{ "format": "lceda-pack-v1", "entries": [{ "path": string, "base64": string }] }` (simple, deterministic, fast to gunzip in browser with `fflate.gunzipSync` and decode into `Map<string, Uint8Array>`!).
- Splits compressed `Uint8Array` into chunks of at most `384 * 1024` raw bytes (base64 length `<= 512 KiB`, safely below MCP 1 MiB ceiling).
- Stores chunks in server in-memory LRU cache (`max 6 sessions`, TTL 10 min) keyed by `loadId`.
- Output:
  ```json
  {
    "ok": true,
    "loadId": "string",
    "projectId": "string",
    "projectName": "string",
    "projectPath": "string",
    "kind": "eprj3",
    "fingerprint": "sha256-hex",
    "updatedAt": "ISO",
    "fileCount": 12,
    "totalRawBytes": 123456,
    "totalCompressedBytes": 24567,
    "totalChunks": 1,
    "annotations": "AnnotationSnapshot | null",
    "selection": "SelectionInfo | null"
  }
  ```

### 5.3 `app_load_project_chunk`
- Input: `{ loadId: string, chunkIndex: number }`
- Output: `{ ok: true, loadId, chunkIndex, totalChunks, dataBase64: string }`

### 5.4 `app_check_project_changed`
- Input: `{ projectPath: string, fingerprint: string }`
- Output: `{ ok: true, changed: boolean, fingerprint: string, updatedAt: string, fileCount: number }`

### 5.5 `app_save_annotations`
- Input: `{ projectId: string, projectPath: string, snapshot: object }`
- Validates `projectPath` via `ProjectLoader` + item-level annotation structure (`schemaVersion === 1`, array `annotations`, valid `type`/`geometry`/`status`/`replies`, size `<= 768 KiB` so `CallToolResult` always stays below Antigravity's `1 MiB` cap), persists atomically under `${PLUGIN_DATA}/annotations/<safeId>.json`, updates project index.
- Output: `{ ok: true, projectId, savedAt: string, count: number, pendingCount: number }`

### 5.6 `app_save_selection`
- Input: `{ projectId: string, projectPath: string, selection: object | null }`
- Persists latest selection under `${PLUGIN_DATA}/annotations/<safeId>.selection.json`.
- Output: `{ ok: true, projectId, updatedAt: string }`

### 5.7 `app_cli_status`
- Input: `{}`
- Output: `{ ok: true, cli: CliStatus }`

### 5.8 `app_cli_action`
- Strictly allowlisted actions executed via `execFile` (NEVER `exec` / shell strings):
  - Input:
    ```ts
    {
      action:
        | "drc"
        | "export_bom"
        | "export_gerber"
        | "export_netlist"
        | "export_png"
        | "open_in_client"
        | "validate_file"
        | "switch_mode"
        | "update_component_attr",
      projectPath?: string,
      filePath?: string,
      docType?: "SCH" | "PCB",
      targetMode?: "offline" | "half_offline",
      designator?: string,
      attrKey?: "Name" | "Value" | "Designator" | "Manufacturer Part" | "Supplier Part" | "Comment",
      attrValue?: string,
    }
    ```
- Safety requirements:
  - Validate `projectPath` / `filePath` against allowed directories (no `..` traversal, exists on disk).
  - For session-based actions (`drc`, `export_*`, `update_component_attr`), open a headless session (`open --path <projectPath> --headless true`), execute fixed, audited JS template passing user parameters ONLY via `--args` JSON (never string-interpolating user input into JS source!), await persistence/consistency barrier when mutating, and ALWAYS `finally { session close --session <id> --destroy }`.
  - Never close or abort `origin: "user"` sessions.
  - `open_in_client`: opens a visible window via `open --path <projectPath> --headless false` (and detaches / leaves visible for user).
  - `validate_file`: runs `lceda-pro format validate --file <filePath>`.
  - `switch_mode`: runs `lceda-pro mode switch --target <targetMode>`.
- Output:
  ```json
  {
    "ok": true,
    "action": "string",
    "summary": "string",
    "artifacts": [{ "name": "string", "path": "string", "bytes": 1234 }],
    "details": {},
    "fingerprint": "string | null",
    "durationMs": 120
  }
  ```

### 5.9 `app_export_canvas_image`
- Input: `{ projectPath: string, fileName: string, format: "png" | "svg", dataBase64: string }`
- Sanitizes `fileName` (basename only, alnum/dash/underscore/dot, enforces `.png` or `.svg`), checks size `<= 15 MiB`, saves under `<projectDir>/exports/` (if `.eprj3` inside allowed roots) or `${PLUGIN_DATA}/exports/`.
- Output: `{ ok: true, path: string, bytes: number, format: "png" | "svg" }`

## 6. Path & Security Policy
- Allowed roots are:
  1. `APP_PROJECT_DIR` from `Documents/LCEDA-Pro/config.json` and `Documents/EasyEDA-Pro/config.json` (plus `Documents/LCEDA-Pro/example-projects` if present).
  2. Directories passed via `--project-roots` / `LCEDA_WORKBENCH_PROJECT_ROOTS`.
  3. Any user-supplied `projectPath` explicitly opened via `open_workbench` / `workbench_focus_components` (resolved with `fs.realpathSync` and restricted to existing supported project files/directories — never system dirs or sensitive dot-directories like `.ssh`, `.aws`, `.gnupg`, `.gemini/config`).
- Max project total uncompressed read size: `64 MiB`; max file count per `.eprj3`: `500` files.
- Never log secrets, never write outside allowed project roots or `${PLUGIN_DATA}`.
