import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { computeProjectId, toForwardSlashes, StoreError } from "./annotation-store.mjs";

export const MAX_SCAN_DEPTH = 3;
export const MAX_PROJECT_RAW_BYTES = 64 * 1024 * 1024; // 64 MiB
export const MAX_PROJECT_FILES = 500;
export const MAX_PROJECT_WALK_DEPTH = 16;
export const MAX_PROJECT_VISITED_DIRS = 1000;
export const CHUNK_RAW_BYTES = 384 * 1024; // 384 KiB raw -> <= 512 KiB base64
export const MAX_LOAD_SESSIONS = 6;
export const LOAD_SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const MAX_EXPORT_BYTES = 15 * 1024 * 1024; // 15 MiB

const SINGLE_FILE_EXTS = new Map([
  [".epro2", "epro2"],
  [".zip", "zip"],
  [".esch2", "esch2"],
  [".epcb2", "epcb2"],
  [".epan2", "epan2"],
  [".esym2", "esym2"],
  [".elibz2", "elibz2"],
]);

export const EASYEDA_VALIDATE_FILE_EXTS = new Set([
  ".eprj3",
  ".epro2",
  ".esch2",
  ".epcb2",
  ".epan2",
  ".esym2",
  ".elibz2",
  ".elib2",
  ".elibu",
  ".epru",
]);

export const EASYEDA_DOCHEAD_SOURCE_EXTS = new Set([
  ".esch2",
  ".epcb2",
  ".epan2",
  ".elib2",
  ".epru",
]);

const SKIP_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "__pycache__",
  "exports",
  ".trash",
  "$recycle.bin",
  "system volume information",
]);

const SKIP_FILE_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

const SENSITIVE_SEGMENT_NAMES = new Set([
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".kube",
  ".docker",
  ".netrc",
  ".npmrc",
  ".git-credentials",
  ".pypirc",
  "id_rsa",
  "id_dsa",
  "id_ed25519",
  "id_ecdsa",
]);

const SENSITIVE_FILE_EXTS = new Set([
  ".pem",
  ".key",
  ".pfx",
  ".p12",
  ".jks",
  ".keystore",
  ".kdbx",
]);

const ENV_FILE_RE = /^\.env(?:\..+)?$/i;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const SAFE_BASENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const UNC_OR_DEVICE_RE = /^(?:\\\\|\/\/)/;

function makeError(code, message) {
  return new StoreError(code, message);
}

export function normCompare(p) {
  const clean = toForwardSlashes(p).replace(/\/+$/, "");
  return process.platform === "win32" ? clean.toLowerCase() : clean;
}

export function isWithinDir(candidateReal, rootReal) {
  const cand = normCompare(candidateReal);
  const root = normCompare(rootReal);
  if (!root || root === "/") {
    return cand.startsWith("/");
  }
  return cand === root || cand.startsWith(`${root}/`);
}

function getHomeDirCompareKey() {
  const home = os.homedir();
  let resolved = path.resolve(home);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // keep resolved
  }
  return normCompare(resolved);
}

function isHomeDirExact(realPath) {
  return normCompare(realPath) === getHomeDirCompareKey();
}

export function isSensitivePath(resolvedPath, { allowedDataDir = null } = {}) {
  const norm = normCompare(resolvedPath);
  const lower = norm.toLowerCase();
  const segments = lower.split("/").filter(Boolean);
  for (const seg of segments) {
    if (SENSITIVE_SEGMENT_NAMES.has(seg)) return true;
    if (ENV_FILE_RE.test(seg)) return true;
  }
  const base = segments.length > 0 ? segments[segments.length - 1] : "";
  if (base) {
    const ext = path.extname(base);
    if (ext && SENSITIVE_FILE_EXTS.has(ext)) return true;
  }
  if (/(?:^|\/)\.config\/gcloud(?:\/|$)/.test(lower)) return true;
  // Block all of /.gemini/ except when explicitly scoped inside PLUGIN_DATA
  if (/(?:^|\/)\.gemini(?:\/|$)/.test(lower)) {
    if (allowedDataDir && isWithinDir(resolvedPath, allowedDataDir)) {
      return false;
    }
    return true;
  }
  return false;
}

