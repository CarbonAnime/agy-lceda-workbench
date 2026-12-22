#!/usr/bin/env node
/**
 * Zero-dependency installer for the LCEDA Pro Workbench Antigravity plugin.
 *
 * Usage:
 *   node scripts/install.mjs [--target=<dir>] [--build] [--link-deps] [--skip-npm] [--help]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR_NAME = "lceda-workbench";
const RUNTIME_FILES = [
  "plugin.json",
  "mcp_config.json",
  "package.json",
  "package-lock.json",
  "LICENSE",
  "NOTICE",
  "README.md",
  "README.zh-CN.md",
];
const RUNTIME_DIRS = ["assets", "skills", "rules", "server"];
const IGNORED_BASENAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
const IGNORED_SUFFIXES = [".bak", ".log", ".tmp"];

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const DEFAULT_TARGET = path.join(
  os.homedir(),
  ".gemini",
  "config",
  "plugins",
  PLUGIN_DIR_NAME
);

function printHelp() {
  console.log(`Install LCEDA Pro Workbench into Antigravity.

Usage:
  node scripts/install.mjs [options]

Options:
  --target=<dir>   Install directory (default: ~/.gemini/config/plugins/${PLUGIN_DIR_NAME})
  --build          Install repo deps if missing and run "npm run build:ui" before installing
  --link-deps      Symlink/junction repository node_modules instead of running npm ci
  --skip-npm       Skip installing production dependencies in the target directory
  --help, -h       Show this help message
`);
}

function parseArgs(argv) {
  const opts = {
    target: DEFAULT_TARGET,
    build: false,
    linkDeps: false,
    skipNpm: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--build") {
      opts.build = true;
    } else if (arg === "--link-deps") {
      opts.linkDeps = true;
    } else if (arg === "--skip-npm") {
      opts.skipNpm = true;
    } else if (arg.startsWith("--target=")) {
      const value = arg.slice("--target=".length).trim();
      if (!value) throw new Error("--target requires a non-empty directory path.");
      opts.target = value;
    } else if (arg === "--target") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("--target requires a directory path.");
      }
      opts.target = value;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (opts.linkDeps && opts.skipNpm) {
    throw new Error("Options --link-deps and --skip-npm cannot be used together.");
  }

  return opts;
}

function assertNodeVersion() {
  const major = Number.parseInt(process.versions.node.split(".")[0], 10);
  if (!Number.isFinite(major) || major < 20) {
    throw new Error(
      `Node.js 20+ is required (detected ${process.versions.node}).`
    );
  }
}

function normalizeForCompare(p) {
  const normalized = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  if (process.platform === "win32" || process.platform === "darwin") {
    return normalized.toLowerCase();
  }
  return normalized;
}

function isSameOrInside(candidate, base) {
  const c = normalizeForCompare(candidate);
  const b = normalizeForCompare(base);
  if (c === b) return true;
  const prefix = b.endsWith("/") ? b : `${b}/`;
  return c.startsWith(prefix);
}

function canonicalizePath(targetPath) {
  const resolved = path.resolve(targetPath);
  const tailSegments = [];
  let cursor = resolved;

  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return tailSegments.length > 0
        ? path.join(real, ...tailSegments.reverse())
        : real;
    } catch (err) {
      if (!err || (err.code !== "ENOENT" && err.code !== "ENOTDIR")) {
        throw err;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      tailSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isOsSystemDirectory(canonicalTarget) {
  const norm = canonicalTarget.replace(/\\/g, "/").replace(/\/+$/, "") || "/";

  if (process.platform === "win32") {
    const lower = norm.toLowerCase();
    if (/^[a-z]:\/(windows|program files|program files \(x86\)|programdata|system volume information|recovery|\$recycle\.bin)(\/|$)/.test(lower)) {
      return true;
    }
    const envRoots = [
      process.env.SystemRoot,
      process.env.WINDIR,
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.ProgramData,
    ].filter(Boolean);
    for (const sysRoot of envRoots) {
      let realSysRoot = sysRoot;
      try {
        realSysRoot = fs.realpathSync(sysRoot);
      } catch {
        // Ignore missing optional env root
      }
      if (isSameOrInside(canonicalTarget, realSysRoot)) {
        return true;
      }
    }
    return false;
  }

  const check = process.platform === "darwin" ? norm.toLowerCase() : norm;
  const blockedPrefixes = [
    "/system",
    "/library",
    "/etc",
    "/private/etc",
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/boot",
    "/dev",
    "/proc",
    "/sys",
    "/root",
  ];
  for (const prefix of blockedPrefixes) {
    if (check === prefix || check.startsWith(`${prefix}/`)) {
      return true;
    }
  }

  // Block /var and /private/var while permitting OS temp dirs (/var/tmp, /var/folders, /private/var/...).
  const allowedVarPrefixes = [
    "/var/tmp",
    "/private/var/tmp",
    "/var/folders",
    "/private/var/folders",
  ];
  if (
    check === "/var" ||
    check.startsWith("/var/") ||
    check === "/private/var" ||
    check.startsWith("/private/var/")
  ) {
    const isAllowedVarTemp = allowedVarPrefixes.some(
      (allowed) => check === allowed || check.startsWith(`${allowed}/`)
    );
    if (!isAllowedVarTemp) {
      return true;
    }
  }

  return false;
}

function assertSafeTarget(rawTargetDir) {
  if (typeof rawTargetDir !== "string" || !rawTargetDir.trim() || rawTargetDir.includes("\0")) {
    throw new Error("Target path must be a valid non-empty path.");
  }
  if (process.platform === "win32" && /^(?:\\\\|\/\/)/.test(rawTargetDir.trim())) {
    throw new Error(`Refusing to install into UNC or device path: ${rawTargetDir}`);
  }

  const resolved = path.resolve(rawTargetDir);

  // Refuse direct symlink/junction target paths (including dangling symlinks).
  try {
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Refusing to install into symbolic link target: ${resolved}`);
    }
    if (!lstat.isDirectory()) {
      throw new Error(`Target path exists and is not a directory: ${resolved}`);
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw err;
    }
  }

  const canonicalTarget = canonicalizePath(resolved);
  const parsed = path.parse(canonicalTarget);
  const realHome = canonicalizePath(os.homedir());
  const realRepoRoot = canonicalizePath(REPO_ROOT);

  if (canonicalTarget === parsed.root) {
    throw new Error(`Refusing to install into filesystem root: ${canonicalTarget}`);
  }
  if (normalizeForCompare(canonicalTarget) === normalizeForCompare(realHome)) {
    throw new Error(`Refusing to install directly into home directory: ${canonicalTarget}`);
  }
  if (normalizeForCompare(canonicalTarget) === normalizeForCompare(realRepoRoot)) {
    throw new Error(`Refusing to install over the source repository: ${canonicalTarget}`);
  }
  if (isSameOrInside(canonicalTarget, realRepoRoot)) {
    throw new Error(`Refusing to install inside the source repository: ${canonicalTarget}`);
  }
  if (isOsSystemDirectory(canonicalTarget)) {
    throw new Error(`Refusing to install into OS system directory: ${canonicalTarget}`);
  }

  return canonicalTarget;
}

function shouldSkipEntry(entryName) {
  if (IGNORED_BASENAMES.has(entryName)) return true;
  return IGNORED_SUFFIXES.some((suffix) => entryName.endsWith(suffix));
}

function copyDirClean(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (shouldSkipEntry(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirClean(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function removeEntrySafe(targetPath) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }

  if (stat.isSymbolicLink()) {
    fs.unlinkSync(targetPath);
  } else if (stat.isDirectory()) {
    fs.rmSync(targetPath, { recursive: true, force: true });
  } else {
    fs.unlinkSync(targetPath);
  }
}

function probeNpmCliFromBaseDir(baseDir) {
  if (!baseDir) return null;
  const candidates = [
    path.join(baseDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(baseDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(baseDir, "..", "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(baseDir, "..", "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try {
        return fs.realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
  }
  return null;
}

function findNpmCliJs() {
  const npmExecPath = process.env.npm_execpath;
  if (
    npmExecPath &&
    /\.(?:m|c)?js$/i.test(npmExecPath) &&
    fs.existsSync(npmExecPath)
  ) {
    return npmExecPath;
  }

  const nodeDirs = [path.dirname(process.execPath)];
  try {
    const realNodeDir = path.dirname(fs.realpathSync(process.execPath));
    if (!nodeDirs.includes(realNodeDir)) nodeDirs.push(realNodeDir);
  } catch {
    // Ignore realpath failure on execPath
  }

  for (const dir of nodeDirs) {
    const found = probeNpmCliFromBaseDir(dir);
    if (found) return found;
  }

  // Walk PATH entries for npm / npm.cmd and locate sibling npm-cli.js without invoking a shell.
  const pathEnv = process.env.PATH || process.env.Path || "";
  const seenDirs = new Set();
  for (const rawEntry of pathEnv.split(path.delimiter)) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!entry || seenDirs.has(entry)) continue;
    seenDirs.add(entry);

    const npmBins =
      process.platform === "win32"
        ? [path.join(entry, "npm.cmd"), path.join(entry, "npm")]
        : [path.join(entry, "npm")];

    for (const binPath of npmBins) {
      if (!fs.existsSync(binPath)) continue;
      try {
        const realBin = fs.realpathSync(binPath);
        if (path.basename(realBin) === "npm-cli.js") {
          return realBin;
        }
        const fromReal = probeNpmCliFromBaseDir(path.dirname(realBin));
        if (fromReal) return fromReal;
      } catch {
        // Ignore broken symlink
      }
      const fromEntry = probeNpmCliFromBaseDir(entry);
      if (fromEntry) return fromEntry;
    }
  }

  // Check Volta tool image layout if VOLTA_HOME is present.
  const voltaHome =
    process.env.VOLTA_HOME ||
    (process.platform === "win32" && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Volta")
      : path.join(os.homedir(), ".volta"));
  const voltaNpmRoot = path.join(voltaHome, "tools", "image", "npm");
  if (fs.existsSync(voltaNpmRoot)) {
    try {
      const versions = fs
        .readdirSync(voltaNpmRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
      for (const ver of versions) {
        const candidate = path.join(voltaNpmRoot, ver, "bin", "npm-cli.js");
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {
      // Ignore unreadable Volta directory
    }
  }

  if (process.platform !== "win32") {
    const posixFallbacks = [
      "/usr/share/npm/bin/npm-cli.js",
      "/usr/lib/node_modules/npm/bin/npm-cli.js",
      "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
      "/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js",
    ];
    for (const candidate of posixFallbacks) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  return null;
}

function runNpm(args, cwd) {
  const npmCliJs = findNpmCliJs();
  let result;

  if (npmCliJs) {
    result = spawnSync(process.execPath, [npmCliJs, ...args], {
      cwd,
      stdio: "inherit",
      shell: false,
    });
  } else if (process.platform !== "win32") {
    result = spawnSync("npm", args, {
      cwd,
      stdio: "inherit",
      shell: false,
    });
  } else {
    throw new Error(
      "Unable to locate npm-cli.js beside Node.js or on PATH; refusing to spawn cmd.exe."
    );
  }

  if (result.error) {
    throw new Error(`Failed to run npm ${args.join(" ")}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`npm ${args.join(" ")} exited with code ${result.status}`);
  }
}

function linkNodeModules(targetDir) {
  const repoNodeModules = path.join(REPO_ROOT, "node_modules");
  if (!fs.existsSync(repoNodeModules)) {
    throw new Error(
      'Repository node_modules not found. Run "npm ci" first before using --link-deps.'
    );
  }
  const targetNodeModules = path.join(targetDir, "node_modules");
  removeEntrySafe(targetNodeModules);
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(repoNodeModules, targetNodeModules, linkType);
  console.log("Linked node_modules from repository.");
}

async function verifyInstalledServerRuntime(targetDir) {
  const serverEntry = path.join(targetDir, "server", "index.mjs");
  const verifyTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lceda-wb-verify-"));

  try {
    await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          serverEntry,
          `--data-dir=${verifyTmpDir}`,
          `--project-roots=${verifyTmpDir}`,
        ],
        {
          cwd: targetDir,
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
        }
      );

      let stdoutBuf = "";
      let stderrBuf = "";
      let initOk = false;
      let resourceOk = false;
      let settled = false;

      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          try {
            child.kill();
          } catch {
            // Ignore kill error
          }
          reject(err);
        } else {
          resolve();
        }
      };

      const timer = setTimeout(() => {
        finish(
          new Error(
            `Runtime verification timed out after 10s (initOk=${initOk}, resourceOk=${resourceOk}, stderr=${stderrBuf.trim()})`
          )
        );
      }, 10000);

      child.on("error", (err) => {
        finish(new Error(`Failed to spawn installed server: ${err.message}`));
      });

      child.stderr.on("data", (chunk) => {
        stderrBuf += chunk.toString("utf8");
      });

      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        let nlIdx = stdoutBuf.indexOf("\n");
        while (nlIdx !== -1) {
          const line = stdoutBuf.slice(0, nlIdx).trim();
          stdoutBuf = stdoutBuf.slice(nlIdx + 1);
          nlIdx = stdoutBuf.indexOf("\n");
          if (!line) continue;

          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }

          if (msg.id === 1) {
            if (msg.error || !msg.result?.serverInfo?.name) {
              finish(
                new Error(
                  `Installed server MCP initialize failed: ${JSON.stringify(msg)}`
                )
              );
              return;
            }
            initOk = true;
            child.stdin.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/initialized",
              })}\n`
            );
            child.stdin.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "resources/read",
                params: { uri: "ui://lceda-workbench/app.html" },
              })}\n`
            );
          } else if (msg.id === 2) {
            const first = msg.result?.contents?.[0];
            if (
              msg.error ||
              !first ||
              first.mimeType !== "text/html;profile=mcp-app" ||
              typeof first.text !== "string" ||
              first.text.length < 100
            ) {
              finish(
                new Error(
                  `Installed server failed ui://lceda-workbench/app.html read: ${JSON.stringify(msg)}`
                )
              );
              return;
            }
            resourceOk = true;
            child.stdin.end();
          }
        }
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        if (initOk && resourceOk && code === 0) {
          finish(null);
        } else {
          finish(
            new Error(
              `Installed server exited unexpectedly (code=${code}, signal=${signal}, initOk=${initOk}, resourceOk=${resourceOk}, stderr=${stderrBuf.trim()})`
            )
          );
        }
      });

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "lceda-workbench-installer", version: "1.0.0" },
          },
        })}\n`
      );
    });
  } finally {
    fs.rmSync(verifyTmpDir, { recursive: true, force: true });
  }
}

async function verifyInstall(targetDir, opts) {
  const required = [
    "plugin.json",
    "mcp_config.json",
    path.join("server", "index.mjs"),
    path.join("ui", "dist", "index.html"),
  ];
  for (const rel of required) {
    const abs = path.join(targetDir, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Verification failed: missing ${rel} in ${targetDir}`);
    }
  }
  JSON.parse(fs.readFileSync(path.join(targetDir, "plugin.json"), "utf8"));
  JSON.parse(fs.readFileSync(path.join(targetDir, "mcp_config.json"), "utf8"));

  if (!opts.skipNpm) {
    console.log("Verifying installed MCP server startup & UI resource...");
    await verifyInstalledServerRuntime(targetDir);
    console.log("Runtime verification passed (MCP initialize + UI resource + clean exit).");
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  assertNodeVersion();
  const targetDir = assertSafeTarget(opts.target);

  if (opts.build) {
    const repoNodeModules = path.join(REPO_ROOT, "node_modules");
    if (!fs.existsSync(repoNodeModules)) {
      console.log("Repository node_modules missing; installing dependencies (npm ci)...");
      runNpm(["ci"], REPO_ROOT);
    }
    console.log("Building single-file UI bundle (npm run build:ui)...");
    runNpm(["run", "build:ui"], REPO_ROOT);
  }

  const uiBundleSrc = path.join(REPO_ROOT, "ui", "dist", "index.html");
  if (!fs.existsSync(uiBundleSrc)) {
    throw new Error(
      'Missing ui/dist/index.html. Run "npm run build:ui" first or pass --build.'
    );
  }

  for (const file of RUNTIME_FILES) {
    const src = path.join(REPO_ROOT, file);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required runtime file: ${file}`);
    }
  }
  for (const dir of RUNTIME_DIRS) {
    const src = path.join(REPO_ROOT, dir);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required runtime directory: ${dir}`);
    }
  }

  console.log(`Installing ${PLUGIN_DIR_NAME} to ${targetDir}`);
  fs.mkdirSync(targetDir, { recursive: true });

  // Refresh managed runtime files and directories without touching node_modules unless requested.
  for (const file of RUNTIME_FILES) {
    const src = path.join(REPO_ROOT, file);
    const dst = path.join(targetDir, file);
    removeEntrySafe(dst);
    fs.copyFileSync(src, dst);
  }

  for (const dir of RUNTIME_DIRS) {
    const src = path.join(REPO_ROOT, dir);
    const dst = path.join(targetDir, dir);
    removeEntrySafe(dst);
    copyDirClean(src, dst);
  }

  const targetUiDir = path.join(targetDir, "ui");
  removeEntrySafe(targetUiDir);
  fs.mkdirSync(path.join(targetUiDir, "dist"), { recursive: true });
  fs.copyFileSync(uiBundleSrc, path.join(targetUiDir, "dist", "index.html"));

  if (opts.linkDeps) {
    linkNodeModules(targetDir);
  } else if (opts.skipNpm) {
    console.log("Skipped npm dependency installation (--skip-npm).");
  } else {
    // Ensure a previous --link-deps symlink/junction is removed before npm ci.
    const targetNodeModules = path.join(targetDir, "node_modules");
    try {
      if (fs.lstatSync(targetNodeModules).isSymbolicLink()) {
        fs.unlinkSync(targetNodeModules);
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    console.log("Installing production runtime dependencies (npm ci --omit=dev --ignore-scripts)...");
    runNpm(["ci", "--omit=dev", "--ignore-scripts"], targetDir);
  }

  await verifyInstall(targetDir, opts);

  const installDirName = path.basename(targetDir);
  console.log("");
  console.log("Installation complete.");
  console.log(`  Plugin directory : ${targetDir}`);
  console.log(`  Manage page      : [${PLUGIN_DIR_NAME}](customization://${installDirName})`);
  console.log("");
  console.log("Next steps:");
  console.log(`  1. Open [${PLUGIN_DIR_NAME}](customization://${installDirName}) in Antigravity to verify it is enabled.`);
  console.log("     If it does not appear yet in the UI cache, refresh or restart the Antigravity desktop app.");
  console.log('  2. Try a starter prompt, e.g. "打开 LCEDA 工作台并列出我最近的 PCB / 原理图工程".');
}

main().catch((err) => {
  console.error(`Install failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
