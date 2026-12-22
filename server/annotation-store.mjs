import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_ANNOTATION_BYTES = 768 * 1024; // 768 KiB (stays safely under Antigravity 1 MiB CallToolResult cap)
export const MAX_GET_ANNOTATIONS_BYTES = 480 * 1024; // Safely under 512 KiB including MCP envelope
const MAX_SELECTION_BYTES = 256 * 1024; // 256 KiB
const MAX_RECENT_PATHS = 20;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const UNC_OR_DEVICE_RE = /^(?:\\\\|\/\/)/;
const ALLOWED_ANNOTATION_GROUPS = new Set(["schematic", "pcb"]);
const ALLOWED_ANNOTATION_TYPES = new Set(["text", "rectangle", "circle"]);
const ALLOWED_ANNOTATION_STATUSES = new Set(["pending", "resolved"]);
const RENAME_MAX_ATTEMPTS = 5;
const RENAME_RETRY_DELAYS_MS = [15, 25, 35, 45];

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback busy wait only if Atomics.wait unavailable
    }
  }
}

export class StoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "StoreError";
    this.code = code;
  }
}

export function toForwardSlashes(p) {
  return String(p || "").replace(/\\/g, "/");
}

export function normalizeProjectPath(projectPath) {
  if (typeof projectPath !== "string" || !projectPath.trim()) {
    throw new StoreError("INVALID_ARGS", "projectPath must be a non-empty string");
  }
  const trimmed = projectPath.trim();
  if (trimmed.includes("\0")) {
    throw new StoreError("PATH_DENIED", "projectPath contains null byte");
  }
  if (process.platform === "win32" && UNC_OR_DEVICE_RE.test(trimmed)) {
    throw new StoreError("PATH_DENIED", "projectPath must not be a UNC or device path");
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) {
    throw new StoreError("PATH_DENIED", "projectPath must not contain '..' traversal segments");
  }
  let resolved = path.resolve(trimmed);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // Keep path.resolve result when path no longer exists (e.g. reading old annotations)
  }
  // Normalize *.eprj3 manifest file paths to their parent project directory so projectId matches ProjectLoader
  if (path.extname(resolved).toLowerCase() === ".eprj3") {
    let isDir = false;
    try {
      isDir = fs.statSync(resolved).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      resolved = path.dirname(resolved);
      try {
        resolved = fs.realpathSync(resolved);
      } catch {
        // Keep dirname if parent no longer exists
      }
    }
  }
  return toForwardSlashes(resolved).replace(/\/+$/, "") || "/";
}

function pathComparisonKey(normalizedPath) {
  const clean = toForwardSlashes(normalizedPath).replace(/\/+$/, "");
  return process.platform === "win32" ? clean.toLowerCase() : clean;
}

export function computeProjectId(projectPath) {
  const norm = normalizeProjectPath(projectPath);
  const key = pathComparisonKey(norm);
  return crypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
}

export function validateSafeId(projectId) {
  if (typeof projectId !== "string" || !SAFE_ID_RE.test(projectId)) {
    throw new StoreError("INVALID_ARGS", "Invalid projectId format (expected 1-64 alphanumeric, dash, or underscore chars)");
  }
  return projectId;
}

function isTransientRenameError(err) {
  return err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES";
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  try {
    if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
      throw new StoreError("PATH_DENIED", "Refusing to overwrite symbolic link");
    }
  } catch (err) {
    if (err instanceof StoreError) throw err;
  }

  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  try {
    let lastErr = null;
    for (let attempt = 0; attempt < RENAME_MAX_ATTEMPTS; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (process.platform === "win32" && isTransientRenameError(err) && attempt < RENAME_MAX_ATTEMPTS - 1) {
          sleepSync(RENAME_RETRY_DELAYS_MS[attempt] ?? 40);
          continue;
        }
        break;
      }
    }
    // Never unlink filePath before rename! On persistent Windows lock, copy in-place so target never disappears.
    if (process.platform === "win32" && isTransientRenameError(lastErr)) {
      fs.copyFileSync(tmpPath, filePath);
      return;
    }
    throw lastErr;
  } finally {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.rmSync(tmpPath, { force: true });
      }
    } catch {
      // Best-effort temp cleanup
    }
  }
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function isFiniteCoord(val) {
  return typeof val === "number" && Number.isFinite(val) && Math.abs(val) <= 1e9;
}

