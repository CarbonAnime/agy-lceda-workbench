import fs from "node:fs";
import path from "node:path";

const MAX_QUICK_DEPTH = 3;
const MAX_QUICK_ENTRIES = 500;
const SKIP_WATCH_DIRS = new Set(["node_modules", ".git", "exports"]);

export function getQuickMtimeSummary(targetPath) {
  let rootStat;
  try {
    rootStat = fs.statSync(targetPath);
  } catch {
    return { exists: false, isDirectory: false, mtimeMs: 0, maxMtimeMs: 0, seen: 0 };
  }

  if (!rootStat.isDirectory()) {
    return {
      exists: true,
      isDirectory: false,
      mtimeMs: rootStat.mtimeMs,
      maxMtimeMs: rootStat.mtimeMs,
      seen: 1,
    };
  }

  let maxMtimeMs = rootStat.mtimeMs;
  let seen = 1;

  function walk(dir, depth) {
    if (depth > MAX_QUICK_DEPTH || seen >= MAX_QUICK_ENTRIES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen >= MAX_QUICK_ENTRIES) break;
      if (SKIP_WATCH_DIRS.has(entry.name.toLowerCase())) continue;
      const fullPath = path.join(dir, entry.name);
      let stat;
      try {
        stat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      seen++;
      if (stat.mtimeMs > maxMtimeMs) {
        maxMtimeMs = stat.mtimeMs;
      }
      if (stat.isDirectory() && depth < MAX_QUICK_DEPTH) {
        walk(fullPath, depth + 1);
      }
    }
  }

  walk(targetPath, 0);
  return {
    exists: true,
    isDirectory: true,
    mtimeMs: rootStat.mtimeMs,
    maxMtimeMs,
    seen,
  };
}

function collectWatchSubdirs(rootDir, maxSubdirs = 32) {
  const dirs = [];
  let rootStat;
  try {
    rootStat = fs.statSync(rootDir);
  } catch {
    return dirs;
  }
  if (!rootStat.isDirectory()) return dirs;

  function walk(dir, depth) {
    if (depth > 2 || dirs.length >= maxSubdirs) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (dirs.length >= maxSubdirs) break;
      if (SKIP_WATCH_DIRS.has(entry.name.toLowerCase())) continue;
      const fullPath = path.join(dir, entry.name);
      let lst;
      try {
        lst = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      dirs.push(fullPath);
      if (depth < 2) walk(fullPath, depth + 1);
    }
  }

  walk(rootDir, 0);
  return dirs;
}

export class ProjectWatcher {
  constructor({ computeFingerprint, onChange } = {}) {
    this.computeFingerprint = typeof computeFingerprint === "function" ? computeFingerprint : null;
    this.onChange = typeof onChange === "function" ? onChange : null;
    this._watchers = new Map();
    this._closed = false;
  }

  check(projectPath, previousFingerprint) {
    if (!this.computeFingerprint) {
      throw new Error("ProjectWatcher requires a computeFingerprint function");
    }
    const current = this.computeFingerprint(projectPath);
    return {
      changed: current.fingerprint !== previousFingerprint,
      fingerprint: current.fingerprint,
      updatedAt: current.updatedAt,
      fileCount: current.fileCount,
    };
  }

  watch(projectPath, { useFsWatch = false, debounceMs = 400 } = {}) {
    if (this._closed || !projectPath) return false;
    const key = path.resolve(projectPath);
    if (this._watchers.has(key)) return true;

    let initialFingerprint = null;
    if (this.computeFingerprint) {
      try {
        initialFingerprint = this.computeFingerprint(key).fingerprint;
      } catch {
        return false;
      }
    }

    const state = {
      path: key,
      fingerprint: initialFingerprint,
      lastQuickMtime: getQuickMtimeSummary(key).maxMtimeMs,
      fsWatchers: [],
      debounceTimer: null,
    };

    if (useFsWatch && this.onChange) {
      try {
        const triggerCheck = () => {
          if (this._closed || !this._watchers.has(key)) return;
          if (state.debounceTimer) clearTimeout(state.debounceTimer);
          state.debounceTimer = setTimeout(() => {
            state.debounceTimer = null;
            if (this._closed || !this._watchers.has(key)) return;
            try {
              const quick = getQuickMtimeSummary(key);
              if (!quick.exists) return;
              if (this.computeFingerprint) {
                const next = this.computeFingerprint(key);
                if (next.fingerprint !== state.fingerprint) {
                  state.fingerprint = next.fingerprint;
                  state.lastQuickMtime = quick.maxMtimeMs;
                  this.onChange({
                    projectPath: key,
                    fingerprint: next.fingerprint,
                    updatedAt: next.updatedAt,
                    fileCount: next.fileCount,
                  });
                }
              } else if (quick.maxMtimeMs !== state.lastQuickMtime) {
                state.lastQuickMtime = quick.maxMtimeMs;
                this.onChange({
                  projectPath: key,
                  fingerprint: null,
                  updatedAt: new Date(quick.maxMtimeMs).toISOString(),
                  fileCount: quick.seen,
                });
              }
            } catch {
              // Ignore transient IO errors while editor writes atomically
            }
          }, debounceMs);
          if (typeof state.debounceTimer.unref === "function") {
            state.debounceTimer.unref();
          }
        };

        const supportsRecursive = process.platform === "win32" || process.platform === "darwin";
        const attach = (dirToWatch, recursive) => {
          try {
            const w = fs.watch(dirToWatch, { persistent: false, recursive }, triggerCheck);
            w.on("error", () => {
              this.unwatch(key);
            });
            state.fsWatchers.push(w);
          } catch {
            // Skip unwatcheable dir cleanly
          }
        };

        attach(key, supportsRecursive);
        if (!supportsRecursive) {
          for (const sub of collectWatchSubdirs(key)) {
            attach(sub, false);
          }
        }
      } catch {
        state.fsWatchers = [];
      }
    }

    this._watchers.set(key, state);
    return true;
  }

  unwatch(projectPath) {
    const key = path.resolve(projectPath);
    const state = this._watchers.get(key);
    if (!state) return;
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
    }
    for (const w of state.fsWatchers) {
      try {
        w.close();
      } catch {
        // Ignore close errors
      }
    }
    state.fsWatchers = [];
    this._watchers.delete(key);
  }

  close() {
    this._closed = true;
    for (const key of Array.from(this._watchers.keys())) {
      this.unwatch(key);
    }
  }
}
