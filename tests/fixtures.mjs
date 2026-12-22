import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..');
export const SERVER_ENTRY = path.join(REPO_ROOT, 'server', 'index.mjs');
export const INSTALL_SCRIPT = path.join(REPO_ROOT, 'scripts', 'install.mjs');
export const MAX_CHUNK_BYTES = 384 * 1024;
export const MAX_CHUNK_BASE64_BYTES = 512 * 1024;
export const MAX_OPEN_RESPONSE_BYTES = 128 * 1024;
export const MAX_ANNOTATIONS_RESPONSE_BYTES = 512 * 1024;
export const MAX_UI_HTML_BYTES = 5 * 1024 * 1024;
export const MAX_RAW_PROJECT_BYTES = 64 * 1024 * 1024;
export const MAX_ANNOTATION_BYTES = 768 * 1024;
export const MAX_EXPORT_IMAGE_BYTES = 15 * 1024 * 1024;

export const UI_RESOURCE_URI = 'ui://lceda-workbench/app.html';
export const UI_RESOURCE_MIME = 'text/html;profile=mcp-app';

export const MODEL_VISIBLE_TOOLS = [
  'open_workbench',
  'workbench_list_projects',
  'workbench_get_annotations',
  'workbench_focus_components',
];

export const APP_ONLY_TOOLS = [
  'app_list_projects',
  'app_load_project_meta',
  'app_load_project_chunk',
  'app_check_project_changed',
  'app_save_annotations',
  'app_save_selection',
  'app_cli_status',
  'app_cli_action',
  'app_export_canvas_image',
];

export const RESERVED_STRUCTURAL_KEYS = [
  'Symbol',
  'SymbolName',
  'Device',
  'DeviceName',
  'Devices',
  'Footprint',
  'FootprintName',
  'Footprints',
  'Unique ID',
];

export const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

export const TINY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#0d8a6a"/></svg>';

export function toForwardSlashes(filePath) {
  return filePath.replace(/\\/g, '/');
}