function validateCreator(creator, pathLabel) {
  if (!isPlainObject(creator)) {
    throw new StoreError("INVALID_ARGS", `${pathLabel} must be an object with id and name`);
  }
  if (typeof creator.id !== "string" || !creator.id.trim() || creator.id.length > 200) {
    throw new StoreError("INVALID_ARGS", `${pathLabel}.id must be a non-empty string (<= 200 chars)`);
  }
  if (typeof creator.name !== "string" || !creator.name.trim() || creator.name.length > 200) {
    throw new StoreError("INVALID_ARGS", `${pathLabel}.name must be a non-empty string (<= 200 chars)`);
  }
}

function validateAnnotationGeometry(geometry, type, index) {
  if (!isPlainObject(geometry)) {
    throw new StoreError("INVALID_ARGS", `snapshot.annotations[${index}].geometry must be an object`);
  }
  if (type === "text") {
    if (!isFiniteCoord(geometry.x) || !isFiniteCoord(geometry.y)) {
      throw new StoreError("INVALID_ARGS", `snapshot.annotations[${index}].geometry requires finite x and y`);
    }
    return;
  }
  if (
    !isFiniteCoord(geometry.x) ||
    !isFiniteCoord(geometry.y) ||
    !isFiniteCoord(geometry.width) ||
    !isFiniteCoord(geometry.height)
  ) {
    throw new StoreError(
      "INVALID_ARGS",
      `snapshot.annotations[${index}].geometry for '${type}' requires finite x, y, width, height`
    );
  }
  if (geometry.width <= 0 || geometry.height <= 0) {
    throw new StoreError(
      "INVALID_ARGS",
      `snapshot.annotations[${index}].geometry width and height must be > 0`
    );
  }
  if (type === "circle" && Math.abs(geometry.width - geometry.height) > 1e-6) {
    throw new StoreError(
      "INVALID_ARGS",
      `snapshot.annotations[${index}].geometry for 'circle' requires width === height > 0`
    );
  }
}

function validateAnnotationItem(item, index) {
  if (!isPlainObject(item)) {
    throw new StoreError("INVALID_ARGS", `snapshot.annotations[${index}] must be an object`);
  }
  if (typeof item.id !== "string" || !item.id.trim() || item.id.length > 200) {
    throw new StoreError("INVALID_ARGS", `snapshot.annotations[${index}].id must be a non-empty string`);
  }
  if (typeof item.documentId !== "string" || !item.documentId.trim() || item.documentId.length > 200) {
    throw new StoreError("INVALID_ARGS", `snapshot.annotations[${index}].documentId must be a non-empty string`);
  }
  if (!ALLOWED_ANNOTATION_GROUPS.has(item.group)) {
    throw new StoreError(
      "INVALID_ARGS",
      `snapshot.annotations[${index}].group must be 'schematic' or 'pcb'`
    );
  }
  if (!ALLOWED_ANNOTATION_TYPES.has(item.type)) {
    throw new StoreError(
      "INVALID_ARGS",
      `snapshot.annotations[${index}].type must be 'text', 'rectangle', or 'circle'`
    );
  }
  validateAnnotationGeometry(item.geometry, item.type, index);
  if (typeof item.text !== "string" || item.text.length > 10000) {
    throw new StoreError("INVALID_ARGS", `snapshot.annotations[${index}].text must be a string (<= 10000 chars)`);
  }
  if (item.creator !== undefined) {
    validateCreator(item.creator, `snapshot.annotations[${index}].creator`);
  }
  if (item.createdAt !== undefined && typeof item.createdAt !== "string") {
    throw new StoreError("INVALID_ARGS", `snapshot.annotations[${index}].createdAt must be a string`);
  }
  if (item.updatedAt !== undefined && typeof item.updatedAt !== "string") {
    throw new StoreError("INVALID_ARGS", `snapshot.annotations[${index}].updatedAt must be a string`);
  }
  if (!ALLOWED_ANNOTATION_STATUSES.has(item.status)) {
    throw new StoreError(
      "INVALID_ARGS",
      `snapshot.annotations[${index}].status must be 'pending' or 'resolved'`
    );
  }
  if (!Array.isArray(item.replies)) {
    throw new StoreError("INVALID_ARGS", `snapshot.annotations[${index}].replies must be an array`);
  }
  for (let r = 0; r < item.replies.length; r++) {
    const reply = item.replies[r];
    if (!isPlainObject(reply)) {
      throw new StoreError("INVALID_ARGS", `snapshot.annotations[${index}].replies[${r}] must be an object`);
    }
    if (typeof reply.id !== "string" || !reply.id.trim() || reply.id.length > 200) {
      throw new StoreError("INVALID_ARGS", `snapshot.annotations[${index}].replies[${r}].id must be a non-empty string`);
    }
    if (typeof reply.text !== "string" || reply.text.length > 10000) {
      throw new StoreError("INVALID_ARGS", `snapshot.annotations[${index}].replies[${r}].text must be a string`);
    }
    if (reply.creator !== undefined) {
      validateCreator(reply.creator, `snapshot.annotations[${index}].replies[${r}].creator`);
    }
    if (reply.createdAt !== undefined && typeof reply.createdAt !== "string") {
      throw new StoreError("INVALID_ARGS", `snapshot.annotations[${index}].replies[${r}].createdAt must be a string`);
    }
  }
}

