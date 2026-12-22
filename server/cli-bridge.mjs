import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toForwardSlashes, StoreError } from "./annotation-store.mjs";
import {
  ProjectLoader,
  EASYEDA_DOCHEAD_SOURCE_EXTS,
  isWithinDir,
  isSensitivePath,
  isSystemDirectory,
  isEprj3Directory,
} from "./project-loader.mjs";

export const ALLOWED_CLI_ACTIONS = [
  "drc",
  "export_bom",
  "export_gerber",
  "export_netlist",
  "export_png",
  "open_in_client",
  "validate_file",
  "switch_mode",
  "update_component_attr",
];

export const ALLOWED_ATTR_KEYS = [
  "Name",
  "Value",
  "Designator",
  "Manufacturer Part",
  "Supplier Part",
  "Comment",
];

const STATUS_CACHE_TTL_MS = 5000;
const PROBE_TIMEOUT_MS = 10000;
const ACTION_TIMEOUT_MS = 90000;
const CLOSE_DRAIN_CAP_MS = 5000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_FALLBACK_ARTIFACT_BYTES = 10 * 1024 * 1024;
const UNSUPPORTED_VALIDATE_ARCHIVE_EXTS = new Set([".epro2", ".zip"]);

const ALLOWED_ACTION_SET = new Set(ALLOWED_CLI_ACTIONS);
const ALLOWED_ATTR_KEY_SET = new Set(ALLOWED_ATTR_KEYS);
const ALLOWED_TARGET_MODES = new Set(["offline", "half_offline"]);
const ALLOWED_DOC_TYPES = new Set(["SCH", "PCB"]);
const JS_SCRIPT_EXT_RE = /\.(mjs|cjs|js)$/i;
const SHELL_WRAPPER_EXT_RE = /\.(cmd|bat)$/i;
const VERSION_HEADER_RE = /(?:JLCEDA|EasyEDA|LCEDA)\s+Pro\s+([0-9]+\.[0-9]+\.[0-9]+(?:\.[a-zA-Z0-9]+)?)/i;
const VERSION_FALLBACK_RE = /\bv?([0-9]+\.[0-9]+\.[0-9]+(?:\.[a-zA-Z0-9]+)?)\b/;