export function normalizeIdPath(filePath) {
  const resolved = path.resolve(filePath);
  const canonical = path.extname(resolved).toLowerCase() === '.eprj3'
    ? path.dirname(resolved)
    : resolved;
  const normalized = toForwardSlashes(canonical).replace(/\/+$/, '') || '/';
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function expectedProjectId(filePath) {
  return crypto
    .createHash('sha256')
    .update(normalizeIdPath(filePath))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Generates deterministic pseudo-random incompressible bytes (SHA-256 counter mode)
 * encoded as base64 so gzip cannot shrink payload below chunk limits.
 */
export function makeIncompressibleBase64(targetRawBytes, seed = 'lceda-chunk-seed') {
  const buf = Buffer.allocUnsafe(targetRawBytes);
  let offset = 0;
  let counter = 0;
  while (offset < targetRawBytes) {
    const digest = crypto
      .createHash('sha256')
      .update(`${seed}:${counter++}`)
      .digest();
    const copyLen = Math.min(digest.length, targetRawBytes - offset);
    digest.copy(buf, offset, 0, copyLen);
    offset += copyLen;
  }
  return buf.toString('base64');
}

export function createTempWorkspace(prefix = 'lceda-wb-test-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, 'data');
  const projectsDir = path.join(root, 'projects');
  const htmlPath = path.join(root, 'app.html');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  createMinimalAppHtml(htmlPath);

  return {
    root,
    dataDir,
    projectsDir,
    htmlPath,
    cleanup() {
      fs.rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    },
  };
}

export function createMinimalAppHtml(filePath) {
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    '  <title>LCEDA Pro Workbench Test Fixture</title>',
    '</head>',
    '<body>',
    '  <div id="app" data-workbench="fixture"></div>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, html, 'utf8');
  return filePath;
}

export function createSyntheticEprj3(parentDir, name = 'demo-board', options = {}) {
  const projectDir = path.join(parentDir, name);
  const schDir = path.join(projectDir, 'sch');
  const pcbDir = path.join(projectDir, 'pcb');
  fs.mkdirSync(schDir, { recursive: true });
  fs.mkdirSync(pcbDir, { recursive: true });

  const manifestName = options.manifestName ?? 'project.eprj3';
  const projectJson = JSON.stringify(
    {
      format: 'eprj3',
      title: options.title ?? name,
      version: '1.0.0',
      editorVersion: '4.1.128',
      documents: [
        { id: 'sch-sheet1', type: 'SCH_PAGE', title: 'Sheet1', path: 'sch/sheet1.esch2' },
        { id: 'pcb-board1', type: 'PCB', title: 'Board1', path: 'pcb/board1.epcb2' },
      ],
    },
    null,
    2,
  );

  const schLines = [
    JSON.stringify({ type: 'DOCTYPE', value: 'SCH', version: '2.0' }),
    JSON.stringify({
      type: 'COMPONENT',
      id: 'comp-u1',
      designator: 'U1',
      name: 'RP2040',
      value: 'RP2040',
      footprint: 'QFN-56',
    }),
    JSON.stringify({
      type: 'COMPONENT',
      id: 'comp-r1',
      designator: 'R1',
      name: '10k',
      value: '10k',
      footprint: 'R0402',
    }),
  ];
  if (options.schExtraLine) {
    schLines.push(JSON.stringify(options.schExtraLine));
  }

  const pcbLines = [
    JSON.stringify({ type: 'DOCTYPE', value: 'PCB', version: '2.0' }),
    JSON.stringify({ type: 'BOARD_OUTLINE', widthMm: 50, heightMm: 30 }),
    JSON.stringify({ type: 'PAD', id: 'pad-1', net: 'GND', x: 10, y: 10 }),
  ];

  const files = {
    [manifestName]: Buffer.from(`${projectJson}\n`, 'utf8'),
    'sch/sheet1.esch2': Buffer.from(`${schLines.join('\n')}\n`, 'utf8'),
    'pcb/board1.epcb2': Buffer.from(`${pcbLines.join('\n')}\n`, 'utf8'),
  };

  if (options.extraBinaryBytes && options.extraBinaryBytes > 0) {
    files['pcb/blob.bin'] = Buffer.from(
      makeIncompressibleBase64(options.extraBinaryBytes, `${name}-blob`),
      'utf8',
    );
  }

  if (options.extraFiles && typeof options.extraFiles === 'object') {
    for (const [relPath, content] of Object.entries(options.extraFiles)) {
      files[relPath] = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    }
  }

  for (const [relPath, buf] of Object.entries(files)) {
    const absPath = path.join(projectDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, buf);
  }

  return {
    projectDir,
    projectPath: toForwardSlashes(projectDir),
    manifestPath: path.join(projectDir, manifestName),
    files,
    schPath: path.join(projectDir, 'sch', 'sheet1.esch2'),
    pcbPath: path.join(projectDir, 'pcb', 'board1.epcb2'),
  };
}

export function createSyntheticSingleFile(parentDir, name = 'single-sheet.esch2', content) {
  const filePath = path.join(parentDir, name);
  const body =
    content ??
    [
      JSON.stringify({ type: 'DOCTYPE', value: 'SCH', version: '2.0' }),
      JSON.stringify({
        type: 'COMPONENT',
        id: 'comp-c1',
        designator: 'C1',
        name: '100nF',
        value: '100nF',
        footprint: 'C0402',
      }),
    ].join('\n') + '\n';
  fs.mkdirSync(parentDir, { recursive: true });
  fs.writeFileSync(filePath, body, 'utf8');
  return {
    filePath,
    projectPath: toForwardSlashes(filePath),
    content: Buffer.from(body, 'utf8'),
  };
}

export function createSyntheticEpro2(parentDir, name = 'sample.epro2', content) {
  const filePath = path.join(parentDir, name);
  const body = content ?? Buffer.from('PK\x03\x04SYNTHETIC_EPRO2_PAYLOAD', 'latin1');
  fs.mkdirSync(parentDir, { recursive: true });
  fs.writeFileSync(filePath, body);
  return {
    filePath,
    projectPath: toForwardSlashes(filePath),
    content: Buffer.isBuffer(body) ? body : Buffer.from(body),
  };
}

export function createOversizedFile(
  parentDir,
  name = 'oversized.esch2',
  sizeBytes = MAX_RAW_PROJECT_BYTES + 1024,
) {
  const filePath = path.join(parentDir, name);
  fs.mkdirSync(parentDir, { recursive: true });
  const fd = fs.openSync(filePath, 'w');
  try {
    fs.ftruncateSync(fd, sizeBytes);
  } finally {
    fs.closeSync(fd);
  }
  return filePath;
}

export function createManyFilesEprj3(parentDir, name = 'many-files-board', totalFiles = 505) {
  const extraFiles = {};
  for (let i = 0; i < totalFiles - 3; i++) {
    extraFiles[`sch/extra_${String(i).padStart(4, '0')}.esch2`] = '{"type":"NOP"}\n';
  }
  return createSyntheticEprj3(parentDir, name, { extraFiles });
}

export function createSensitiveFixtures(baseDir) {
  const sshDir = path.join(baseDir, '.ssh');
  const geminiConfigDir = path.join(baseDir, '.gemini', 'config');
  fs.mkdirSync(sshDir, { recursive: true });
  fs.mkdirSync(geminiConfigDir, { recursive: true });
  const sshFile = path.join(sshDir, 'fake-board.esch2');
  const geminiFile = path.join(geminiConfigDir, 'fake-board.esch2');
  fs.writeFileSync(sshFile, '{"type":"DOCTYPE","value":"SCH"}\n', 'utf8');
  fs.writeFileSync(geminiFile, '{"type":"DOCTYPE","value":"SCH"}\n', 'utf8');
  return { sshDir, sshFile, geminiConfigDir, geminiFile };
}

export function createSampleAnnotationSnapshot(projectId = 'proj-demo', overrides = {}) {
  const now = '2026-12-22T18:00:00.000Z';
  return {
    schemaVersion: 1,
    projectId,
    revision: 'rev-1',
    documents: [
      { id: 'doc-sch-1', nodeId: 'node-1', group: 'schematic', title: 'Sheet1' },
      { id: 'doc-pcb-1', nodeId: 'node-2', group: 'pcb', title: 'Board1' },
    ],
    annotations: [
      {
        id: 'ann-1',
        documentId: 'doc-sch-1',
        group: 'schematic',
        type: 'text',
        geometry: { x: 100, y: 200 },
        text: 'Change R1 from 10k to 4.7k',
        creator: { id: 'u1', name: 'Engineer' },
        createdAt: now,
        updatedAt: now,
        status: 'pending',
        replies: [
          {
            id: 'rep-1',
            text: 'Check pull-up current margin',
            creator: { id: 'u2', name: 'Reviewer' },
            createdAt: now,
          },
        ],
      },
      {
        id: 'ann-2',
        documentId: 'doc-pcb-1',
        group: 'pcb',
        type: 'rectangle',
        geometry: { x: 10, y: 20, width: 30, height: 15 },
        text: 'Widen power trace here',
        creator: { id: 'u1', name: 'Engineer' },
        createdAt: now,
        updatedAt: now,
        status: 'pending',
        replies: [],
      },
      {
        id: 'ann-3',
        documentId: 'doc-pcb-1',
        group: 'pcb',
        type: 'circle',
        geometry: { x: 50, y: 60, width: 16, height: 16 },
        text: 'Verified clearance around mounting hole',
        creator: { id: 'u1', name: 'Engineer' },
        createdAt: now,
        updatedAt: now,
        status: 'resolved',
        replies: [],
      },
    ],
    ...overrides,
  };
}

export function createSampleSelection(overrides = {}) {
  return {
    documentId: 'doc-sch-1',
    documentTitle: 'Sheet1',
    docType: 'SCH_PAGE',
    kind: 'component',
    designator: 'R1',
    name: '10k',
    net: 'I2C_SDA',
    layer: 'TopLayer',
    footprint: 'R0402',
    value: '10k',
    id: 'comp-r1',
    bbox: { x: 10, y: 20, width: 30, height: 12 },
    attrs: { Designator: 'R1', Value: '10k', Comment: 'Pull-up' },
    updatedAt: '2026-12-22T18:05:00.000Z',
    ...overrides,
  };
}

/**
 * Creates a deterministic fake lceda-pro CLI stub that logs raw argv arrays and
 * executes passed `invoke --code` JS snippets against a faithful mock JLCEDA Pro 4.1.128
 * `eda` runtime (enforcing structural-key PARAM_INVALID, IPCB_DrcResult shape, non-ASCII
 * export filenames, base64 fallback, missing-file failures, and invoke errors).
 */
export function createMockCli(dir, options = {}) {
  const logFile = path.join(dir, 'mock-cli-calls.jsonl');
  const configFile = path.join(dir, 'mock-cli-config.json');
  const scriptPath = path.join(dir, 'lceda-pro-mock.mjs');

  const defaultConfig = {
    version: options.version ?? '4.1.128',
    mode: options.mode ?? 'HALF_OFFLINE',
    connected: options.connected ?? true,
    endpoint: options.endpoint ?? 'ws://127.0.0.1:18888',
    schDrcResult: true,
    pcbDrcResult: {
      state: 'passed',
      totalCount: 0,
      failedItems: 0,
      violations: [],
    },
    exportMode: 'saved', // 'saved' | 'fallback_base64' | 'missing_file'
    exportFileNames: {
      bom: 'BOM_电源板 (v2).csv',
      gerber: 'Gerber_主板 (Rev1).zip',
      netlist: '网表_电源板.net',
      png: '原理图_多页.zip',
    },
    componentProps: {
      Value: '10k',
      'Manufacturer Part': 'RC0402FR-0710KL',
      'Supplier Part': 'C25744',
      'Add into BOM': 'Yes',
      Comment: 'Pull-up',
      Symbol: 'SYS_SYM_001',
      SymbolName: 'R_0402',
      Device: 'DEV_001',
      DeviceName: 'R0402_10K',
      Devices: 'DEV_LIST',
      Footprint: 'FP_001',
      FootprintName: 'R0402',
      Footprints: 'FP_LIST',
      'Unique ID': 'gge123456',
    },
    multiPartComponent: false,
    invokeFail: null,
  };

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(defaultConfig, null, 2), 'utf8');

  const source = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const logPath = ${JSON.stringify(logFile)};
const configPath = ${JSON.stringify(configFile)};
const RESERVED_KEYS = new Set(${JSON.stringify(RESERVED_STRUCTURAL_KEYS)});

function appendLog(record) {
  fs.appendFileSync(logPath, JSON.stringify({ ...record, ts: Date.now() }) + '\\n', 'utf8');
}

appendLog({ event: 'argv', argv });

const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));