function validateDocumentsList(documents) {
  for (let i = 0; i < documents.length; i++) {
    const doc = documents[i];
    if (!isPlainObject(doc)) {
      throw new StoreError("INVALID_ARGS", `snapshot.documents[${i}] must be an object`);
    }
    if (typeof doc.id !== "string" || !doc.id.trim()) {
      throw new StoreError("INVALID_ARGS", `snapshot.documents[${i}].id must be a non-empty string`);
    }
    if (doc.group !== undefined && !ALLOWED_ANNOTATION_GROUPS.has(doc.group)) {
      throw new StoreError("INVALID_ARGS", `snapshot.documents[${i}].group must be 'schematic' or 'pcb'`);
    }
    if (doc.title !== undefined && typeof doc.title !== "string") {
      throw new StoreError("INVALID_ARGS", `snapshot.documents[${i}].title must be a string`);
    }
  }
}

function countStatuses(annotations) {
  let pendingCount = 0;
  let resolvedCount = 0;
  for (const item of annotations) {
    if (item && item.status === "resolved") {
      resolvedCount++;
    } else if (item && item.status === "pending") {
      pendingCount++;
    } else {
      pendingCount++;
    }
  }
  return { pendingCount, resolvedCount };
}

export class AnnotationStore {
  constructor(dataDir) {
    if (typeof dataDir !== "string" || !dataDir.trim()) {
      throw new StoreError("INVALID_ARGS", "dataDir must be a non-empty string");
    }
    this.dataDir = path.resolve(dataDir);
    this.annotationsDir = path.join(this.dataDir, "annotations");
    this.indexPath = path.join(this.annotationsDir, "index.json");
    fs.mkdirSync(this.annotationsDir, { recursive: true });
  }

  _resolveScopedPath(fileName) {
    const resolved = path.resolve(this.annotationsDir, fileName);
    const base = path.resolve(this.annotationsDir) + path.sep;
    if (!resolved.startsWith(base)) {
      throw new StoreError("PATH_DENIED", "Resolved annotation file escapes annotations directory");
    }
    return resolved;
  }

  _readIndex() {
    const data = readJsonSafe(this.indexPath);
    if (!isPlainObject(data)) {
      return { byId: {}, byPathKey: {}, recentPaths: [] };
    }
    return {
      byId: isPlainObject(data.byId) ? { ...data.byId } : {},
      byPathKey: isPlainObject(data.byPathKey) ? { ...data.byPathKey } : {},
      recentPaths: Array.isArray(data.recentPaths)
        ? data.recentPaths.filter((p) => typeof p === "string" && p.trim()).slice(0, MAX_RECENT_PATHS)
        : [],
    };
  }

  _writeIndex(index) {
    const normalized = {
      byId: index.byId,
      byPathKey: index.byPathKey,
      recentPaths: index.recentPaths.slice(0, MAX_RECENT_PATHS),
      updatedAt: new Date().toISOString(),
    };
    writeFileAtomic(this.indexPath, JSON.stringify(normalized, null, 2));
  }