// Fixed, audited invoke snippets. User input is NEVER interpolated into these strings;
// all parameters enter strictly via `--args` JSON and are read as `__CLI__.args`.
const JS_SNIPPETS = Object.freeze({
  drc_sch: `
const proj = await eda.dmt_Project.getCurrentProjectInfo();
if (proj && proj.uuid && typeof eda.dmt_Project.waitForReady === "function") {
  const ready = await eda.dmt_Project.waitForReady(proj.uuid, 30000);
  if (ready === false) throw new Error("PROJECT_READY_TIMEOUT: Project failed to become ready");
}
const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
if (!Array.isArray(pages) || pages.length === 0) {
  throw new Error("NO_SCHEMATIC: Project contains no schematic pages");
}
if (!pages[0].uuid) {
  throw new Error("NO_SCHEMATIC: First schematic page has no UUID");
}
const tab = await eda.dmt_EditorControl.openDocument(pages[0].uuid);
if (!tab) {
  throw new Error("OPEN_DOCUMENT_FAILED: Failed to open schematic page");
}
if (typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
  const docReady = await eda.dmt_EditorControl.waitForDocumentReady(tab, 30000);
  if (docReady === false) throw new Error("DOCUMENT_READY_TIMEOUT: Schematic page failed to become ready");
}
if (typeof eda.sch_Document?.waitForAllDocsConsistent === "function") {
  const cons = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 30000 });
  if (cons && cons.ok === false && cons.timeout) {
    throw new Error("DOCS_CONSISTENT_TIMEOUT: Schematic documents did not reach consistency");
  }
}
const result = await eda.sch_Drc.check(true, false, true);
const passed = result === true || (Array.isArray(result) && result.length === 0);
const issues = Array.isArray(result) ? result : [];
return { docType: "SCH", passed, count: issues.length || (passed ? 0 : 1), issues: issues.slice(0, 200) };
`.trim(),

  drc_pcb: `
const proj = await eda.dmt_Project.getCurrentProjectInfo();
if (proj && proj.uuid && typeof eda.dmt_Project.waitForReady === "function") {
  const ready = await eda.dmt_Project.waitForReady(proj.uuid, 30000);
  if (ready === false) throw new Error("PROJECT_READY_TIMEOUT: Project failed to become ready");
}
const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
if (!Array.isArray(pcbs) || pcbs.length === 0) {
  throw new Error("NO_PCB: Project contains no PCB document");
}
if (!pcbs[0].uuid) {
  throw new Error("NO_PCB: First PCB document has no UUID");
}
const tab = await eda.dmt_EditorControl.openDocument(pcbs[0].uuid);
if (!tab) {
  throw new Error("OPEN_DOCUMENT_FAILED: Failed to open PCB document");
}
if (typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
  const docReady = await eda.dmt_EditorControl.waitForDocumentReady(tab, 30000);
  if (docReady === false) throw new Error("DOCUMENT_READY_TIMEOUT: PCB document failed to become ready");
}
if (typeof eda.pcb_Drc.checkDetailed === "function") {
  const detail = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
  const passed = detail?.state === "passed" && Number(detail?.totalCount) === 0 && Number(detail?.failedItems) === 0;
  return { docType: "PCB", passed, count: Number(detail?.totalCount ?? 0), detail };
}
const result = await eda.pcb_Drc.check(true, false, true);
const passed = result === true || (Array.isArray(result) && result.length === 0);
const issues = Array.isArray(result) ? result : [];
return { docType: "PCB", passed, count: issues.length || (passed ? 0 : 1), issues: issues.slice(0, 200) };
`.trim(),

  export_bom: `
const args = __CLI__.args || {};
const docType = args.docType === "PCB" ? "PCB" : "SCH";
const outDir = typeof args.outDir === "string" ? args.outDir : "";
const baseName = typeof args.fileName === "string" && args.fileName ? args.fileName : "bom";
const proj = await eda.dmt_Project.getCurrentProjectInfo();
if (proj && proj.uuid && typeof eda.dmt_Project.waitForReady === "function") {
  const ready = await eda.dmt_Project.waitForReady(proj.uuid, 30000);
  if (ready === false) throw new Error("PROJECT_READY_TIMEOUT: Project failed to become ready");
}
let file;
if (docType === "PCB") {
  const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
  if (!Array.isArray(pcbs) || pcbs.length === 0) throw new Error("NO_PCB: Project contains no PCB");
  const tab = await eda.dmt_EditorControl.openDocument(pcbs[0].uuid);
  if (!tab) throw new Error("OPEN_DOCUMENT_FAILED: Failed to open PCB document");
  if (typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
    const docReady = await eda.dmt_EditorControl.waitForDocumentReady(tab, 30000);
    if (docReady === false) throw new Error("DOCUMENT_READY_TIMEOUT: PCB document failed to become ready");
  }
  file = await eda.pcb_ManufactureData.getBomFile(baseName, "csv");
} else {
  const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
  if (!Array.isArray(pages) || pages.length === 0) throw new Error("NO_SCHEMATIC: Project contains no schematic pages");
  const tab = await eda.dmt_EditorControl.openDocument(pages[0].uuid);
  if (!tab) throw new Error("OPEN_DOCUMENT_FAILED: Failed to open schematic page");
  if (typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
    const docReady = await eda.dmt_EditorControl.waitForDocumentReady(tab, 30000);
    if (docReady === false) throw new Error("DOCUMENT_READY_TIMEOUT: Schematic page failed to become ready");
  }
  if (typeof eda.sch_Document?.waitForAllDocsConsistent === "function") {
    const cons = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 30000 });
    if (cons && cons.ok === false && cons.timeout) {
      throw new Error("DOCS_CONSISTENT_TIMEOUT: Schematic documents did not reach consistency");
    }
  }
  file = await eda.sch_ManufactureData.getBomFile(baseName, "csv");
}
if (!file) throw new Error("EXPORT_EMPTY: getBomFile returned no file");
const rawExtMatch = /\\.[a-zA-Z0-9]{1,8}$/.exec(String(file.name || ""));
const ext = rawExtMatch ? rawExtMatch[0].toLowerCase() : ".csv";
const safeTargetName = baseName.toLowerCase().endsWith(ext) ? baseName : baseName + ext;
let saved = false;
if (outDir && typeof eda.sys_FileSystem?.saveFileToFileSystem === "function") {
  const dirUri = outDir.endsWith("/") ? outDir : outDir + "/";
  saved = Boolean(await eda.sys_FileSystem.saveFileToFileSystem(dirUri, file, safeTargetName));
}
if (saved) return { name: safeTargetName, originalName: file.name || safeTargetName, bytes: file.size || 0, saved: true };
if ((file.size || 0) > 10 * 1024 * 1024) throw new Error("EXPORT_TOO_LARGE: BOM exceeds 10 MiB fallback limit");
const base64 = await new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result || "").split(",")[1] || "");
  r.onerror = () => reject(new Error("FILE_READ_FAILED"));
  r.readAsDataURL(file);
});
return { name: safeTargetName, originalName: file.name || safeTargetName, bytes: file.size || 0, saved: false, base64 };
`.trim(),

  export_gerber: `
const args = __CLI__.args || {};
const outDir = typeof args.outDir === "string" ? args.outDir : "";
const baseName = typeof args.fileName === "string" && args.fileName ? args.fileName : "gerber";
const proj = await eda.dmt_Project.getCurrentProjectInfo();
if (proj && proj.uuid && typeof eda.dmt_Project.waitForReady === "function") {
  const ready = await eda.dmt_Project.waitForReady(proj.uuid, 30000);
  if (ready === false) throw new Error("PROJECT_READY_TIMEOUT: Project failed to become ready");
}
const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
if (!Array.isArray(pcbs) || pcbs.length === 0) throw new Error("NO_PCB: Project contains no PCB");
const tab = await eda.dmt_EditorControl.openDocument(pcbs[0].uuid);
if (!tab) throw new Error("OPEN_DOCUMENT_FAILED: Failed to open PCB document");
if (typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
  const docReady = await eda.dmt_EditorControl.waitForDocumentReady(tab, 30000);
  if (docReady === false) throw new Error("DOCUMENT_READY_TIMEOUT: PCB document failed to become ready");
}
const file = await eda.pcb_ManufactureData.getGerberFile(baseName);
if (!file) throw new Error("EXPORT_EMPTY: getGerberFile returned no file");
const rawExtMatch = /\\.[a-zA-Z0-9]{1,8}$/.exec(String(file.name || ""));
const ext = rawExtMatch ? rawExtMatch[0].toLowerCase() : ".zip";
const safeTargetName = baseName.toLowerCase().endsWith(ext) ? baseName : baseName + ext;
let saved = false;
if (outDir && typeof eda.sys_FileSystem?.saveFileToFileSystem === "function") {
  const dirUri = outDir.endsWith("/") ? outDir : outDir + "/";
  saved = Boolean(await eda.sys_FileSystem.saveFileToFileSystem(dirUri, file, safeTargetName));
}
if (saved) return { name: safeTargetName, originalName: file.name || safeTargetName, bytes: file.size || 0, saved: true };
if ((file.size || 0) > 10 * 1024 * 1024) throw new Error("EXPORT_TOO_LARGE: Gerber exceeds 10 MiB fallback limit");
const base64 = await new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result || "").split(",")[1] || "");
  r.onerror = () => reject(new Error("FILE_READ_FAILED"));
  r.readAsDataURL(file);
});
return { name: safeTargetName, originalName: file.name || safeTargetName, bytes: file.size || 0, saved: false, base64 };
`.trim(),

  export_netlist: `
const args = __CLI__.args || {};
const docType = args.docType === "PCB" ? "PCB" : "SCH";
const outDir = typeof args.outDir === "string" ? args.outDir : "";
const baseName = typeof args.fileName === "string" && args.fileName ? args.fileName : "netlist";
const proj = await eda.dmt_Project.getCurrentProjectInfo();
if (proj && proj.uuid && typeof eda.dmt_Project.waitForReady === "function") {
  const ready = await eda.dmt_Project.waitForReady(proj.uuid, 30000);
  if (ready === false) throw new Error("PROJECT_READY_TIMEOUT: Project failed to become ready");
}
let file;
if (docType === "PCB") {
  const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
  if (!Array.isArray(pcbs) || pcbs.length === 0) throw new Error("NO_PCB: Project contains no PCB");
  const tab = await eda.dmt_EditorControl.openDocument(pcbs[0].uuid);
  if (!tab) throw new Error("OPEN_DOCUMENT_FAILED: Failed to open PCB document");
  if (typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
    const docReady = await eda.dmt_EditorControl.waitForDocumentReady(tab, 30000);
    if (docReady === false) throw new Error("DOCUMENT_READY_TIMEOUT: PCB document failed to become ready");
  }
  file = await eda.pcb_ManufactureData.getNetlistFile(baseName);
} else {
  const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
  if (!Array.isArray(pages) || pages.length === 0) throw new Error("NO_SCHEMATIC: Project contains no schematic pages");
  const tab = await eda.dmt_EditorControl.openDocument(pages[0].uuid);
  if (!tab) throw new Error("OPEN_DOCUMENT_FAILED: Failed to open schematic page");
  if (typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
    const docReady = await eda.dmt_EditorControl.waitForDocumentReady(tab, 30000);
    if (docReady === false) throw new Error("DOCUMENT_READY_TIMEOUT: Schematic page failed to become ready");
  }
  if (typeof eda.sch_Document?.waitForAllDocsConsistent === "function") {
    const cons = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 30000 });
    if (cons && cons.ok === false && cons.timeout) {
      throw new Error("DOCS_CONSISTENT_TIMEOUT: Schematic documents did not reach consistency");
    }
  }
  file = await eda.sch_ManufactureData.getNetlistFile(baseName);
}
if (!file) throw new Error("EXPORT_EMPTY: getNetlistFile returned no file");
const rawExtMatch = /\\.[a-zA-Z0-9]{1,8}$/.exec(String(file.name || ""));
const ext = rawExtMatch ? rawExtMatch[0].toLowerCase() : ".net";
const safeTargetName = baseName.toLowerCase().endsWith(ext) ? baseName : baseName + ext;
let saved = false;
if (outDir && typeof eda.sys_FileSystem?.saveFileToFileSystem === "function") {
  const dirUri = outDir.endsWith("/") ? outDir : outDir + "/";
  saved = Boolean(await eda.sys_FileSystem.saveFileToFileSystem(dirUri, file, safeTargetName));
}
if (saved) return { name: safeTargetName, originalName: file.name || safeTargetName, bytes: file.size || 0, saved: true };
if ((file.size || 0) > 10 * 1024 * 1024) throw new Error("EXPORT_TOO_LARGE: Netlist exceeds 10 MiB fallback limit");
const base64 = await new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result || "").split(",")[1] || "");
  r.onerror = () => reject(new Error("FILE_READ_FAILED"));
  r.readAsDataURL(file);
});
return { name: safeTargetName, originalName: file.name || safeTargetName, bytes: file.size || 0, saved: false, base64 };
`.trim(),

  export_png: `
const args = __CLI__.args || {};
const outDir = typeof args.outDir === "string" ? args.outDir : "";
const baseName = typeof args.fileName === "string" && args.fileName ? args.fileName : "schematic";
const proj = await eda.dmt_Project.getCurrentProjectInfo();
if (proj && proj.uuid && typeof eda.dmt_Project.waitForReady === "function") {
  const ready = await eda.dmt_Project.waitForReady(proj.uuid, 30000);
  if (ready === false) throw new Error("PROJECT_READY_TIMEOUT: Project failed to become ready");
}
const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
if (!Array.isArray(pages) || pages.length === 0) throw new Error("NO_SCHEMATIC: Project contains no schematic pages");
const tab = await eda.dmt_EditorControl.openDocument(pages[0].uuid);
if (!tab) throw new Error("OPEN_DOCUMENT_FAILED: Failed to open schematic page");
if (typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
  const docReady = await eda.dmt_EditorControl.waitForDocumentReady(tab, 30000);
  if (docReady === false) throw new Error("DOCUMENT_READY_TIMEOUT: Schematic page failed to become ready");
}
if (typeof eda.sch_Document?.waitForAllDocsConsistent === "function") {
  const cons = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 30000 });
  if (cons && cons.ok === false && cons.timeout) {
    throw new Error("DOCS_CONSISTENT_TIMEOUT: Schematic documents did not reach consistency");
  }
}
const file = await eda.sch_ManufactureData.getPngFile(baseName);
if (!file) throw new Error("EXPORT_EMPTY: getPngFile returned no file");
const rawExtMatch = /\\.[a-zA-Z0-9]{1,8}$/.exec(String(file.name || ""));
const ext = rawExtMatch ? rawExtMatch[0].toLowerCase() : ".png";
const safeTargetName = baseName.toLowerCase().endsWith(ext) ? baseName : baseName + ext;
let saved = false;
if (outDir && typeof eda.sys_FileSystem?.saveFileToFileSystem === "function") {
  const dirUri = outDir.endsWith("/") ? outDir : outDir + "/";
  saved = Boolean(await eda.sys_FileSystem.saveFileToFileSystem(dirUri, file, safeTargetName));
}
if (saved) return { name: safeTargetName, originalName: file.name || safeTargetName, bytes: file.size || 0, saved: true };
if ((file.size || 0) > 10 * 1024 * 1024) throw new Error("EXPORT_TOO_LARGE: PNG exceeds 10 MiB fallback limit");
const base64 = await new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result || "").split(",")[1] || "");
  r.onerror = () => reject(new Error("FILE_READ_FAILED"));
  r.readAsDataURL(file);
});
return { name: safeTargetName, originalName: file.name || safeTargetName, bytes: file.size || 0, saved: false, base64 };
`.trim(),

  update_component_attr: `
const args = __CLI__.args || {};
const designator = String(args.designator || "").trim();
const attrKey = String(args.attrKey || "").trim();
const attrValue = String(args.attrValue ?? "");
const allowedKeys = ["Name", "Value", "Designator", "Manufacturer Part", "Supplier Part", "Comment"];
const reservedStructuralKeys = [
  "Symbol",
  "SymbolName",
  "Device",
  "DeviceName",
  "Devices",
  "Footprint",
  "FootprintName",
  "Footprints",
  "Unique ID",
];
if (!designator) throw new Error("INVALID_ARGS: designator is required");
if (!allowedKeys.includes(attrKey)) throw new Error("INVALID_ARGS: attrKey not allowed");
const proj = await eda.dmt_Project.getCurrentProjectInfo();
if (!proj || !proj.uuid) throw new Error("NO_PROJECT: Unable to read current project info");
const projectId = proj.uuid;
if (typeof eda.dmt_Project.waitForReady === "function") {
  const ready = await eda.dmt_Project.waitForReady(projectId, 30000);
  if (ready === false) throw new Error("PROJECT_READY_TIMEOUT: Project failed to become ready");
}
const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
if (!Array.isArray(schematics) || schematics.length === 0) {
  throw new Error("NO_SCHEMATIC: Project contains no schematics");
}
const matches = [];
for (const sch of schematics) {
  const pages = Array.isArray(sch.page) ? sch.page : [];
  for (const page of pages) {
    const res = await eda.sch_SourcePrimitiveComponent.get({
      projectId,
      schematicName: sch.name,
      pageName: page.name,
      designator,
    });
    if (res && res.ok && res.value) {
      const items = Array.isArray(res.value) ? res.value : [res.value];
      for (const item of items) {
        const primitiveId = item?.primitiveId || item?.id;
        if (primitiveId) {
          matches.push({
            projectId,
            schematicName: sch.name,
            pageName: page.name,
            primitiveId,
            existingProps: item?.properties && typeof item.properties === "object" ? { ...item.properties } : {},
          });
        }
      }
    }
  }
}
if (matches.length === 0) {
  throw new Error("NOT_FOUND: Component not found in schematic pages");
}
const updatedIds = [];
for (const match of matches) {
  const updateOpts = {
    projectId: match.projectId,
    schematicName: match.schematicName,
    pageName: match.pageName,
    primitiveId: match.primitiveId,
  };
  if (attrKey === "Designator") {
    updateOpts.designator = attrValue;
  } else {
    const mergedProps = { ...match.existingProps };
    for (const rk of reservedStructuralKeys) {
      delete mergedProps[rk];
    }
    mergedProps[attrKey] = attrValue;
    updateOpts.properties = mergedProps;
  }
  const upd = await eda.sch_SourcePrimitiveComponent.update(updateOpts);
  if (!upd || !upd.ok) {
    throw new Error((upd?.error?.code || "UPDATE_FAILED") + ": " + (upd?.error?.message || "update failed"));
  }
  updatedIds.push(match.primitiveId);
}
const persisted = await eda.sch_SourceDocument.waitForPersistReady({ projectId, timeoutMs: 30000 });
if (!persisted || !persisted.ok) {
  throw new Error("PERSIST_FAILED: " + (persisted?.error?.code || "unknown"));
}
if (typeof eda.sch_Document?.waitForAllDocsConsistent === "function") {
  await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 15000 }).catch(() => {});
}
return {
  updated: true,
  count: updatedIds.length,
  designator,
  attrKey,
  attrValue,
  schematicName: matches[0].schematicName,
  pageName: matches[0].pageName,
  primitiveId: updatedIds[0],
  primitiveIds: updatedIds,
};
`.trim(),
});