export function isSystemDirectory(resolvedPath) {
  const norm = normCompare(resolvedPath);
  if (process.platform === "win32") {
    const winSysRoots = [
      process.env.WINDIR || "C:/Windows",
      process.env.SystemRoot || "C:/Windows",
      process.env.ProgramFiles || "C:/Program Files",
      process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)",
      process.env.ProgramData || "C:/ProgramData",
    ]
      .filter(Boolean)
      .map((p) => normCompare(p));
    for (const root of winSysRoots) {
      if (norm === root || norm.startsWith(`${root}/`)) return true;
    }
    if (/^[a-z]:$/.test(norm) || /^[a-z]:\/$/.test(norm)) return true;
    return false;
  }

  const cmp = process.platform === "darwin" ? norm.toLowerCase() : norm;
  const posixSysRoots = [
    "/etc",
    "/private/etc",
    "/proc",
    "/sys",
    "/dev",
    "/boot",
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/var/run",
    "/private/var/run",
    "/system",
    "/library",
  ];
  if (cmp === "" || cmp === "/") return true;
  for (const root of posixSysRoots) {
    if (cmp === root || cmp.startsWith(`${root}/`)) return true;
  }
  return false;
}

function checkRawPathSafety(inputPath, label = "path") {
  if (typeof inputPath !== "string" || !inputPath.trim()) {
    throw makeError("INVALID_ARGS", `${label} must be a non-empty string`);
  }
  const trimmed = inputPath.trim();
  if (trimmed.includes("\0")) {
    throw makeError("PATH_DENIED", `${label} contains null byte`);
  }
  if (process.platform === "win32" && UNC_OR_DEVICE_RE.test(trimmed)) {
    throw makeError("PATH_DENIED", `${label} must not be a UNC or device path`);
  }
  if (TRAVERSAL_SEGMENT_RE.test(trimmed)) {
    throw makeError("PATH_DENIED", `${label} must not contain '..' traversal segments`);
  }
  return trimmed;
}

function resolveRealPathOrThrow(inputPath, label = "path") {
  const trimmed = checkRawPathSafety(inputPath, label);
  const abs = path.resolve(trimmed);
  if (isSensitivePath(abs)) {
    throw makeError("PATH_DENIED", `${label} points to a protected directory`);
  }
  if (isSystemDirectory(abs)) {
    throw makeError("PATH_DENIED", `${label} points to a system directory`);
  }
  let real;
  try {
    real = fs.realpathSync(abs);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      throw makeError("NOT_FOUND", `${label} does not exist`);
    }
    if (err?.code === "EACCES" || err?.code === "EPERM") {
      throw makeError("PATH_DENIED", `${label} is not accessible`);
    }
    throw makeError("INTERNAL_ERROR", `Failed to resolve ${label}: ${err?.message || err}`);
  }
  if (isSensitivePath(real)) {
    throw makeError("PATH_DENIED", `${label} resolves to a protected directory`);
  }
  if (isSystemDirectory(real)) {
    throw makeError("PATH_DENIED", `${label} resolves to a system directory`);
  }
  return real;
}

function extractConfigDirs(configPath) {
  if (!fs.existsSync(configPath)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return [];
  }
  const rawVal = parsed?.APP_PROJECT_DIR;
  const items = Array.isArray(rawVal) ? rawVal : typeof rawVal === "string" ? [rawVal] : [];
  const results = [];
  for (const item of items) {
    let dirPath = null;
    if (typeof item === "string") {
      dirPath = item;
    } else if (item && typeof item === "object") {
      if (typeof item.path === "string") dirPath = item.path;
      else if (typeof item.dir === "string") dirPath = item.dir;
      else if (typeof item.value === "string") dirPath = item.value;
    }
    if (!dirPath || !dirPath.trim()) continue;
    try {
      const real = resolveRealPathOrThrow(dirPath, "APP_PROJECT_DIR");
      if (fs.statSync(real).isDirectory() && !isHomeDirExact(real)) {
        results.push(real);
      }
    } catch {
      // Ignore stale or invalid entries in client config.json
    }
  }
  return results;
}