  _touchIndex(index, projectId, projectPath, { addRecent = true } = {}) {
    if (projectId && projectPath) {
      const norm = normalizeProjectPath(projectPath);
      const key = pathComparisonKey(norm);
      index.byId[projectId] = norm;
      index.byPathKey[key] = projectId;
      if (addRecent) {
        index.recentPaths = [
          norm,
          ...index.recentPaths.filter((p) => pathComparisonKey(p) !== key),
        ].slice(0, MAX_RECENT_PATHS);
      }
    }
  }

  recordRecentPath(projectPath, explicitId) {
    const norm = normalizeProjectPath(projectPath);
    const id = explicitId ? validateSafeId(explicitId) : computeProjectId(norm);
    const index = this._readIndex();
    this._touchIndex(index, id, norm, { addRecent: true });
    this._writeIndex(index);
    return { projectId: id, projectPath: norm };
  }

  getRecentPaths() {
    return this._readIndex().recentPaths;
  }

  _resolveProjectIdentity({ projectId, projectPath }) {
    const index = this._readIndex();
    let resolvedId = null;
    let resolvedPath = null;

    if (projectId !== undefined && projectId !== null && projectId !== "") {
      resolvedId = validateSafeId(projectId);
    }
    if (projectPath !== undefined && projectPath !== null && projectPath !== "") {
      resolvedPath = normalizeProjectPath(projectPath);
      if (!resolvedId) {
        const key = pathComparisonKey(resolvedPath);
        resolvedId = index.byPathKey[key] || computeProjectId(resolvedPath);
      }
    }
    if (resolvedId && !resolvedPath && typeof index.byId[resolvedId] === "string") {
      resolvedPath = index.byId[resolvedId];
    }

    return { projectId: resolvedId, projectPath: resolvedPath, index };
  }

  saveAnnotations({ projectId, projectPath, snapshot }) {
    if (!isPlainObject(snapshot)) {
      throw new StoreError("INVALID_ARGS", "snapshot must be a JSON object");
    }
    if (snapshot.schemaVersion !== 1) {
      throw new StoreError("INVALID_ARGS", "snapshot.schemaVersion must be 1");
    }
    if (!Array.isArray(snapshot.annotations)) {
      throw new StoreError("INVALID_ARGS", "snapshot.annotations must be an array");
    }
    if (snapshot.documents !== undefined && !Array.isArray(snapshot.documents)) {
      throw new StoreError("INVALID_ARGS", "snapshot.documents must be an array");
    }
    if (Array.isArray(snapshot.documents)) {
      validateDocumentsList(snapshot.documents);
    }
    for (let i = 0; i < snapshot.annotations.length; i++) {
      validateAnnotationItem(snapshot.annotations[i], i);
    }

    const { projectId: resolvedId, projectPath: resolvedPath, index } = this._resolveProjectIdentity({
      projectId,
      projectPath,
    });
    if (!resolvedId) {
      throw new StoreError("INVALID_ARGS", "Either projectId or projectPath is required");
    }

    const normalizedSnapshot = {
      schemaVersion: 1,
      projectId: typeof snapshot.projectId === "string" && snapshot.projectId ? snapshot.projectId : resolvedId,
      revision: typeof snapshot.revision === "string" ? snapshot.revision : "",
      documents: Array.isArray(snapshot.documents) ? snapshot.documents : [],
      annotations: snapshot.annotations,
    };

    const json = JSON.stringify(normalizedSnapshot);
    const byteLen = Buffer.byteLength(json, "utf8");
    if (byteLen > MAX_ANNOTATION_BYTES) {
      throw new StoreError("FILE_TOO_LARGE", `Annotation snapshot exceeds 768 KiB limit (${byteLen} bytes)`);
    }

    const filePath = this._resolveScopedPath(`${resolvedId}.json`);
    writeFileAtomic(filePath, json);

    if (resolvedPath) {
      this._touchIndex(index, resolvedId, resolvedPath, { addRecent: true });
      this._writeIndex(index);
    }

    const { pendingCount } = countStatuses(normalizedSnapshot.annotations);
    return {
      projectId: resolvedId,
      savedAt: new Date().toISOString(),
      count: normalizedSnapshot.annotations.length,
      pendingCount,
    };
  }