function getFlag(name) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith(name + '=')) return argv[i].slice(name.length + 1);
  }
  return null;
}

if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write('JLCEDA Pro ' + cfg.version + '\\nUsage: lceda-pro <command> [options]\\n');
  process.exit(0);
}

if (argv[0] === '--version' || argv[0] === '-v') {
  process.stdout.write(cfg.version + '\\n');
  process.exit(0);
}

if (argv[0] === 'doctor') {
  process.stdout.write(JSON.stringify({
    ok: true,
    value: {
      connected: cfg.connected,
      endpoint: cfg.endpoint,
      bridgeVersion: cfg.version,
      versionMatch: true,
    },
  }) + '\\n');
  process.exit(0);
}

if (argv[0] === 'mode' && argv[1] === 'query') {
  process.stdout.write(JSON.stringify({
    ok: true,
    value: { mode: cfg.mode },
  }) + '\\n');
  process.exit(0);
}

if (argv[0] === 'mode' && argv[1] === 'switch') {
  const target = getFlag('--target') || argv[2] || '';
  if (!['offline', 'half_offline'].includes(target)) {
    process.stderr.write('Invalid mode target: ' + target + '\\n');
    process.exit(2);
  }
  cfg.mode = target.toUpperCase();
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
  process.stdout.write(JSON.stringify({
    ok: true,
    value: { mode: target.toUpperCase(), target },
  }) + '\\n');
  process.exit(0);
}

