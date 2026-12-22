import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { AnnotationStore, StoreError, toForwardSlashes } from "./annotation-store.mjs";
import { ProjectLoader } from "./project-loader.mjs";
import { CliBridge, ALLOWED_CLI_ACTIONS, ALLOWED_ATTR_KEYS } from "./cli-bridge.mjs";
import { ProjectWatcher } from "./watcher.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

const APP_URI = "ui://lceda-workbench/app.html";
const APP_MIME = "text/html;profile=mcp-app";
const MAX_OPEN_RESPONSE_BYTES = 120 * 1024; // Stay safely under 128 KiB ceiling
const MAX_APP_LIST_RESPONSE_BYTES = 512 * 1024; // Stay safely under 1 MiB MCP ceiling
const SHUTDOWN_HARD_EXIT_MS = 6000;

const PLUGIN_VERSION = (() => {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8"));
    return String(manifest.version || "1.0.0").trim() || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

const DOC_TYPE_ENUM = z.enum(["PCB", "SCH_PAGE", "SCH", "PANEL", "SYMBOL", "FOOTPRINT"]);
const CLI_ACTION_ENUM = z.enum(ALLOWED_CLI_ACTIONS);
const ATTR_KEY_ENUM = z.enum(ALLOWED_ATTR_KEYS);

function splitProjectRoots(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(";")
    .flatMap((part) => (process.platform !== "win32" ? part.split(path.delimiter) : [part]))
    .map((s) => s.trim())
    .filter(Boolean);
}

function hasFlagValue(argv, index) {
  return index + 1 < argv.length && typeof argv[index + 1] === "string" && !argv[index + 1].startsWith("--");
}

function parseArgs(argv) {
  const opts = {
    dataDir: path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "lceda-workbench"),
    htmlPath: path.join(PLUGIN_ROOT, "ui", "dist", "index.html"),
    projectRoots: [],
    cliPath: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--data-dir=")) {
      opts.dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--data-dir" && hasFlagValue(argv, i)) {
      opts.dataDir = argv[++i];
    } else if (arg.startsWith("--html=")) {
      opts.htmlPath = arg.slice("--html=".length);
    } else if (arg === "--html" && hasFlagValue(argv, i)) {
      opts.htmlPath = argv[++i];
    } else if (arg.startsWith("--project-roots=")) {
      opts.projectRoots.push(...splitProjectRoots(arg.slice("--project-roots=".length)));
    } else if (arg === "--project-roots" && hasFlagValue(argv, i)) {
      opts.projectRoots.push(...splitProjectRoots(argv[++i]));
    } else if (arg.startsWith("--cli-path=")) {
      opts.cliPath = arg.slice("--cli-path=".length) || null;
    } else if (arg === "--cli-path" && hasFlagValue(argv, i)) {
      opts.cliPath = argv[++i] || null;
    }
  }

  if (process.env.LCEDA_WORKBENCH_APP_HTML) {
    opts.htmlPath = process.env.LCEDA_WORKBENCH_APP_HTML;
  }
  if (opts.projectRoots.length === 0 && process.env.LCEDA_WORKBENCH_PROJECT_ROOTS) {
    opts.projectRoots = splitProjectRoots(process.env.LCEDA_WORKBENCH_PROJECT_ROOTS);
  }
  if (!opts.cliPath && process.env.LCEDA_WORKBENCH_CLI_PATH) {
    opts.cliPath = process.env.LCEDA_WORKBENCH_CLI_PATH;
  }

  return opts;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function loadAppHtml(htmlPath) {
  if (htmlPath && fs.existsSync(htmlPath)) {
    return fs.readFileSync(htmlPath, "utf8");
  }
  const safePath = escapeHtml(htmlPath || "ui/dist/index.html");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LCEDA Pro Workbench</title><style>body{font-family:system-ui,-apple-system,sans-serif;margin:0;padding:2rem;background:#0e1116;color:#e6edf3;line-height:1.5}code{background:#1c2128;padding:0.15rem 0.35rem;border-radius:4px}</style></head><body><h1>LCEDA Pro Workbench</h1><p>UI bundle has not been built yet. Run <code>npm run build:ui</code> to build <code>${safePath}</code>.</p></body></html>`;
}

function sanitizeErrorMessage(msg) {
  const clean = String(msg || "Operation failed")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/(bearer\s+)[a-zA-Z0-9._-]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
    .trim();
  return clean.length > 1500 ? `${clean.slice(0, 1497)}...` : clean;
}

function stripCodePrefix(msg) {
  return String(msg || "").replace(/^\[[A-Z0-9_]+\]\s*/, "");
}

function inferErrorCode(err) {
  if (err instanceof StoreError && err.code) {
    return err.code;
  }
  if (err && typeof err.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(err.code)) {
    return err.code;
  }
  const msg = String(err?.message || err || "");
  const m = /^\[([A-Z0-9_]+)\]\s*/.exec(msg);
  if (m) return m[1];
  if (err?.code === "ENOENT") return "NOT_FOUND";
  if (err?.code === "EACCES" || err?.code === "EPERM") return "PATH_DENIED";
  return "INTERNAL_ERROR";
}

function okEnvelope(text, payload) {
  return {
    content: [{ type: "text", text }],
    structuredContent: {
      ok: true,
      ...payload,
    },
  };
}

function errorEnvelope(code, message) {
  const cleanMsg = sanitizeErrorMessage(stripCodePrefix(message)) || "Operation failed";
  return {
    isError: true,
    content: [{ type: "text", text: `[${code}] ${cleanMsg}` }],
    structuredContent: {
      ok: false,
      code,
      error: cleanMsg,
    },
  };
}

function wrapTool(handler) {
  return async (args = {}) => {
    try {
      return await handler(args);
    } catch (err) {
      const code = inferErrorCode(err);
      const rawMessage = err?.message ? String(err.message) : String(err || "Unknown error");
      return errorEnvelope(code, rawMessage);
    }
  };
}

function trimProjectsForBudget(payload, maxBytes = MAX_OPEN_RESPONSE_BYTES) {
  let json = JSON.stringify(payload);
  if (Buffer.byteLength(json, "utf8") <= maxBytes) {
    return payload;
  }
  const trimmed = { ...payload, projects: Array.isArray(payload.projects) ? [...payload.projects] : [] };
  while (trimmed.projects.length > 0 && Buffer.byteLength(JSON.stringify(trimmed), "utf8") > maxBytes) {
    trimmed.projects.pop();
  }
  return trimmed;
}

function formatProjectsSummary(projects, cli, activeProjectPath) {
  const cliLine = cli.installed
    ? `${cli.distribution || "CLI"} ${cli.version || "unknown"} (${cli.mode}${cli.doctor?.connected ? ", connected" : ", disconnected"})`
    : "CLI not detected";
  const lines = [
    `LCEDA Pro Workbench ready — ${projects.length} project(s) discovered.`,
    `CLI: ${cliLine}`,
  ];
  if (activeProjectPath) {
    lines.push(`Active project: ${activeProjectPath}`);
  }
  return lines.join("\n");
}

const opts = parseArgs(process.argv.slice(2));
const annotationStore = new AnnotationStore(opts.dataDir);
const projectLoader = new ProjectLoader({
  dataDir: opts.dataDir,
  projectRoots: opts.projectRoots,
  annotationStore,
});
const watcher = new ProjectWatcher({
  computeFingerprint: (projectPath) => projectLoader.computeFingerprint(projectPath),
});
const cliBridge = new CliBridge({
  cliPath: opts.cliPath,
  projectLoader,
  dataDir: opts.dataDir,
});

const server = new McpServer(
  {
    name: "lceda-workbench",
    version: PLUGIN_VERSION,
  },
  {
    capabilities: {
      resources: {},
      tools: {},
    },
  }
);

// UI Resource
server.registerResource(
  "lceda-workbench-ui",
  APP_URI,
  {
    title: "LCEDA Pro Workbench",
    description:
      "Interactive visual PCB & schematic workbench for JLCEDA Pro / EasyEDA Pro projects (.eprj3 / .epro2).",
    mimeType: APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: loadAppHtml(opts.htmlPath),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  })
);

// =============================================================================
// Model + App Visible Tools (4 tools)
// =============================================================================

// 4.1 open_workbench
server.registerTool(
  "open_workbench",
  {
    title: "LCEDA Workbench",
    description:
      "Open or refresh the interactive LCEDA Pro Workbench side pane for viewing .eprj3/.epro2 schematics and PCBs, reviewing annotations, and running CLI automation.",
    inputSchema: {
      projectPath: z.string().optional().describe("Optional absolute path to a project folder or supported file"),
      docType: DOC_TYPE_ENUM.optional().describe("Optional document type to open initially"),
      highlightDesignators: z
        .array(z.string())
        .optional()
        .describe("Optional component designators to highlight on load (e.g. ['U1', 'R12'])"),
      notice: z.string().optional().describe("Optional status banner message for the workbench UI"),
      reload: z.boolean().optional().describe("Optional flag to force reloading the project from disk (default: false)"),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "LCEDA Workbench", hideFloatingComposer: true },
          { type: "global", title: "LCEDA Workbench" },
        ],
      },
    },
  },
  wrapTool(async ({ projectPath, docType, highlightDesignators, notice, reload = false } = {}) => {
    let activeProjectPath = null;
    if (projectPath && projectPath.trim()) {
      activeProjectPath = projectLoader.allowExplicitProject(projectPath);
    }

    const [{ projects, projectRoots }, cli] = await Promise.all([
      Promise.resolve(projectLoader.listProjects()),
      cliBridge.getStatus(),
    ]);

    const payload = trimProjectsForBudget({
      event: "open_workbench",
      pluginVersion: PLUGIN_VERSION,
      cli,
      projects,
      projectRoots,
      activeProjectPath,
      docType: docType || null,
      highlightDesignators: Array.isArray(highlightDesignators) ? highlightDesignators : [],
      notice: notice || null,
      reload: Boolean(reload),
    });

    return okEnvelope(formatProjectsSummary(payload.projects, cli, activeProjectPath), payload);
  })
);