function inferDistribution(executablePath) {
  const lower = path.basename(executablePath || "").toLowerCase();
  if (lower.includes("easyeda")) return "easyeda-pro";
  if (lower.includes("lceda") || lower.includes("jlceda")) return "lceda-pro";
  return "lceda-pro";
}

function parseJsonEnvelope(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Fallback: try parsing from last JSON object line
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith("{") && lines[i].endsWith("}")) {
        try {
          return JSON.parse(lines[i]);
        } catch {
          // continue
        }
      }
    }
    return null;
  }
}

function parseVersionFromHelp(helpText) {
  const text = String(helpText || "");
  const headerMatch = VERSION_HEADER_RE.exec(text);
  if (headerMatch) return headerMatch[1];
  const fallbackMatch = VERSION_FALLBACK_RE.exec(text.split(/\r?\n/)[0] || text);
  return fallbackMatch ? fallbackMatch[1] : null;
}

function normalizeMode(rawMode) {
  const upper = String(rawMode || "").trim().toUpperCase();
  if (upper === "ONLINE" || upper === "HALF_OFFLINE" || upper === "OFFLINE") {
    return upper;
  }
  return "UNKNOWN";
}

function execFilePromise(file, args, options = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      {
        shell: false,
        windowsHide: true,
        timeout: options.timeoutMs ?? PROBE_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? MAX_BUFFER_BYTES,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            code: typeof err.code === "number" ? err.code : null,
            errCode: typeof err.code === "string" ? err.code : null,
            killed: Boolean(err.killed),
            stdout: String(stdout || ""),
            stderr: String(stderr || ""),
            message: err.message || String(err),
          });
          return;
        }
        resolve({
          ok: true,
          code: 0,
          errCode: null,
          killed: false,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          message: null,
        });
      }
    );
    if (options.signal) {
      const onAbort = () => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      };
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
        child.once("exit", () => options.signal.removeEventListener("abort", onAbort));
      }
    }
  });
}