if (argv[0] === 'format' && argv[1] === 'validate') {
  const file = getFlag('--file') || '';
  const ext = path.extname(file).toLowerCase();
  if (['.epro2', '.zip', '.eprj3'].includes(ext)) {
    process.stdout.write(JSON.stringify({
      ok: false,
      error: { code: 'UNSUPPORTED_FORMAT', message: 'format validate requires DOCHEAD stream, got ' + ext },
    }) + '\\n');
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({
    ok: true,
    value: { ok: true, valid: true, file, problems: [], errors: [] },
  }) + '\\n');
  process.exit(0);
}

if (argv[0] === 'open') {
  const projectPath = getFlag('--path') || '';
  const headless = getFlag('--headless') !== 'false';
  process.stdout.write(JSON.stringify({
    ok: true,
    value: {
      sessionId: 'mock-cli-session-1',
      origin: 'cli',
      path: projectPath,
      headless,
    },
  }) + '\\n');
  process.exit(0);
}

if (argv[0] === 'session' && argv[1] === 'close') {
  process.stdout.write(JSON.stringify({
    ok: true,
    value: {
      closed: getFlag('--session'),
      destroy: getFlag('--destroy') === 'true' || argv.includes('--destroy'),
    },
  }) + '\\n');
  process.exit(0);
}