// 4.2 workbench_list_projects
server.registerTool(
  "workbench_list_projects",
  {
    title: "List LCEDA Projects",
    description:
      "Discover available JLCEDA Pro / EasyEDA Pro projects (.eprj3, .epro2, .zip, .esch2, .epcb2, etc.) and report local CLI bridge status.",
    inputSchema: {
      extraDir: z.string().optional().describe("Optional extra directory to scan ephemerally for projects"),
    },
  },
  wrapTool(async ({ extraDir } = {}) => {
    const [{ projects, projectRoots }, cli] = await Promise.all([
      Promise.resolve(projectLoader.listProjects({ extraDir })),
      cliBridge.getStatus(),
    ]);
    const payload = trimProjectsForBudget({ projects, projectRoots, cli });
    return okEnvelope(
      `Found ${payload.projects.length} project(s) across ${payload.projectRoots.length} root(s).`,
      payload
    );
  })
);

// 4.3 workbench_get_annotations
server.registerTool(
  "workbench_get_annotations",
  {
    title: "Get Workbench Annotations",
    description:
      "Read persisted canvas annotations and the latest selected component for a project before planning or applying design edits.",
    inputSchema: {
      projectPath: z.string().optional().describe("Absolute path to the project"),
      projectId: z.string().optional().describe("Project ID (16-char hex)"),
      statusFilter: z
        .enum(["all", "pending", "resolved"])
        .optional()
        .describe("Filter annotations by status (default: 'all')"),
    },
  },
  wrapTool(async ({ projectPath, projectId, statusFilter = "all" } = {}) => {
    const result = annotationStore.getAnnotations({ projectPath, projectId, statusFilter });
    const count = result.annotations ? result.annotations.annotations.length : 0;
    const selLabel = result.selection?.designator
      ? ` Selected: ${result.selection.designator}.`
      : "";
    const truncLabel = result.truncated ? " (truncated to fit payload budget)" : "";
    return okEnvelope(
      `Annotations (${statusFilter}): ${count} item(s) [pending=${result.pendingCount}, resolved=${result.resolvedCount}]${truncLabel}.${selLabel}`,
      result
    );
  })
);