export function isEprj3Directory(dirPath) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".eprj3")) {
      return true;
    }
  }
  return false;
}

function isSupportedProjectPath(realPath) {
  let stat;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return false;
  }
  if (stat.isDirectory()) return isEprj3Directory(realPath);
  if (stat.isFile()) return SINGLE_FILE_EXTS.has(path.extname(realPath).toLowerCase());
  return false;
}

function collectProjectFiles(projectRootReal, { enforceLimits = true } = {}) {
  const rootStat = fs.statSync(projectRootReal);
  if (rootStat.isFile()) {
    if (enforceLimits && rootStat.size > MAX_PROJECT_RAW_BYTES) {
      throw makeError(
        "FILE_TOO_LARGE",
        `Project file exceeds 64 MiB limit (${rootStat.size} bytes)`
      );
    }
    const ext = path.extname(projectRootReal).toLowerCase();
    const kind = SINGLE_FILE_EXTS.get(ext);
    if (!kind) {
      throw makeError("INVALID_ARGS", `Unsupported project file extension: ${ext || "(none)"}`);
    }
    return {
      kind,
      projectDir: projectRootReal,
      files: [
        {
          realPath: projectRootReal,
          relPath: path.basename(projectRootReal),
          size: rootStat.size,
          mtimeMs: rootStat.mtimeMs,
        },
      ],
      totalRawBytes: rootStat.size,
      maxMtimeMs: rootStat.mtimeMs,
      capped: false,
    };
  }

  if (!rootStat.isDirectory() || !isEprj3Directory(projectRootReal)) {
    throw makeError("INVALID_ARGS", "Directory is not a recognized .eprj3 project folder");
  }

  const files = [];
  let totalRawBytes = 0;
  let maxMtimeMs = rootStat.mtimeMs;
  let capped = false;
  let visitedDirs = 0;

  function walk(dir, depth) {
    if (capped) return;
    if (depth > MAX_PROJECT_WALK_DEPTH) return;
    if (++visitedDirs > MAX_PROJECT_VISITED_DIRS) {
      if (enforceLimits) {
        throw makeError(
          "FILE_TOO_LARGE",
          `Project exceeds maximum allowed directory count (${MAX_PROJECT_VISITED_DIRS} directories)`
        );
      }
      capped = true;
      return;
    }

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      if (entry.isDirectory() && SKIP_DIR_NAMES.has(lower)) continue;
      if (entry.isFile() && SKIP_FILE_NAMES.has(lower)) continue;

      const fullPath = path.join(dir, entry.name);
      let lst;
      try {
        lst = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;

      if (lst.isDirectory()) {
        if (depth < MAX_PROJECT_WALK_DEPTH) {
          walk(fullPath, depth + 1);
        }
        if (capped) return;
        continue;
      }
      if (!lst.isFile()) continue;

      let realFile;
      try {
        realFile = fs.realpathSync(fullPath);
      } catch {
        continue;
      }
      if (!isWithinDir(realFile, projectRootReal)) {
        continue;
      }
      if (isSensitivePath(realFile)) {
        continue;
      }

      if (files.length + 1 > MAX_PROJECT_FILES) {
        if (enforceLimits) {
          throw makeError(
            "FILE_TOO_LARGE",
            `Project exceeds maximum allowed file count (${MAX_PROJECT_FILES} files)`
          );
        }
        capped = true;
        return;
      }
      if (totalRawBytes + lst.size > MAX_PROJECT_RAW_BYTES) {
        if (enforceLimits) {
          throw makeError(
            "FILE_TOO_LARGE",
            `Project exceeds 64 MiB total uncompressed size limit`
          );
        }
        capped = true;
        return;
      }

      const relPath = toForwardSlashes(path.relative(projectRootReal, realFile));
      files.push({
        realPath: realFile,
        relPath,
        size: lst.size,
        mtimeMs: lst.mtimeMs,
      });
      totalRawBytes += lst.size;
      if (lst.mtimeMs > maxMtimeMs) maxMtimeMs = lst.mtimeMs;
    }
  }

  walk(projectRootReal, 0);
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  return {
    kind: "eprj3",
    projectDir: projectRootReal,
    files,
    totalRawBytes,
    maxMtimeMs,
    capped,
  };
}