if (argv[0] === 'invoke') {
  if (cfg.invokeFail) {
    process.stdout.write(JSON.stringify({
      ok: false,
      error: {
        code: 'MOCK_INVOKE_ERROR',
        message: typeof cfg.invokeFail === 'string' ? cfg.invokeFail : 'Simulated invoke failure',
      },
    }) + '\\n');
    process.exit(1);
  }

  const argsJson = getFlag('--args');
  const code = getFlag('--code') || '';
  const parsedArgs = argsJson ? JSON.parse(argsJson) : {};

  function makeFakeFile(name, content) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    return {
      name,
      size: buf.length,
      type: 'application/octet-stream',
      _buffer: buf,
      async arrayBuffer() {
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      },
      async text() {
        return buf.toString('utf8');
      },
    };
  }

  class MockFileReader {
    readAsDataURL(file) {
      const buf = file._buffer || Buffer.alloc(0);
      this.result = 'data:application/octet-stream;base64,' + buf.toString('base64');
      queueMicrotask(() => {
        if (typeof this.onload === 'function') this.onload();
      });
    }
  }

  const eda = {
    dmt_Project: {
      async getCurrentProjectInfo() {
        return { uuid: 'proj-uuid-1', name: 'DemoProject' };
      },
      async waitForReady() {
        return true;
      },
    },
    dmt_Schematic: {
      async getAllSchematicPagesInfo() {
        return [{ uuid: 'page-uuid-1', name: 'Sheet1' }];
      },
      async getAllSchematicsInfo() {
        return [{ name: 'Schematic1', page: [{ uuid: 'page-uuid-1', name: 'Sheet1' }] }];
      },
    },
    dmt_Pcb: {
      async getAllPcbsInfo() {
        return [{ uuid: 'pcb-uuid-1', name: 'Board1' }];
      },
    },
    dmt_EditorControl: {
      async openDocument(uuid) {
        return 'tab-' + uuid;
      },
      async waitForDocumentReady() {
        return true;
      },
    },
    sch_Document: {
      async waitForAllDocsConsistent() {
        return { ok: true };
      },
    },
    sch_Drc: {
      async check() {
        return cfg.schDrcResult;
      },
    },
    pcb_Drc: {
      async checkDetailed() {
        return cfg.pcbDrcResult;
      },
      async check() {
        return cfg.pcbDrcResult?.state === 'passed';
      },
    },
    sch_ManufactureData: {
      async getBomFile() {
        return makeFakeFile(cfg.exportFileNames.bom, 'Designator,Value\\nR1,10k\\n');
      },
      async getNetlistFile() {
        return makeFakeFile(cfg.exportFileNames.netlist, '(netlist (net GND R1.2))\\n');
      },
      async getPngFile() {
        return makeFakeFile(cfg.exportFileNames.png, Buffer.from('PK\\x03\\x04MOCK_SCH_PNG_ZIP', 'latin1'));
      },
    },
    pcb_ManufactureData: {
      async getBomFile() {
        return makeFakeFile(cfg.exportFileNames.bom, 'Designator,Footprint\\nR1,R0402\\n');
      },
      async getGerberFile() {
        return makeFakeFile(cfg.exportFileNames.gerber, Buffer.from('PK\\x03\\x04MOCK_GERBER_ZIP', 'latin1'));
      },
      async getNetlistFile() {
        return makeFakeFile(cfg.exportFileNames.netlist, '(pcb-netlist (net GND R1.2))\\n');
      },
    },
    sys_FileSystem: {
      async saveFileToFileSystem(dirUri, file, targetName) {
        const writeName = targetName || file.name;
        appendLog({
          event: 'eda_save',
          dirUri,
          name: writeName,
          originalFileName: file.name,
          size: file.size,
          exportMode: cfg.exportMode,
        });
        if (cfg.exportMode === 'fallback_base64') {
          return false;
        }
        if (cfg.exportMode === 'missing_file') {
          return true;
        }
        const outDir = String(dirUri || '').replace(/\\/+$/, '');
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, writeName), file._buffer);
        return true;
      },
    },
    sch_SourcePrimitiveComponent: {
      async get(query) {
        if (cfg.multiPartComponent) {
          return {
            ok: true,
            value: [
              { primitiveId: 'prim-u1a', designator: query.designator, properties: { ...cfg.componentProps } },
              { primitiveId: 'prim-u1b', designator: query.designator, properties: { ...cfg.componentProps } },
            ],
          };
        }
        return {
          ok: true,
          value: {
            primitiveId: 'prim-r1',
            designator: query.designator,
            properties: { ...cfg.componentProps },
          },
        };
      },
      async update(updateOpts) {
        appendLog({ event: 'eda_update', updateOpts });
        if (updateOpts.properties && typeof updateOpts.properties === 'object') {
          for (const key of Object.keys(updateOpts.properties)) {
            if (RESERVED_KEYS.has(key)) {
              return {
                ok: false,
                error: {
                  code: 'PARAM_INVALID',
                  message: 'Reserved structural key forbidden in properties: ' + key,
                },
              };
            }
          }
        }
        return { ok: true, value: { primitiveId: updateOpts.primitiveId } };
      },
    },
    sch_SourceDocument: {
      async waitForPersistReady() {
        return { ok: true };
      },
    },
  };

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  try {
    const fn = new AsyncFunction('eda', '__CLI__', 'FileReader', code);
    const value = await fn(eda, { args: parsedArgs }, MockFileReader);
    process.stdout.write(JSON.stringify({ ok: true, value, logs: [] }) + '\\n');
    process.exit(0);
  } catch (err) {
    process.stdout.write(JSON.stringify({
      ok: false,
      error: { code: 'SCRIPT_ERROR', message: err instanceof Error ? err.message : String(err) },
    }) + '\\n');
    process.exit(1);
  }
}