// 4.4 workbench_focus_components
server.registerTool(
  "workbench_focus_components",
  {
    title: "Focus Workbench Components",
    description:
      "Push a refresh and component highlight update to the open LCEDA Pro Workbench pane after inspecting or modifying a project.",
    inputSchema: {
      projectPath: z.string().optional().describe("Absolute path to the project"),
      designators: z.array(z.string()).optional().describe("Component designators to highlight (e.g. ['R1', 'C5'])"),
      docType: DOC_TYPE_ENUM.optional().describe("Optional document type to switch to"),
      notice: z.string().optional().describe("Optional banner notice summarizing what changed"),
      reload: z.boolean().optional().describe("Whether to reload the project from disk (default: true when projectPath is set)"),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
    },
  },
  wrapTool(async ({ projectPath, designators, docType, notice, reload } = {}) => {
    const [{ projects, projectRoots }, cli] = await Promise.all([
      Promise.resolve(projectLoader.listProjects()),
      cliBridge.getStatus(),
    ]);

    const highlightDesignators = Array.isArray(designators) ? designators : [];

    if (!projectPath || !projectPath.trim()) {
      const payload = trimProjectsForBudget({
        event: "open_workbench",
        pluginVersion: PLUGIN_VERSION,
        cli,
        projects,
        projectRoots,
        activeProjectPath: null,
        docType: docType || null,
        highlightDesignators,
        notice: notice || null,
        reload: Boolean(reload),
      });
      return okEnvelope(formatProjectsSummary(payload.projects, cli, null), payload);
    }

    const activeProjectPath = projectLoader.allowExplicitProject(projectPath);
    const effectiveReload = reload !== undefined ? Boolean(reload) : true;
    const payload = trimProjectsForBudget({
      event: "focus_components",
      activeProjectPath,
      highlightDesignators,
      docType: docType || null,
      notice: notice || null,
      reload: effectiveReload,
      projects,
      projectRoots,
      cli,
    });

    const targetList = highlightDesignators.length > 0 ? highlightDesignators.join(", ") : "(none)";
    return okEnvelope(
      `Focused ${targetList} in ${toForwardSlashes(activeProjectPath)}${effectiveReload ? " (reload requested)" : ""}.`,
      payload
    );
  })
);