  saveSelection({ projectId, projectPath, selection }) {
    if (selection !== null && !isPlainObject(selection)) {
      throw new StoreError("INVALID_ARGS", "selection must be an object or null");
    }

    const { projectId: resolvedId, projectPath: resolvedPath, index } = this._resolveProjectIdentity({
      projectId,
      projectPath,
    });
    if (!resolvedId) {
      throw new StoreError("INVALID_ARGS", "Either projectId or projectPath is required");
    }

    const updatedAt = new Date().toISOString();
    const payload = selection === null ? null : { ...selection, updatedAt };
    const json = JSON.stringify(payload);
    const byteLen = Buffer.byteLength(json, "utf8");
    if (byteLen > MAX_SELECTION_BYTES) {
      throw new StoreError("FILE_TOO_LARGE", `Selection payload exceeds 256 KiB limit (${byteLen} bytes)`);
    }

    const filePath = this._resolveScopedPath(`${resolvedId}.selection.json`);
    writeFileAtomic(filePath, json);

    if (resolvedPath) {
      this._touchIndex(index, resolvedId, resolvedPath, { addRecent: true });
      this._writeIndex(index);
    }

    return {
      projectId: resolvedId,
      updatedAt,
    };
  }

  getAnnotations({ projectPath, projectId, statusFilter = "all", maxBytes = MAX_GET_ANNOTATIONS_BYTES } = {}) {
    if (statusFilter !== "all" && statusFilter !== "pending" && statusFilter !== "resolved") {
      throw new StoreError("INVALID_ARGS", "statusFilter must be 'all', 'pending', or 'resolved'");
    }

    const { projectId: resolvedId, projectPath: resolvedPath } = this._resolveProjectIdentity({
      projectId,
      projectPath,
    });
    if (!resolvedId) {
      return {
        projectId: null,
        projectPath: resolvedPath,
        annotations: null,
        pendingCount: 0,
        resolvedCount: 0,
        selection: null,
      };
    }

    const annPath = this._resolveScopedPath(`${resolvedId}.json`);
    const selPath = this._resolveScopedPath(`${resolvedId}.selection.json`);
    const rawSnapshot = readJsonSafe(annPath);
    const rawSelection = readJsonSafe(selPath);
    const selection = isPlainObject(rawSelection) ? rawSelection : null;

    if (!isPlainObject(rawSnapshot) || rawSnapshot.schemaVersion !== 1 || !Array.isArray(rawSnapshot.annotations)) {
      return {
        projectId: resolvedId,
        projectPath: resolvedPath,
        annotations: null,
        pendingCount: 0,
        resolvedCount: 0,
        selection,
      };
    }

    const { pendingCount, resolvedCount } = countStatuses(rawSnapshot.annotations);
    let filtered = rawSnapshot.annotations;
    if (statusFilter === "pending") {
      filtered = rawSnapshot.annotations.filter((a) => a && a.status !== "resolved");
    } else if (statusFilter === "resolved") {
      filtered = rawSnapshot.annotations.filter((a) => a && a.status === "resolved");
    }

    const result = {
      projectId: resolvedId,
      projectPath: resolvedPath,
      annotations: {
        schemaVersion: 1,
        projectId: rawSnapshot.projectId || resolvedId,
        revision: typeof rawSnapshot.revision === "string" ? rawSnapshot.revision : "",
        documents: Array.isArray(rawSnapshot.documents) ? rawSnapshot.documents : [],
        annotations: [...filtered],
      },
      pendingCount,
      resolvedCount,
      selection,
    };

    const budget = typeof maxBytes === "number" && maxBytes > 0 ? maxBytes : MAX_GET_ANNOTATIONS_BYTES;
    if (Buffer.byteLength(JSON.stringify(result), "utf8") > budget) {
      let truncated = false;
      while (
        result.annotations.annotations.length > 0 &&
        Buffer.byteLength(JSON.stringify({ ...result, truncated: true }), "utf8") > budget
      ) {
        result.annotations.annotations.pop();
        truncated = true;
      }
      if (truncated) {
        result.truncated = true;
      }
    }

    return result;
  }
}