function hashFileManifest(files) {
  const hash = crypto.createHash("sha256");
  for (const f of files) {
    hash.update(`${f.relPath}\0${f.size}\0${f.mtimeMs}\n`, "utf8");
  }
  return hash.digest("hex");
}

function displayNameForProject(realPath, kind) {
  const base = path.basename(realPath);
  if (kind === "eprj3") {
    return base.replace(/\.eprj3$/i, "") || base;
  }
  const ext = path.extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

function normalizeProjectCandidate(rawPath) {
  const real = resolveRealPathOrThrow(rawPath, "projectPath");
  const stat = fs.statSync(real);
  if (stat.isFile() && path.extname(real).toLowerCase() === ".eprj3") {
    const parent = path.dirname(real);
    const parentReal = resolveRealPathOrThrow(parent, "projectPath");
    return parentReal;
  }
  return real;
}

export class ProjectLoader {
  constructor({ dataDir, projectRoots = [], annotationStore = null } = {}) {
    this.dataDir = path.resolve(
      dataDir || path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "lceda-workbench")
    );
    this.annotationStore = annotationStore;
    this.configuredRoots = [];
    for (const r of projectRoots) {
      if (typeof r !== "string" || !r.trim()) continue;
      try {
        const real = resolveRealPathOrThrow(r, "projectRoot");
        if (fs.statSync(real).isDirectory() && !isHomeDirExact(real)) {
          this.configuredRoots.push(real);
        }
      } catch {
        // Skip invalid configured root
      }
    }
    this._explicitAllowed = new Map(); // normCompare(real) -> { realPath, isDir }
    this._discoveredExtraProjects = new Map(); // normCompare(real) -> { realPath, isDir }
    this._loadCache = new Map(); // loadId -> { createdAt, chunks, totalChunks, totalCompressedBytes }
  }

  _getDataDirReal() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    return fs.realpathSync(this.dataDir);
  }

  _pruneLoadCache() {
    const now = Date.now();
    for (const [loadId, entry] of this._loadCache.entries()) {
      if (now - entry.createdAt > LOAD_SESSION_TTL_MS) {
        this._loadCache.delete(loadId);
      }
    }
    while (this._loadCache.size > MAX_LOAD_SESSIONS) {
      const oldestKey = this._loadCache.keys().next().value;
      if (!oldestKey) break;
      this._loadCache.delete(oldestKey);
    }
  }

  discoverRoots() {
    const roots = [];
    const seen = new Set();

    const addRoot = (dirPath, label) => {
      try {
        const real = resolveRealPathOrThrow(dirPath, "root");
        if (!fs.statSync(real).isDirectory()) return;
        if (isHomeDirExact(real)) return;
        const key = normCompare(real);
        if (seen.has(key)) return;
        seen.add(key);
        roots.push({ path: toForwardSlashes(real), realPath: real, label });
      } catch {
        // Ignore inaccessible or non-existent root
      }
    };

    if (this.configuredRoots.length > 0) {
      for (const r of this.configuredRoots) {
        addRoot(r, "custom");
      }
    } else {
      const docsDir = path.join(os.homedir(), "Documents");
      const editions = [
        { dir: "LCEDA-Pro", label: "LCEDA-Pro" },
        { dir: "EasyEDA-Pro", label: "EasyEDA-Pro" },
      ];
      for (const ed of editions) {
        const base = path.join(docsDir, ed.dir);
        const cfgPath = path.join(base, "config.json");
        const cfgDirs = extractConfigDirs(cfgPath);
        for (const projDir of cfgDirs) {
          addRoot(projDir, `${ed.label}/projects`);
        }
        const defaultProjectsDir = path.join(base, "projects");
        if (fs.existsSync(defaultProjectsDir)) {
          addRoot(defaultProjectsDir, `${ed.label}/projects`);
        }
        const exampleDir = path.join(base, "example-projects");
        if (fs.existsSync(exampleDir)) {
          addRoot(exampleDir, `${ed.label}/examples`);
        }
      }
    }

    return roots;
  }

  getAllowedRootPaths() {
    return this.discoverRoots().map((r) => r.realPath);
  }

  allowExplicitProject(projectPath) {
    const real = normalizeProjectCandidate(projectPath);
    // Validate that it is a real supported project before adding to allowlist
    const info = collectProjectFiles(real, { enforceLimits: false });
    this._explicitAllowed.set(normCompare(real), {
      realPath: real,
      isDir: info.kind === "eprj3",
    });
    if (this.annotationStore) {
      try {
        this.annotationStore.recordRecentPath(real);
      } catch {
        // Non-fatal
      }
    }
    return toForwardSlashes(real);
  }

  _matchesProjectEntry(realPath, candKey, projectReal, isDir) {
    if (isDir) {
      return isEprj3Directory(projectReal) && isWithinDir(realPath, projectReal);
    }
    return normCompare(projectReal) === candKey;
  }

  isPathAllowed(realPath) {
    const candKey = normCompare(realPath);
    for (const rootReal of this.getAllowedRootPaths()) {
      if (isWithinDir(realPath, rootReal)) return true;
    }
    for (const entry of this._explicitAllowed.values()) {
      if (this._matchesProjectEntry(realPath, candKey, entry.realPath, entry.isDir)) {
        return true;
      }
    }
    for (const entry of this._discoveredExtraProjects.values()) {
      if (this._matchesProjectEntry(realPath, candKey, entry.realPath, entry.isDir)) {
        return true;
      }
    }
    if (this.annotationStore) {
      for (const recent of this.annotationStore.getRecentPaths()) {
        try {
          const recentReal = normalizeProjectCandidate(recent);
          const stat = fs.statSync(recentReal);
          if (stat.isDirectory()) {
            // Only allow valid .eprj3 directories, never arbitrary parent dirs in index.json
            if (isEprj3Directory(recentReal) && isWithinDir(realPath, recentReal)) {
              return true;
            }
          } else if (stat.isFile()) {
            const ext = path.extname(recentReal).toLowerCase();
            if (SINGLE_FILE_EXTS.has(ext) && normCompare(recentReal) === candKey) {
              return true;
            }
          }
        } catch {
          // Ignore stale or invalid recent entry
        }
      }
    }
    return false;
  }

  validateProjectPath(projectPath, { allowExplicit = false } = {}) {
    const real = normalizeProjectCandidate(projectPath);
    if (!allowExplicit && !this.isPathAllowed(real)) {
      throw makeError("PATH_DENIED", "Project path is outside allowed project roots");
    }
    if (!isSupportedProjectPath(real)) {
      throw makeError("INVALID_ARGS", "projectPath must be a supported project folder (.eprj3) or file");
    }
    if (allowExplicit) {
      this.allowExplicitProject(real);
    }
    return real;
  }

  validateFilePath(filePath, { allowExplicit = false } = {}) {
    const real = resolveRealPathOrThrow(filePath, "filePath");
    const stat = fs.statSync(real);
    if (!stat.isFile()) {
      throw makeError("INVALID_ARGS", "filePath must point to a regular file");
    }
    if (!allowExplicit && !this.isPathAllowed(real)) {
      throw makeError("PATH_DENIED", "filePath is outside allowed project roots");
    }
    const ext = path.extname(real).toLowerCase();
    if (!EASYEDA_VALIDATE_FILE_EXTS.has(ext)) {
      throw makeError("INVALID_ARGS", `Unsupported EasyEDA file extension: ${ext || "(none)"}`);
    }
    return real;
  }

  listProjectSourceFiles(projectPath) {
    const real = this.validateProjectPath(projectPath);
    const info = collectProjectFiles(real, { enforceLimits: false });
    return info.files
      .filter((f) => EASYEDA_DOCHEAD_SOURCE_EXTS.has(path.extname(f.realPath).toLowerCase()))
      .map((f) => f.realPath);
  }

  _buildProjectEntry(realPath, rootLabel) {
    const info = collectProjectFiles(realPath, { enforceLimits: false });
    const normPath = toForwardSlashes(realPath);
    return {
      id: computeProjectId(normPath),
      name: displayNameForProject(realPath, info.kind),
      path: normPath,
      kind: info.kind,
      updatedAt: new Date(info.maxMtimeMs).toISOString(),
      fileCount: info.files.length,
      totalBytes: info.totalRawBytes,
      rootLabel,
    };
  }

  _scanRoot(rootReal, rootLabel, results, seenKeys) {
    const loader = this;
    function walk(dir, depth) {
      if (depth > MAX_SCAN_DEPTH) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }

      // Check if current directory itself is an .eprj3 project
      if (isEprj3Directory(dir)) {
        const key = normCompare(dir);
        if (!seenKeys.has(key)) {
          try {
            const entry = loader._buildProjectEntry(dir, rootLabel);
            seenKeys.add(key);
            results.push(entry);
          } catch {
            // Skip unreadable project
          }
        }
        return;
      }

      for (const entry of entries) {
        const lower = entry.name.toLowerCase();
        const fullPath = path.join(dir, entry.name);
        let lst;
        try {
          lst = fs.lstatSync(fullPath);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink()) continue;

        let real;
        try {
          real = fs.realpathSync(fullPath);
        } catch {
          continue;
        }
        if (!isWithinDir(real, rootReal)) continue;
        if (isSensitivePath(real) || isSystemDirectory(real)) continue;

        if (lst.isDirectory()) {
          if (SKIP_DIR_NAMES.has(lower)) continue;
          if (depth < MAX_SCAN_DEPTH || isEprj3Directory(real)) {
            walk(real, depth + 1);
          }
          continue;
        }

        if (!lst.isFile()) continue;
        if (SKIP_FILE_NAMES.has(lower)) continue;

        const ext = path.extname(lower);
        if (!SINGLE_FILE_EXTS.has(ext)) continue;
        const key = normCompare(real);
        if (seenKeys.has(key)) continue;
        try {
          const projectEntry = loader._buildProjectEntry(real, rootLabel);
          seenKeys.add(key);
          results.push(projectEntry);
        } catch {
          // Skip unreadable file
        }
      }
    }

    walk(rootReal, 0);
  }

  listProjects({ extraDir } = {}) {
    const roots = this.discoverRoots();
    const results = [];
    const seenKeys = new Set();

    for (const root of roots) {
      this._scanRoot(root.realPath, root.label, results, seenKeys);
    }

    // Ephemerally scan extraDir without ever adding it to permanent allowed roots
    if (extraDir !== undefined && extraDir !== null && extraDir !== "") {
      const extraReal = resolveRealPathOrThrow(extraDir, "extraDir");
      if (!fs.statSync(extraReal).isDirectory()) {
        throw makeError("INVALID_ARGS", "extraDir must be an existing directory");
      }
      if (isHomeDirExact(extraReal)) {
        throw makeError("PATH_DENIED", "Home directory cannot be scanned directly as extraDir");
      }
      const extraResults = [];
      this._scanRoot(extraReal, "custom", extraResults, seenKeys);
      for (const entry of extraResults) {
        results.push(entry);
        // Allowlist only individually discovered valid EasyEDA projects (excluding generic .zip)
        if (entry.kind !== "zip") {
          try {
            const entryReal = fs.realpathSync(entry.path);
            this._discoveredExtraProjects.set(normCompare(entryReal), {
              realPath: entryReal,
              isDir: entry.kind === "eprj3",
            });
          } catch {
            // ignore
          }
        }
      }
    }

    const recentPaths = this.annotationStore ? this.annotationStore.getRecentPaths() : [];
    for (const recent of recentPaths) {
      try {
        const real = normalizeProjectCandidate(recent);
        if (!isSupportedProjectPath(real)) continue;
        const key = normCompare(real);
        if (seenKeys.has(key)) continue;
        const entry = this._buildProjectEntry(real, "recent");
        seenKeys.add(key);
        results.push(entry);
      } catch {
        // Skip deleted or unsafe recent entries
      }
    }

    results.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));

    return {
      projects: results,
      projectRoots: roots.map((r) => r.path),
      recentPaths,
    };
  }

  computeFingerprint(projectPath, { allowExplicit = false } = {}) {
    const real = this.validateProjectPath(projectPath, { allowExplicit });
    const info = collectProjectFiles(real, { enforceLimits: false });
    return {
      projectPath: toForwardSlashes(real),
      kind: info.kind,
      fingerprint: hashFileManifest(info.files),
      updatedAt: new Date(info.maxMtimeMs).toISOString(),
      fileCount: info.files.length,
      totalRawBytes: info.totalRawBytes,
    };
  }

  checkProjectChanged(projectPath, previousFingerprint) {
    if (typeof previousFingerprint !== "string") {
      throw makeError("INVALID_ARGS", "fingerprint must be a string");
    }
    const current = this.computeFingerprint(projectPath);
    return {
      changed: current.fingerprint !== previousFingerprint,
      fingerprint: current.fingerprint,
      updatedAt: current.updatedAt,
      fileCount: current.fileCount,
    };
  }

  createLoadSession(projectPath, { allowExplicit = false } = {}) {
    this._pruneLoadCache();
    const real = this.validateProjectPath(projectPath, { allowExplicit });
    const info = collectProjectFiles(real, { enforceLimits: true });

    const entries = [];
    for (const f of info.files) {
      const buf = fs.readFileSync(f.realPath);
      entries.push({
        path: f.relPath,
        base64: buf.toString("base64"),
      });
    }

    const packJson = JSON.stringify({
      format: "lceda-pack-v1",
      entries,
    });
    const compressed = zlib.gzipSync(Buffer.from(packJson, "utf8"), { level: 6 });

    const chunks = [];
    if (compressed.length === 0) {
      chunks.push(Buffer.alloc(0));
    } else {
      for (let offset = 0; offset < compressed.length; offset += CHUNK_RAW_BYTES) {
        chunks.push(compressed.subarray(offset, Math.min(offset + CHUNK_RAW_BYTES, compressed.length)));
      }
    }

    const loadId = crypto.randomBytes(12).toString("hex");
    this._loadCache.set(loadId, {
      createdAt: Date.now(),
      chunks,
      totalChunks: chunks.length,
      totalCompressedBytes: compressed.length,
    });
    this._pruneLoadCache();

    const normPath = toForwardSlashes(real);
    const projectId = computeProjectId(normPath);
    if (this.annotationStore) {
      try {
        this.annotationStore.recordRecentPath(normPath, projectId);
      } catch {
        // Non-fatal
      }
    }

    return {
      loadId,
      projectId,
      projectName: displayNameForProject(real, info.kind),
      projectPath: normPath,
      kind: info.kind,
      fingerprint: hashFileManifest(info.files),
      updatedAt: new Date(info.maxMtimeMs).toISOString(),
      fileCount: info.files.length,
      totalRawBytes: info.totalRawBytes,
      totalCompressedBytes: compressed.length,
      totalChunks: chunks.length,
    };
  }

  getLoadChunk(loadId, chunkIndex) {
    this._pruneLoadCache();
    if (typeof loadId !== "string" || !loadId.trim()) {
      throw makeError("INVALID_ARGS", "loadId must be a non-empty string");
    }
    const entry = this._loadCache.get(loadId);
    if (!entry) {
      throw makeError("LOAD_EXPIRED", "Load session not found or expired; please reload the project");
    }
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= entry.totalChunks) {
      throw makeError(
        "INVALID_ARGS",
        `chunkIndex out of range (expected 0..${entry.totalChunks - 1})`
      );
    }

    const dataBase64 = entry.chunks[chunkIndex].toString("base64");
    const totalChunks = entry.totalChunks;

    if (chunkIndex === totalChunks - 1) {
      // Evict completed load buffer immediately after final chunk is served
      this._loadCache.delete(loadId);
    } else {
      // Refresh LRU position
      this._loadCache.delete(loadId);
      this._loadCache.set(loadId, entry);
    }

    return {
      loadId,
      chunkIndex,
      totalChunks,
      dataBase64,
    };
  }

  resolveSafeExportDir(projectPath) {
    const dataDirReal = this._getDataDirReal();
    let exportDir = path.join(dataDirReal, "exports");
    let expectedRootReal = dataDirReal;

    if (typeof projectPath === "string" && projectPath.trim()) {
      checkRawPathSafety(projectPath, "projectPath");
      let projectReal = null;
      try {
        projectReal = this.validateProjectPath(projectPath);
      } catch {
        projectReal = null;
      }
      if (projectReal && fs.statSync(projectReal).isDirectory() && isEprj3Directory(projectReal)) {
        exportDir = path.join(projectReal, "exports");
        expectedRootReal = projectReal;
      }
    }

    // Refuse symlinked exports directory before mkdirSync / realpathSync
    try {
      if (fs.lstatSync(exportDir).isSymbolicLink()) {
        throw makeError("PATH_DENIED", "Refusing to write into symlinked exports directory");
      }
    } catch (err) {
      if (err instanceof StoreError) throw err;
    }

    fs.mkdirSync(exportDir, { recursive: true });
    const exportDirReal = fs.realpathSync(exportDir);
    if (!isWithinDir(exportDirReal, expectedRootReal)) {
      throw makeError("PATH_DENIED", "Export directory escapes allowed project root");
    }
    if (isSensitivePath(exportDirReal, { allowedDataDir: dataDirReal }) || isSystemDirectory(exportDirReal)) {
      throw makeError("PATH_DENIED", "Export directory resolves to a protected or system location");
    }

    return { exportDirReal, expectedRootReal, dataDirReal };
  }

  getExportDirForProject(projectPath) {
    return this.resolveSafeExportDir(projectPath).exportDirReal;
  }

  saveCanvasImage({ projectPath, fileName, format, dataBase64 }) {
    if (format !== "png" && format !== "svg") {
      throw makeError("INVALID_ARGS", "format must be 'png' or 'svg'");
    }
    if (typeof fileName !== "string" || !fileName.trim()) {
      throw makeError("INVALID_ARGS", "fileName must be a non-empty string");
    }
    const trimmedName = fileName.trim();
    if (trimmedName.includes("\0") || trimmedName.includes("/") || trimmedName.includes("\\") || trimmedName.includes("..")) {
      throw makeError("PATH_DENIED", "fileName must be a simple basename without path separators or '..'");
    }
    if (!SAFE_BASENAME_RE.test(trimmedName) || WINDOWS_RESERVED_NAME_RE.test(trimmedName)) {
      throw makeError("INVALID_ARGS", "fileName contains invalid characters");
    }

    const expectedExt = `.${format}`;
    const ext = path.extname(trimmedName).toLowerCase();
    let finalName = trimmedName;
    if (!ext) {
      finalName = `${trimmedName}${expectedExt}`;
    } else if (ext !== expectedExt) {
      throw makeError("INVALID_ARGS", `fileName extension must match format '${expectedExt}'`);
    }

    if (typeof dataBase64 !== "string" || !dataBase64.trim()) {
      throw makeError("INVALID_ARGS", "dataBase64 must be a non-empty base64 string");
    }
    let cleanB64 = dataBase64.trim();
    const dataUrlMatch = /^data:image\/(?:png|svg\+xml);base64,(.+)$/is.exec(cleanB64);
    if (dataUrlMatch) {
      cleanB64 = dataUrlMatch[1];
    }
    const buffer = Buffer.from(cleanB64, "base64");
    if (buffer.length === 0) {
      throw makeError("INVALID_ARGS", "Decoded image data is empty");
    }
    if (buffer.length > MAX_EXPORT_BYTES) {
      throw makeError("FILE_TOO_LARGE", `Export image exceeds 15 MiB limit (${buffer.length} bytes)`);
    }

    const { exportDirReal } = this.resolveSafeExportDir(projectPath);
    const outPath = path.resolve(exportDirReal, finalName);
    if (!isWithinDir(outPath, exportDirReal)) {
      throw makeError("PATH_DENIED", "Export target escapes export directory");
    }
    try {
      if (fs.existsSync(outPath) && fs.lstatSync(outPath).isSymbolicLink()) {
        throw makeError("PATH_DENIED", "Refusing to overwrite symbolic link");
      }
    } catch (err) {
      if (err instanceof StoreError) throw err;
    }

    fs.writeFileSync(outPath, buffer);
    return {
      path: toForwardSlashes(outPath),
      bytes: buffer.length,
      format,
    };
  }
}