process.stdout.write(JSON.stringify({ ok: true, value: { command: argv } }) + '\\n');
`;

  fs.writeFileSync(scriptPath, source, { encoding: 'utf8', mode: 0o755 });

  let launcherPath = scriptPath;
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, 'lceda-pro.cmd');
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    launcherPath = cmdPath;
  } else {
    const binPath = path.join(dir, 'lceda-pro');
    fs.writeFileSync(binPath, source, { encoding: 'utf8', mode: 0o755 });
    launcherPath = binPath;
  }

  return {
    scriptPath,
    launcherPath,
    logFile,
    configFile,
    setScenario(overrides = {}) {
      const current = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      const next = {
        ...current,
        ...overrides,
        exportFileNames: {
          ...current.exportFileNames,
          ...(overrides.exportFileNames || {}),
        },
        componentProps: overrides.componentProps
          ? { ...overrides.componentProps }
          : current.componentProps,
      };
      fs.writeFileSync(configFile, JSON.stringify(next, null, 2), 'utf8');
    },
    resetScenario() {
      fs.writeFileSync(configFile, JSON.stringify(defaultConfig, null, 2), 'utf8');
    },
    readCalls() {
      if (!fs.existsSync(logFile)) return [];
      return fs
        .readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    readArgvCalls() {
      return this.readCalls().filter((entry) => entry.event === 'argv');
    },
    clearCalls() {
      if (fs.existsSync(logFile)) fs.unlinkSync(logFile);
    },
  };
}

export function unpackChunkedPack(chunksBase64) {
  const buffers = chunksBase64.map((chunk) => Buffer.from(chunk, 'base64'));
  const compressed = Buffer.concat(buffers);
  const raw = zlib.gunzipSync(compressed);
  const parsed = JSON.parse(raw.toString('utf8'));
  assert.equal(parsed.format, 'lceda-pack-v1', 'pack format must be lceda-pack-v1');
  assert.ok(Array.isArray(parsed.entries), 'pack entries must be an array');

  const entriesMap = new Map();
  for (const entry of parsed.entries) {
    assert.equal(typeof entry.path, 'string');
    assert.equal(typeof entry.base64, 'string');
    entriesMap.set(entry.path, Buffer.from(entry.base64, 'base64'));
  }
  return {
    compressedBytes: compressed.length,
    parsed,
    entriesMap,
  };
}

export function createMcpClient({ serverPath = SERVER_ENTRY, args = [], env = {} }) {
  const proc = spawn(process.execPath, [serverPath, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });

  const rl = readline.createInterface({ input: proc.stdout });
  const pending = new Map();
  const stderrChunks = [];
  const notifications = [];
  let nextId = 1;
  let exited = false;

  const exitPromise = new Promise((resolve) => {
    proc.once('exit', (code, signal) => {
      exited = true;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(`Server exited early (code=${code}, signal=${signal}): ${stderrChunks.join('')}`),
        );
      }
      pending.clear();
      resolve({ code, signal });
    });
  });

  proc.stderr.on('data', (chunk) => {
    stderrChunks.push(chunk.toString('utf8'));
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`));
      } else {
        entry.resolve(msg.result);
      }
    } else if (msg.method) {
      notifications.push(msg);
    }
  });

  function send(method, params = {}, timeoutMs = 10000) {
    if (exited) {
      return Promise.reject(new Error('MCP server process already exited'));
    }
    const id = nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(`Timed out waiting for ${method} after ${timeoutMs}ms. stderr=${stderrChunks.join('')}`),
        );
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(`${payload}\n`);
    });
  }

  function notify(method, params = {}) {
    if (exited) return;
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async function close(timeoutMs = 5000) {
    rl.close();
    if (!proc.stdin.destroyed && !exited) {
      proc.stdin.end();
    }
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        proc.kill('SIGKILL');
        reject(new Error(`Server did not exit within ${timeoutMs}ms after stdin closed`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([exitPromise, timeoutPromise]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    proc,
    notifications,
    getStderr: () => stderrChunks.join(''),
    send,
    notify,
    close,
  };
}