function resolveOpenTargetPath(projectPath) {
  const stat = fs.statSync(projectPath);
  if (stat.isFile()) return toForwardSlashes(projectPath);
  if (stat.isDirectory()) {
    const entries = fs.readdirSync(projectPath, { withFileTypes: true });
    const manifest = entries.find((e) => e.isFile() && e.name.toLowerCase().endsWith(".eprj3"));
    if (manifest) {
      return toForwardSlashes(path.join(projectPath, manifest.name));
    }
  }
  return toForwardSlashes(projectPath);
}

function sanitizeArtifactFileName(name, fallback) {
  const base = path.basename(String(name || fallback || "artifact"));
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  return cleaned || fallback || "artifact";
}

function isSimpleBaseName(name) {
  if (typeof name !== "string" || !name.trim()) return false;
  if (name.includes("\0") || name.includes("/") || name.includes("\\") || name.includes("..")) {
    return false;
  }
  return path.basename(name) === name && name !== "." && name !== "..";
}

function findExecutableOnPath(names) {
  const envPath = process.env.PATH || "";
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return full;
        }
      } catch {
        // ignore
      }
    }
  }
  return null;
}

async function queryWindowsRegistryInstalls() {
  if (process.platform !== "win32") return [];
  const hives = [
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  ];
  const candidates = [];
  for (const hive of hives) {
    const res = await execFilePromise("reg.exe", ["query", hive, "/s", "/v", "InstallLocation"], {
      timeoutMs: 4000,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (!res.ok) continue;
    const lines = res.stdout.split(/\r?\n/);
    for (const line of lines) {
      if (!/lceda|easyeda|jlceda/i.test(line)) continue;
      const m = /InstallLocation\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line);
      if (!m) continue;
      const dir = m[1].trim().replace(/^"|"$/g, "");
      if (!dir) continue;
      for (const exe of ["lceda-pro.exe", "easyeda-pro.exe"]) {
        const full = path.join(dir, exe);
        try {
          if (fs.existsSync(full) && fs.statSync(full).isFile()) {
            candidates.push(full);
          }
        } catch {
          // ignore
        }
      }
    }
  }
  return candidates;
}

function getCommonInstallCandidates() {
  const candidates = [];
  if (process.platform === "win32") {
    const bases = [
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs") : null,
    ].filter(Boolean);
    for (const base of bases) {
      candidates.push(path.join(base, "lceda-pro", "lceda-pro.exe"));
      candidates.push(path.join(base, "easyeda-pro", "easyeda-pro.exe"));
      candidates.push(path.join(base, "JLCEDA Pro", "lceda-pro.exe"));
      candidates.push(path.join(base, "EasyEDA Pro", "easyeda-pro.exe"));
    }
  } else if (process.platform === "darwin") {
    const appRoots = ["/Applications", path.join(os.homedir(), "Applications")];
    for (const root of appRoots) {
      candidates.push(path.join(root, "JLCEDA Pro.app", "Contents", "MacOS", "JLCEDA Pro"));
      candidates.push(path.join(root, "LCEDA Pro.app", "Contents", "MacOS", "lceda-pro"));
      candidates.push(path.join(root, "EasyEDA Pro.app", "Contents", "MacOS", "EasyEDA Pro"));
      candidates.push(path.join(root, "EasyEDA Pro.app", "Contents", "MacOS", "easyeda-pro"));
    }
  } else {
    candidates.push(
      "/opt/lceda-pro/lceda-pro",
      "/opt/easyeda-pro/easyeda-pro",
      "/usr/local/bin/lceda-pro",
      "/usr/local/bin/easyeda-pro",
      "/usr/bin/lceda-pro",
      "/usr/bin/easyeda-pro"
    );
  }
  return candidates;
}

function preCleanExportArtifacts(outDirReal, safeBaseName, extensions) {
  for (const ext of extensions) {
    const candidateName = safeBaseName.toLowerCase().endsWith(ext) ? safeBaseName : `${safeBaseName}${ext}`;
    const candidatePath = path.resolve(outDirReal, candidateName);
    if (!isWithinDir(candidatePath, outDirReal)) continue;
    try {
      if (fs.existsSync(candidatePath)) {
        const lst = fs.lstatSync(candidatePath);
        if (lst.isFile() && !lst.isSymbolicLink()) {
          fs.unlinkSync(candidatePath);
        }
      }
    } catch {
      // Best-effort pre-clean
    }
  }
}

export class CliBridge {
  constructor({ cliPath = null, projectLoader = null, dataDir = null, projectRoots = [] } = {}) {
    this.cliPath = cliPath ? String(cliPath).trim() : null;
    this.dataDir = dataDir ? path.resolve(dataDir) : null;
    this.projectLoader =
      projectLoader ||
      (this.dataDir || (Array.isArray(projectRoots) && projectRoots.length > 0)
        ? new ProjectLoader({ dataDir: this.dataDir || undefined, projectRoots })
        : null);
    this._statusCache = null;
    this._statusCacheAt = 0;
    this._abortControllers = new Set();
    this._activeSessions = new Set();
  }

  async _detectExecutable() {
    if (this.cliPath) {
      if (SHELL_WRAPPER_EXT_RE.test(this.cliPath)) {
        return null; // Refuse shell wrapper scripts (.cmd/.bat) to avoid shell execution
      }
      try {
        const resolved = path.resolve(this.cliPath);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          return {
            executable: toForwardSlashes(resolved),
            rawPath: resolved,
            distribution: inferDistribution(resolved),
            onPath: false,
            isNodeScript: JS_SCRIPT_EXT_RE.test(resolved),
          };
        }
      } catch {
        // Explicit override missing -> report unavailable instead of silently falling back
      }
      return null;
    }

    const pathNames =
      process.platform === "win32"
        ? ["lceda-pro.exe", "easyeda-pro.exe"]
        : ["lceda-pro", "easyeda-pro"];
    const onPathExe = findExecutableOnPath(pathNames);
    if (onPathExe) {
      return {
        executable: toForwardSlashes(onPathExe),
        rawPath: onPathExe,
        distribution: inferDistribution(onPathExe),
        onPath: true,
        isNodeScript: false,
      };
    }

    for (const candidate of getCommonInstallCandidates()) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return {
            executable: toForwardSlashes(candidate),
            rawPath: candidate,
            distribution: inferDistribution(candidate),
            onPath: false,
            isNodeScript: false,
          };
        }
      } catch {
        // ignore
      }
    }

    const regCandidates = await queryWindowsRegistryInstalls();
    if (regCandidates.length > 0) {
      const first = regCandidates[0];
      return {
        executable: toForwardSlashes(first),
        rawPath: first,
        distribution: inferDistribution(first),
        onPath: false,
        isNodeScript: false,
      };
    }

    return null;
  }

  async _execCli(detected, args, { timeoutMs = PROBE_TIMEOUT_MS, abortable = true } = {}) {
    const controller = abortable ? new AbortController() : null;
    if (controller) this._abortControllers.add(controller);
    try {
      const file = detected.isNodeScript ? process.execPath : detected.rawPath;
      const finalArgs = detected.isNodeScript ? [detected.rawPath, ...args] : args;
      return await execFilePromise(file, finalArgs, {
        timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        signal: controller ? controller.signal : undefined,
      });
    } finally {
      if (controller) this._abortControllers.delete(controller);
    }
  }

  async getStatus({ refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && this._statusCache && now - this._statusCacheAt < STATUS_CACHE_TTL_MS) {
      return this._statusCache;
    }

    const detected = await this._detectExecutable();
    if (!detected) {
      const status = {
        installed: false,
        distribution: null,
        executable: null,
        version: null,
        onPath: false,
        mode: "UNKNOWN",
        doctor: null,
        checkedAt: new Date().toISOString(),
      };
      this._statusCache = status;
      this._statusCacheAt = now;
      return status;
    }

    const [helpRes, doctorRes, modeRes] = await Promise.all([
      this._execCli(detected, ["--help"], { timeoutMs: PROBE_TIMEOUT_MS }),
      this._execCli(detected, ["doctor"], { timeoutMs: PROBE_TIMEOUT_MS }),
      this._execCli(detected, ["mode", "query"], { timeoutMs: PROBE_TIMEOUT_MS }),
    ]);

    const version = parseVersionFromHelp(helpRes.stdout || helpRes.stderr);

    let doctor = null;
    const doctorEnv = parseJsonEnvelope(doctorRes.stdout);
    if (doctorEnv && typeof doctorEnv === "object") {
      const v = doctorEnv.value && typeof doctorEnv.value === "object" ? doctorEnv.value : doctorEnv;
      doctor = {
        ok: Boolean(doctorEnv.ok),
        connected: Boolean(v.connected),
        endpoint: typeof v.endpoint === "string" ? v.endpoint : null,
        bridgeVersion: typeof v.bridgeVersion === "string" ? v.bridgeVersion : null,
        versionMatch: typeof v.versionMatch === "boolean" ? v.versionMatch : null,
      };
    }

    let mode = "UNKNOWN";
    const modeEnv = parseJsonEnvelope(modeRes.stdout);
    if (modeEnv && modeEnv.ok && typeof modeEnv === "object") {
      const mv = modeEnv.value && typeof modeEnv.value === "object" ? modeEnv.value : modeEnv;
      mode = normalizeMode(mv.mode);
    }

    const status = {
      installed: true,
      distribution: detected.distribution,
      executable: detected.executable,
      version,
      onPath: detected.onPath,
      mode,
      doctor,
      checkedAt: new Date().toISOString(),
    };
    this._statusCache = status;
    this._statusCacheAt = now;
    return status;
  }

  _requireProjectPath(projectPath) {
    if (!projectPath || typeof projectPath !== "string" || !projectPath.trim()) {
      return { ok: false, code: "INVALID_ARGS", error: "projectPath is required" };
    }
    if (this.projectLoader) {
      try {
        return { ok: true, realPath: this.projectLoader.validateProjectPath(projectPath) };
      } catch (err) {
        return { ok: false, code: err.code || "PATH_DENIED", error: err.message || "Invalid projectPath" };
      }
    }
    const resolved = path.resolve(projectPath);
    if (!fs.existsSync(resolved)) {
      return { ok: false, code: "NOT_FOUND", error: "projectPath does not exist" };
    }
    return { ok: true, realPath: resolved };
  }

  _requireFilePath(filePath) {
    if (!filePath || typeof filePath !== "string" || !filePath.trim()) {
      return { ok: false, code: "INVALID_ARGS", error: "filePath is required" };
    }
    if (this.projectLoader) {
      try {
        return { ok: true, realPath: this.projectLoader.validateFilePath(filePath) };
      } catch (err) {
        return { ok: false, code: err.code || "PATH_DENIED", error: err.message || "Invalid filePath" };
      }
    }
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return { ok: false, code: "NOT_FOUND", error: "filePath does not exist" };
    }
    return { ok: true, realPath: resolved };
  }

  _resolveValidateTarget(params) {
    const rawTarget =
      typeof params.filePath === "string" && params.filePath.trim()
        ? params.filePath.trim()
        : typeof params.projectPath === "string" && params.projectPath.trim()
          ? params.projectPath.trim()
          : "";
    if (!rawTarget) {
      return { ok: false, code: "INVALID_ARGS", error: "filePath or projectPath is required" };
    }

    const rawExt = path.extname(rawTarget).toLowerCase();
    if (UNSUPPORTED_VALIDATE_ARCHIVE_EXTS.has(rawExt)) {
      return {
        ok: false,
        code: "INVALID_ARGS",
        error: "format validate applies to .eprj3 source streams or standalone .esch2/.epcb2/.epan2/.elib2 files, not .epro2/.zip archives",
      };
    }

    // Check if target is an .eprj3 directory or .eprj3 manifest file
    let looksLikeEprj3 = rawExt === ".eprj3";
    if (!looksLikeEprj3) {
      try {
        const resolved = path.resolve(rawTarget);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          looksLikeEprj3 = true;
        }
      } catch {
        // Fall through to validator
      }
    }

    if (looksLikeEprj3) {
      const check = this._requireProjectPath(rawTarget);
      if (!check.ok) return check;
      if (!fs.statSync(check.realPath).isDirectory() || !isEprj3Directory(check.realPath)) {
        return {
          ok: false,
          code: "INVALID_ARGS",
          error: "format validate requires an .eprj3 folder project or a supported source file",
        };
      }
      let sourceFiles = [];
      if (this.projectLoader) {
        sourceFiles = this.projectLoader.listProjectSourceFiles(check.realPath);
      } else {
        const walk = (dir) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile() && EASYEDA_DOCHEAD_SOURCE_EXTS.has(path.extname(entry.name).toLowerCase())) {
              sourceFiles.push(full);
            }
          }
        };
        walk(check.realPath);
        sourceFiles.sort();
      }
      if (sourceFiles.length === 0) {
        return {
          ok: false,
          code: "NOT_FOUND",
          error: "No .esch2/.epcb2/.epan2/.elib2 source stream files found in .eprj3 project",
        };
      }
      return { ok: true, isProject: true, projectDir: check.realPath, files: sourceFiles };
    }

    const fileCheck = this._requireFilePath(rawTarget);
    if (!fileCheck.ok) return fileCheck;
    const realExt = path.extname(fileCheck.realPath).toLowerCase();
    if (UNSUPPORTED_VALIDATE_ARCHIVE_EXTS.has(realExt)) {
      return {
        ok: false,
        code: "INVALID_ARGS",
        error: "format validate applies to .eprj3 source streams or standalone .esch2/.epcb2/.epan2/.elib2 files, not .epro2/.zip archives",
      };
    }
    return { ok: true, isProject: false, files: [fileCheck.realPath] };
  }

  _resolveSafeExportDir(projectRealPath) {
    if (this.projectLoader) {
      return this.projectLoader.resolveSafeExportDir(projectRealPath);
    }
    const baseRoot = this.dataDir
      ? path.resolve(this.dataDir)
      : path.join(os.tmpdir(), "lceda-workbench-data");
    fs.mkdirSync(baseRoot, { recursive: true });
    const expectedRootReal = fs.realpathSync(baseRoot);
    const exportDir = path.join(expectedRootReal, "exports");
    try {
      if (fs.lstatSync(exportDir).isSymbolicLink()) {
        throw new StoreError("PATH_DENIED", "Refusing to write into symlinked exports directory");
      }
    } catch (err) {
      if (err instanceof StoreError) throw err;
    }
    fs.mkdirSync(exportDir, { recursive: true });
    const exportDirReal = fs.realpathSync(exportDir);
    if (
      !isWithinDir(exportDirReal, expectedRootReal) ||
      isSensitivePath(exportDirReal, { allowedDataDir: expectedRootReal }) ||
      isSystemDirectory(exportDirReal)
    ) {
      throw new StoreError("PATH_DENIED", "Export directory escapes allowed root");
    }
    return { exportDirReal, expectedRootReal, dataDirReal: expectedRootReal };
  }

  _persistFallbackArtifact(outDirReal, expectedRootReal, dataDirReal, name, base64, fallbackName) {
    if (
      !isWithinDir(outDirReal, expectedRootReal) ||
      isSensitivePath(outDirReal, { allowedDataDir: dataDirReal }) ||
      isSystemDirectory(outDirReal)
    ) {
      throw new StoreError("PATH_DENIED", "Export directory escapes allowed root");
    }
    const safeName = sanitizeArtifactFileName(name, fallbackName);
    const buf = Buffer.from(String(base64 || ""), "base64");
    if (buf.length === 0) {
      throw new Error("Exported artifact data is empty");
    }
    if (buf.length > MAX_FALLBACK_ARTIFACT_BYTES) {
      throw new Error(`Exported artifact exceeds ${MAX_FALLBACK_ARTIFACT_BYTES} bytes`);
    }
    const target = path.resolve(outDirReal, safeName);
    if (!isWithinDir(target, outDirReal)) {
      throw new StoreError("PATH_DENIED", "Artifact target escapes export directory");
    }
    if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
      throw new StoreError("PATH_DENIED", "Refusing to overwrite symbolic link");
    }
    fs.writeFileSync(target, buf);
    return { name: safeName, path: toForwardSlashes(target), bytes: buf.length };
  }

  async _withHeadlessSession(detected, openPath, fn) {
    const runPromise = (async () => {
      const openRes = await this._execCli(
        detected,
        ["open", "--path", openPath, "--headless", "true"],
        { timeoutMs: ACTION_TIMEOUT_MS }
      );
      const openEnv = parseJsonEnvelope(openRes.stdout);
      const openVal = openEnv?.value && typeof openEnv.value === "object" ? openEnv.value : openEnv;
      if (!openRes.ok || !openEnv?.ok || !openVal?.sessionId) {
        const msg =
          openEnv?.error?.message ||
          openRes.stderr.trim() ||
          openRes.message ||
          "Failed to open headless CLI session";
        return { ok: false, code: "CLI_FAILED", error: msg };
      }

      const sessionId = String(openVal.sessionId);
      try {
        return await fn(sessionId);
      } finally {
        // Always destroy CLI-opened headless sessions; never abort cleanup during shutdown and never touch origin: "user" sessions.
        await this._execCli(
          detected,
          ["session", "close", "--session", sessionId, "--destroy", "true"],
          { timeoutMs: 15000, abortable: false }
        ).catch(() => {});
      }
    })();

    this._activeSessions.add(runPromise);
    try {
      return await runPromise;
    } finally {
      this._activeSessions.delete(runPromise);
    }
  }

  async _invokeSnippet(detected, sessionId, snippetKey, argsObj = {}, timeoutMs = ACTION_TIMEOUT_MS) {
    const code = JS_SNIPPETS[snippetKey];
    if (!code) {
      return { ok: false, code: "INTERNAL_ERROR", error: `Unknown snippet key: ${snippetKey}` };
    }
    const invokeArgs = [
      "invoke",
      "--session",
      sessionId,
      "--args",
      JSON.stringify(argsObj),
      "--timeout",
      String(timeoutMs),
      "--code",
      code,
    ];
    const res = await this._execCli(detected, invokeArgs, { timeoutMs: timeoutMs + 10000 });
    const env = parseJsonEnvelope(res.stdout);
    if (!res.ok || !env || !env.ok) {
      const errMsg =
        env?.error?.message ||
        res.stderr.trim() ||
        res.message ||
        `CLI invoke failed (${snippetKey})`;
      return { ok: false, code: "CLI_FAILED", error: errMsg };
    }
    const value =
      env.value !== undefined ? env.value : env.result !== undefined ? env.result : env;
    return { ok: true, value, logs: env.logs || [] };
  }

  async runCliAction(params = {}) {
    const startedAt = Date.now();
    const action = params?.action;
    if (!ALLOWED_ACTION_SET.has(action)) {
      return {
        ok: false,
        code: "INVALID_ARGS",
        error: `Unsupported CLI action: ${String(action || "")}`,
      };
    }

    // Validate parameters BEFORE probing CLI so allowlist/arg rejections are always deterministic
    let targetPath = null;
    let validateTarget = null;
    let docType = "SCH";
    let targetMode = null;
    let designator = null;
    let attrKey = null;
    let attrValue = null;

    if (action === "switch_mode") {
      if (!ALLOWED_TARGET_MODES.has(params.targetMode)) {
        return {
          ok: false,
          code: "INVALID_ARGS",
          error: "targetMode must be 'offline' or 'half_offline'",
        };
      }
      targetMode = params.targetMode;
    } else if (action === "validate_file") {
      const check = this._resolveValidateTarget(params);
      if (!check.ok) return check;
      validateTarget = check;
    } else {
      const check = this._requireProjectPath(params.projectPath);
      if (!check.ok) return check;
      targetPath = check.realPath;
    }

    if (params.docType !== undefined) {
      if (!ALLOWED_DOC_TYPES.has(params.docType)) {
        return { ok: false, code: "INVALID_ARGS", error: "docType must be 'SCH' or 'PCB'" };
      }
      docType = params.docType;
    } else if (action === "export_gerber") {
      docType = "PCB";
    }
    if (action === "export_png") {
      // SCH_ManufactureData.getPngFile is schematic-only on JLCEDA Pro 4.1.x
      docType = "SCH";
    }

    if (action === "update_component_attr") {
      designator = typeof params.designator === "string" ? params.designator.trim() : "";
      attrKey = typeof params.attrKey === "string" ? params.attrKey.trim() : "";
      attrValue = params.attrValue;
      if (!designator || designator.length > 64 || /[\0\r\n;&|`$<>]/.test(designator)) {
        return {
          ok: false,
          code: "INVALID_ARGS",
          error: "designator must be a valid non-empty string (<= 64 chars) without shell metacharacters",
        };
      }
      if (!ALLOWED_ATTR_KEY_SET.has(attrKey)) {
        return {
          ok: false,
          code: "INVALID_ARGS",
          error: `attrKey must be one of: ${ALLOWED_ATTR_KEYS.join(", ")}`,
        };
      }
      if (typeof attrValue !== "string" || attrValue.length > 512 || attrValue.includes("\0")) {
        return { ok: false, code: "INVALID_ARGS", error: "attrValue must be a string (<= 512 chars)" };
      }
    }

    const detected = await this._detectExecutable();
    if (!detected) {
      return {
        ok: false,
        code: "CLI_UNAVAILABLE",
        error: "lceda-pro / easyeda-pro CLI executable was not found on this machine",
      };
    }

    const duration = () => Date.now() - startedAt;

    if (action === "switch_mode") {
      const res = await this._execCli(detected, ["mode", "switch", "--target", targetMode], {
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      const env = parseJsonEnvelope(res.stdout);
      if (!res.ok || !env?.ok) {
        return {
          ok: false,
          code: "CLI_FAILED",
          error: env?.error?.message || res.stderr.trim() || res.message || "Failed to switch mode",
        };
      }
      this._statusCache = null; // invalidate status cache
      return {
        ok: true,
        action,
        summary: `Switched CLI mode to ${targetMode}.`,
        artifacts: [],
        details: env.value || { mode: targetMode.toUpperCase() },
        fingerprint: null,
        durationMs: duration(),
      };
    }

    if (action === "validate_file") {
      if (!validateTarget.isProject) {
        const forwardFile = toForwardSlashes(validateTarget.files[0]);
        const res = await this._execCli(detected, ["format", "validate", "--file", forwardFile], {
          timeoutMs: 30000,
        });
        const env = parseJsonEnvelope(res.stdout);
        if (!res.ok || !env || !env.ok) {
          return {
            ok: false,
            code: "CLI_FAILED",
            error: env?.error?.message || res.stderr.trim() || res.message || "format validate failed",
          };
        }
        const val = env.value && typeof env.value === "object" ? env.value : env;
        const validOk = val.ok !== false && val.valid !== false;
        return {
          ok: true,
          action,
          summary: validOk
            ? `Validated ${path.basename(forwardFile)}: OK.`
            : `Validated ${path.basename(forwardFile)}: issues found.`,
          artifacts: [],
          details: val,
          fingerprint: null,
          durationMs: duration(),
        };
      }

      // Aggregate format validate across all DOCHEAD source files in .eprj3 project
      const fileResults = [];
      const aggregatedProblems = [];
      let failedFiles = 0;

      for (const filePath of validateTarget.files) {
        const forwardFile = toForwardSlashes(filePath);
        const relFile = toForwardSlashes(path.relative(validateTarget.projectDir, filePath));
        const res = await this._execCli(detected, ["format", "validate", "--file", forwardFile], {
          timeoutMs: 30000,
        });
        const env = parseJsonEnvelope(res.stdout);
        if (!res.ok || !env || !env.ok) {
          failedFiles++;
          const errMsg = env?.error?.message || res.stderr.trim() || res.message || "format validate failed";
          fileResults.push({ file: relFile, ok: false, error: errMsg });
          if (aggregatedProblems.length < 200) {
            aggregatedProblems.push({ file: relFile, message: errMsg });
          }
          continue;
        }
        const val = env.value && typeof env.value === "object" ? env.value : env;
        const fileOk = val.ok !== false && val.valid !== false;
        if (!fileOk) failedFiles++;
        const problems = Array.isArray(val.problems)
          ? val.problems
          : Array.isArray(val.errors)
            ? val.errors
            : [];
        fileResults.push({
          file: relFile,
          ok: fileOk,
          summary: val.summary ?? null,
          problemCount: problems.length,
        });
        for (const prob of problems) {
          if (aggregatedProblems.length >= 200) break;
          aggregatedProblems.push(
            typeof prob === "object" && prob !== null ? { file: relFile, ...prob } : { file: relFile, message: String(prob) }
          );
        }
      }

      const totalFiles = validateTarget.files.length;
      const allOk = failedFiles === 0;
      return {
        ok: true,
        action,
        summary: allOk
          ? `Validated ${totalFiles} source file(s): OK.`
          : `Validated ${totalFiles} source file(s): ${failedFiles} file(s) reported issues.`,
        artifacts: [],
        details: {
          ok: allOk,
          totalFiles,
          failedFiles,
          files: fileResults,
          problems: aggregatedProblems,
        },
        fingerprint: null,
        durationMs: duration(),
      };
    }

    if (action === "open_in_client") {
      const openPath = resolveOpenTargetPath(targetPath);
      const res = await this._execCli(
        detected,
        ["open", "--path", openPath, "--headless", "false"],
        { timeoutMs: 30000 }
      );
      const env = parseJsonEnvelope(res.stdout);
      if (!res.ok || !env?.ok) {
        return {
          ok: false,
          code: "CLI_FAILED",
          error: env?.error?.message || res.stderr.trim() || res.message || "Failed to open project in client",
        };
      }
      return {
        ok: true,
        action,
        summary: `Opened ${path.basename(openPath)} in desktop client.`,
        artifacts: [],
        details: env.value || {},
        fingerprint: null,
        durationMs: duration(),
      };
    }

    // Headless session-based actions
    const openPath = resolveOpenTargetPath(targetPath);
    let exportScope = null;
    if (
      action === "export_bom" ||
      action === "export_gerber" ||
      action === "export_netlist" ||
      action === "export_png"
    ) {
      try {
        exportScope = this._resolveSafeExportDir(targetPath);
      } catch (err) {
        return {
          ok: false,
          code: err?.code || "PATH_DENIED",
          error: err?.message || "Invalid export directory",
        };
      }
    }

    const sessionResult = await this._withHeadlessSession(detected, openPath, async (sessionId) => {
      if (action === "drc") {
        const snippetKey = docType === "PCB" ? "drc_pcb" : "drc_sch";
        const inv = await this._invokeSnippet(detected, sessionId, snippetKey, { docType });
        if (!inv.ok) return inv;
        const val = inv.value || {};
        let passed;
        if (typeof val.passed === "boolean") {
          passed = val.passed;
        } else if (val.detail && typeof val.detail === "object") {
          passed =
            val.detail.state === "passed" &&
            Number(val.detail.totalCount) === 0 &&
            Number(val.detail.failedItems) === 0;
        } else {
          passed = false;
        }
        return {
          ok: true,
          action,
          summary: `${docType} DRC ${passed ? "passed" : "completed with findings"}.`,
          artifacts: [],
          details: { ...val, passed },
          fingerprint: null,
          durationMs: duration(),
        };
      }

      if (
        action === "export_bom" ||
        action === "export_gerber" ||
        action === "export_netlist" ||
        action === "export_png"
      ) {
        const { exportDirReal, expectedRootReal, dataDirReal } = exportScope;
        const outDirForward = toForwardSlashes(exportDirReal);
        const fallbackMap = {
          export_bom: "bom.csv",
          export_gerber: "gerber.zip",
          export_netlist: "netlist.net",
          export_png: "schematic.png",
        };
        const preCleanExts = {
          export_bom: [".csv", ".xlsx"],
          export_gerber: [".zip"],
          export_netlist: [".net", ".tel", ".asc", ".cir", ".zip"],
          export_png: [".png", ".zip"],
        };
        const baseName = `${path.basename(targetPath, path.extname(targetPath))}-${action.replace("export_", "")}`;
        const safeBaseName = sanitizeArtifactFileName(baseName, "export");
        preCleanExportArtifacts(exportDirReal, safeBaseName, preCleanExts[action]);

        const inv = await this._invokeSnippet(detected, sessionId, action, {
          docType,
          outDir: outDirForward,
          fileName: safeBaseName,
        });
        if (!inv.ok) return inv;
        const val = inv.value || {};
        let artifact;
        if (val.saved && val.name) {
          const rawName = String(val.name);
          const candidates = [];
          if (isSimpleBaseName(rawName)) {
            candidates.push(rawName);
          }
          const sanitized = sanitizeArtifactFileName(rawName, fallbackMap[action]);
          if (!candidates.includes(sanitized)) {
            candidates.push(sanitized);
          }

          let foundPath = null;
          let foundName = null;
          for (const cand of candidates) {
            const full = path.resolve(exportDirReal, cand);
            if (!isWithinDir(full, exportDirReal)) continue;
            if (!fs.existsSync(full)) continue;
            const lst = fs.lstatSync(full);
            if (lst.isSymbolicLink()) {
              return {
                ok: false,
                code: "PATH_DENIED",
                error: "Refusing to accept symbolic link export artifact",
              };
            }
            if (lst.isFile()) {
              foundPath = full;
              foundName = cand;
              break;
            }
          }

          if (!foundPath) {
            return {
              ok: false,
              code: "CLI_FAILED",
              error: `Export reported success but file not found on disk: ${path.basename(rawName)}`,
            };
          }
          const bytes = fs.statSync(foundPath).size;
          artifact = { name: foundName, path: toForwardSlashes(foundPath), bytes };
        } else if (val.base64) {
          try {
            artifact = this._persistFallbackArtifact(
              exportDirReal,
              expectedRootReal,
              dataDirReal,
              val.name,
              val.base64,
              fallbackMap[action]
            );
          } catch (err) {
            return {
              ok: false,
              code: err?.code || "CLI_FAILED",
              error: err?.message || "Failed to save artifact",
            };
          }
        } else {
          return { ok: false, code: "CLI_FAILED", error: "Export returned neither saved path nor file data" };
        }

        return {
          ok: true,
          action,
          summary: `Exported ${artifact.name} (${artifact.bytes} bytes).`,
          artifacts: [artifact],
          details: { docType, savedVia: val.saved ? "cli" : "bridge" },
          fingerprint: null,
          durationMs: duration(),
        };
      }

      if (action === "update_component_attr") {
        const inv = await this._invokeSnippet(detected, sessionId, "update_component_attr", {
          designator,
          attrKey,
          attrValue,
        });
        if (!inv.ok) return inv;
        let fingerprint = null;
        if (this.projectLoader) {
          try {
            fingerprint = this.projectLoader.computeFingerprint(targetPath).fingerprint;
          } catch {
            // Non-fatal
          }
        }
        return {
          ok: true,
          action,
          summary: `Updated ${designator}.${attrKey} and persisted changes.`,
          artifacts: [],
          details: inv.value || {},
          fingerprint,
          durationMs: duration(),
        };
      }

      return { ok: false, code: "INVALID_ARGS", error: `Unhandled action: ${action}` };
    });

    return sessionResult;
  }

  async close() {
    for (const controller of this._abortControllers) {
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }
    this._abortControllers.clear();

    if (this._activeSessions.size > 0) {
      let timer = null;
      await Promise.race([
        Promise.allSettled(Array.from(this._activeSessions)),
        new Promise((resolve) => {
          timer = setTimeout(resolve, CLOSE_DRAIN_CAP_MS);
          if (typeof timer.unref === "function") timer.unref();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
  }
}