// =============================================================================
// App-Only Tools (_meta.ui.visibility: ["app"], 9 tools)
// =============================================================================

const APP_ONLY_META = {
  ui: {
    visibility: ["app"],
  },
};

// 5.1 app_list_projects
server.registerTool(
  "app_list_projects",
  {
    title: "App: List Projects",
    description: "List discovered projects, roots, recent paths, and local CLI status for the workbench UI.",
    inputSchema: {
      extraDir: z.string().optional(),
      refreshCli: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  wrapTool(async ({ extraDir, refreshCli = false } = {}) => {
    const [{ projects, projectRoots, recentPaths }, cli] = await Promise.all([
      Promise.resolve(projectLoader.listProjects({ extraDir })),
      cliBridge.getStatus({ refresh: refreshCli }),
    ]);
    const payload = trimProjectsForBudget(
      { projects, projectRoots, recentPaths, cli },
      MAX_APP_LIST_RESPONSE_BYTES
    );
    return okEnvelope(`Listed ${payload.projects.length} project(s).`, payload);
  })
);

// 5.2 app_load_project_meta
server.registerTool(
  "app_load_project_meta",
  {
    title: "App: Load Project Meta",
    description: "Pack, gzip, and cache a project for chunked transfer to the workbench viewer UI.",
    inputSchema: {
      projectPath: z.string().min(1),
    },
    _meta: APP_ONLY_META,
  },
  wrapTool(async ({ projectPath }) => {
    const meta = projectLoader.createLoadSession(projectPath);
    const ann = annotationStore.getAnnotations({
      projectId: meta.projectId,
      projectPath: meta.projectPath,
    });
    return okEnvelope(
      `Prepared ${meta.projectName} (${meta.fileCount} files, ${meta.totalChunks} chunk(s), ${meta.totalCompressedBytes} compressed bytes).`,
      {
        ...meta,
        annotations: ann.annotations,
        selection: ann.selection,
      }
    );
  })
);

// 5.3 app_load_project_chunk
server.registerTool(
  "app_load_project_chunk",
  {
    title: "App: Load Project Chunk",
    description: "Retrieve one base64-encoded gzipped project chunk from the server LRU cache.",
    inputSchema: {
      loadId: z.string().min(1),
      chunkIndex: z.number().int().min(0),
    },
    _meta: APP_ONLY_META,
  },
  wrapTool(async ({ loadId, chunkIndex }) => {
    const chunk = projectLoader.getLoadChunk(loadId, chunkIndex);
    return okEnvelope(
      `Chunk ${chunk.chunkIndex + 1}/${chunk.totalChunks} for load ${chunk.loadId}.`,
      chunk
    );
  })
);

// 5.4 app_check_project_changed
server.registerTool(
  "app_check_project_changed",
  {
    title: "App: Check Project Changed",
    description: "Compare the current disk fingerprint of a project against the loaded fingerprint.",
    inputSchema: {
      projectPath: z.string().min(1),
      fingerprint: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  wrapTool(async ({ projectPath, fingerprint }) => {
    const result = watcher.check(projectPath, fingerprint);
    return okEnvelope(
      result.changed ? "Project has changed on disk." : "Project is up to date.",
      result
    );
  })
);

// 5.5 app_save_annotations
server.registerTool(
  "app_save_annotations",
  {
    title: "App: Save Annotations",
    description: "Atomically persist an AnnotationSnapshot (schemaVersion 1) for a project.",
    inputSchema: {
      projectId: z.string().min(1),
      projectPath: z.string().min(1),
      snapshot: z.looseObject({}),
    },
    _meta: APP_ONLY_META,
  },
  wrapTool(async ({ projectId, projectPath, snapshot }) => {
    const validPath = toForwardSlashes(projectLoader.validateProjectPath(projectPath));
    const saved = annotationStore.saveAnnotations({ projectId, projectPath: validPath, snapshot });
    return okEnvelope(
      `Saved ${saved.count} annotation(s) (${saved.pendingCount} pending) for ${saved.projectId}.`,
      saved
    );
  })
);

// 5.6 app_save_selection
server.registerTool(
  "app_save_selection",
  {
    title: "App: Save Selection",
    description: "Persist the latest selected component/primitive info for a project.",
    inputSchema: {
      projectId: z.string().min(1),
      projectPath: z.string().min(1),
      selection: z.looseObject({}).nullable(),
    },
    _meta: APP_ONLY_META,
  },
  wrapTool(async ({ projectId, projectPath, selection }) => {
    const validPath = toForwardSlashes(projectLoader.validateProjectPath(projectPath));
    const saved = annotationStore.saveSelection({ projectId, projectPath: validPath, selection });
    return okEnvelope(`Saved selection for ${saved.projectId}.`, saved);
  })
);

// 5.7 app_cli_status
server.registerTool(
  "app_cli_status",
  {
    title: "App: CLI Status",
    description: "Query local lceda-pro / easyeda-pro CLI installation, bridge connection, and run mode.",
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  wrapTool(async () => {
    const cli = await cliBridge.getStatus();
    return okEnvelope(
      cli.installed
        ? `${cli.distribution} ${cli.version || ""} (${cli.mode}, connected=${Boolean(cli.doctor?.connected)})`
        : "CLI not installed or unavailable.",
      { cli }
    );
  })
);

// 5.8 app_cli_action
server.registerTool(
  "app_cli_action",
  {
    title: "App: CLI Action",
    description: "Execute a strictly allowlisted lceda-pro / easyeda-pro CLI action without shell interpolation.",
    inputSchema: {
      action: CLI_ACTION_ENUM,
      projectPath: z.string().optional(),
      filePath: z.string().optional(),
      docType: z.enum(["SCH", "PCB"]).optional(),
      targetMode: z.enum(["offline", "half_offline"]).optional(),
      designator: z.string().optional(),
      attrKey: ATTR_KEY_ENUM.optional(),
      attrValue: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  wrapTool(async (params) => {
    const res = await cliBridge.runCliAction(params);
    if (!res.ok) {
      return errorEnvelope(res.code || "CLI_FAILED", res.error || "CLI action failed");
    }
    const { ok: _ok, ...rest } = res;
    return okEnvelope(res.summary || `Completed ${res.action}.`, rest);
  })
);

// 5.9 app_export_canvas_image
server.registerTool(
  "app_export_canvas_image",
  {
    title: "App: Export Canvas Image",
    description: "Safely write a rendered PNG or SVG canvas export into the project or plugin exports directory.",
    inputSchema: {
      projectPath: z.string().min(1),
      fileName: z.string().min(1),
      format: z.enum(["png", "svg"]),
      dataBase64: z.string().min(1),
    },
    _meta: APP_ONLY_META,
  },
  wrapTool(async ({ projectPath, fileName, format, dataBase64 }) => {
    const saved = projectLoader.saveCanvasImage({ projectPath, fileName, format, dataBase64 });
    return okEnvelope(`Exported ${saved.format.toUpperCase()} (${saved.bytes} bytes) to ${saved.path}.`, saved);
  })
);

// Graceful shutdown with 6s hard-exit guard
let shuttingDown = false;
async function gracefulShutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const hardExitTimer = setTimeout(() => {
    process.exit(exitCode);
  }, SHUTDOWN_HARD_EXIT_MS);
  if (typeof hardExitTimer.unref === "function") {
    hardExitTimer.unref();
  }
  try {
    watcher.close();
    await cliBridge.close().catch(() => {});
    await server.close().catch(() => {});
  } finally {
    clearTimeout(hardExitTimer);
    process.exit(exitCode);
  }
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    gracefulShutdown(0);
  });
}

process.stdin.on("end", () => {
  gracefulShutdown(0);
});
process.stdin.on("close", () => {
  gracefulShutdown(0);
});

const transport = new StdioServerTransport();
await server.connect(transport);
