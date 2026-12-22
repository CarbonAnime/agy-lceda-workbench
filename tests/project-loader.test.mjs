import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as loaderMod from '../server/project-loader.mjs';
import { AnnotationStore } from '../server/annotation-store.mjs';
import {
  MAX_CHUNK_BASE64_BYTES,
  MAX_CHUNK_BYTES,
  MAX_EXPORT_IMAGE_BYTES,
  TINY_PNG_BASE64,
  TINY_SVG,
  createManyFilesEprj3,
  createOversizedFile,
  createSensitiveFixtures,
  createSyntheticEpro2,
  createSyntheticEprj3,
  createSyntheticSingleFile,
  createTempWorkspace,
  expectedProjectId,
  unpackChunkedPack,
} from './fixtures.mjs';

function makeLoader(ws, extra = {}) {
  if (typeof loaderMod.ProjectLoader === 'function') {
    return new loaderMod.ProjectLoader({
      dataDir: ws.dataDir,
      projectRoots: [ws.projectsDir],
      ...extra,
    });
  }
  return loaderMod;
}

describe('project-loader', () => {
  let ws;
  let demo;
  let single;
  let epro2;
  let sensitive;
  let loader;

  beforeEach(() => {
    ws = createTempWorkspace('lceda-loader-test-');
    demo = createSyntheticEprj3(ws.projectsDir, 'loader-demo');
    single = createSyntheticSingleFile(ws.projectsDir, 'standalone.esch2');
    epro2 = createSyntheticEpro2(ws.projectsDir, 'board.epro2');
    sensitive = createSensitiveFixtures(ws.root);
    loader = makeLoader(ws);
  });

  afterEach(() => {
    ws.cleanup();
  });

  it('scans synthetic project roots and returns valid ProjectEntry records', () => {
    const listFn = loader.listProjects ?? loader.scanProjects;
    assert.equal(typeof listFn, 'function', 'project-loader must export listProjects or scanProjects');

    const result = listFn.call(loader, { projectRoots: [ws.projectsDir] });
    const projects = Array.isArray(result) ? result : result.projects;
    assert.ok(Array.isArray(projects), 'scan must return ProjectEntry[]');

    const demoEntry = projects.find((p) => p.name === 'loader-demo');
    assert.ok(demoEntry, 'should discover .eprj3 folder project');
    assert.equal(demoEntry.id, expectedProjectId(demo.projectDir));
    assert.equal(demoEntry.kind, 'eprj3');
    assert.equal(demoEntry.fileCount, Object.keys(demo.files).length);
    assert.ok(demoEntry.totalBytes > 0);
    assert.ok(!demoEntry.path.includes('\\'), 'ProjectEntry.path must use forward slashes');
    assert.ok(!Number.isNaN(Date.parse(demoEntry.updatedAt)), 'updatedAt must be ISO timestamp');
    assert.equal(typeof demoEntry.rootLabel, 'string');

    const singleEntry = projects.find((p) => p.kind === 'esch2');
    assert.ok(singleEntry, 'should discover standalone .esch2 file');
    assert.equal(singleEntry.fileCount, 1);
    assert.equal(singleEntry.totalBytes, single.content.length);

    const epro2Entry = projects.find((p) => p.kind === 'epro2');
    assert.ok(epro2Entry, 'should discover .epro2 archive file');
    assert.equal(epro2Entry.fileCount, 1);
    assert.equal(epro2Entry.totalBytes, epro2.content.length);
  });

  it('round-trips createLoadSession + getLoadChunk through gunzip byte-for-byte', () => {
    const meta = loader.createLoadSession(demo.projectDir);
    assert.equal(meta.projectId, expectedProjectId(demo.projectDir));
    assert.equal(meta.kind, 'eprj3');
    assert.equal(meta.fileCount, Object.keys(demo.files).length);
    assert.match(meta.fingerprint, /^[0-9a-f]{64}$/);
    assert.ok(meta.totalChunks >= 1);

    const chunks = [];
    for (let i = 0; i < meta.totalChunks; i++) {
      const chunk = loader.getLoadChunk(meta.loadId, i);
      assert.equal(chunk.loadId, meta.loadId);
      assert.equal(chunk.chunkIndex, i);
      assert.equal(chunk.totalChunks, meta.totalChunks);
      const rawChunk = Buffer.from(chunk.dataBase64, 'base64');
      assert.ok(rawChunk.length <= MAX_CHUNK_BYTES);
      assert.ok(chunk.dataBase64.length <= MAX_CHUNK_BASE64_BYTES);
      chunks.push(chunk.dataBase64);
    }

    const { compressedBytes, entriesMap } = unpackChunkedPack(chunks);
    assert.equal(compressedBytes, meta.totalCompressedBytes);
    assert.equal(entriesMap.size, Object.keys(demo.files).length);
    for (const [relPath, expectedBuf] of Object.entries(demo.files)) {
      assert.ok(entriesMap.has(relPath), `missing packed entry: ${relPath}`);
      assert.deepEqual(entriesMap.get(relPath), expectedBuf);
    }

    // After final chunk is served, loadId is evicted from cache
    assert.throws(
      () => loader.getLoadChunk(meta.loadId, 0),
      (err) => err?.code === 'LOAD_EXPIRED',
    );
  });

  it('splits incompressible payloads cleanly into multiple <= 384 KiB chunks', () => {
    const large = createSyntheticEprj3(ws.projectsDir, 'multi-chunk-board', {
      extraBinaryBytes: 480 * 1024, // ~640 KiB base64 text, > 384 KiB even after gzip
    });

    const meta = loader.createLoadSession(large.projectDir);
    assert.ok(
      meta.totalChunks >= 2,
      `expected multi-chunk payload (>= 2 chunks), got ${meta.totalChunks} (${meta.totalCompressedBytes} compressed bytes)`,
    );

    const chunks = [];
    for (let i = 0; i < meta.totalChunks; i++) {
      const chunk = loader.getLoadChunk(meta.loadId, i);
      const rawLen = Buffer.from(chunk.dataBase64, 'base64').length;
      assert.ok(rawLen > 0 && rawLen <= MAX_CHUNK_BYTES, `chunk ${i} size ${rawLen} out of bounds`);
      assert.ok(chunk.dataBase64.length <= MAX_CHUNK_BASE64_BYTES);
      chunks.push(chunk.dataBase64);
    }

    const { entriesMap } = unpackChunkedPack(chunks);
    assert.deepEqual(entriesMap.get('pcb/blob.bin'), large.files['pcb/blob.bin']);

    assert.throws(
      () => loader.getLoadChunk('nonexistent-load-id', 0),
      (err) => err?.code === 'LOAD_EXPIRED' || err?.code === 'NOT_FOUND',
    );
  });

  it('detects unchanged vs modified projects via checkProjectChanged', () => {
    const meta = loader.createLoadSession(demo.projectDir);
    const same = loader.checkProjectChanged(demo.projectDir, meta.fingerprint);
    assert.equal(same.changed, false);
    assert.equal(same.fingerprint, meta.fingerprint);
    assert.equal(same.fileCount, Object.keys(demo.files).length);

    fs.appendFileSync(demo.schPath, '{"type":"NET","name":"VCC_3V3"}\n', 'utf8');

    const modified = loader.checkProjectChanged(demo.projectDir, meta.fingerprint);
    assert.equal(modified.changed, true);
    assert.notEqual(modified.fingerprint, meta.fingerprint);
    assert.match(modified.fingerprint, /^[0-9a-f]{64}$/);
  });

  it('rejects path traversal, sensitive dirs, missing paths, oversized files, and >500-file folders', () => {
    const traversalUnix = path.join(ws.projectsDir, '..', '..', 'etc', 'passwd');
    const traversalWin = '..\\..\\Windows\\System32\\drivers\\etc\\hosts';

    for (const badPath of [traversalUnix, traversalWin, sensitive.sshFile, sensitive.geminiFile]) {
      assert.throws(
        () => loader.createLoadSession(badPath),
        (err) => ['PATH_DENIED', 'INVALID_ARGS', 'NOT_FOUND'].includes(err?.code),
        `expected rejection for ${badPath}`,
      );
    }

    assert.throws(
      () => loader.createLoadSession(sensitive.sshFile),
      (err) => err?.code === 'PATH_DENIED',
    );
    assert.throws(
      () => loader.createLoadSession(sensitive.geminiFile),
      (err) => err?.code === 'PATH_DENIED',
    );

    const missing = path.join(ws.projectsDir, 'does-not-exist.esch2');
    assert.throws(
      () => loader.createLoadSession(missing),
      (err) => ['NOT_FOUND', 'PATH_DENIED'].includes(err?.code),
    );

    const huge = createOversizedFile(ws.projectsDir, 'too-big.esch2');
    assert.throws(
      () => loader.createLoadSession(huge),
      (err) => err?.code === 'FILE_TOO_LARGE',
    );

    const many = createManyFilesEprj3(ws.projectsDir, 'too-many-files', 505);
    assert.throws(
      () => loader.createLoadSession(many.projectDir),
      (err) => ['FILE_TOO_LARGE', 'INVALID_ARGS'].includes(err?.code),
    );
  });

  it('prevents recentPaths parent-directory sandbox bypass', () => {
    const outsideDir = path.join(ws.root, 'outside-secret');
    fs.mkdirSync(outsideDir, { recursive: true });
    const secretArchive = createSyntheticEpro2(outsideDir, 'private-archive.zip', Buffer.from('SECRET'));

    // Even if index.json recentPaths contains a broad parent dir (e.g. ws.root or outsideDir),
    // ProjectLoader MUST NOT treat it as a blanket allowed root!
    const store = new AnnotationStore(ws.dataDir);
    store.recordRecentPath(outsideDir);
    store.recordRecentPath(ws.root);

    const scopedLoader = makeLoader(ws, {
      getRecentPaths: () => store.getRecentPaths(),
    });

    assert.throws(
      () => scopedLoader.createLoadSession(secretArchive.filePath),
      (err) => err?.code === 'PATH_DENIED',
      'arbitrary parent directory in recentPaths must NOT allow loading sibling files',
    );
  });

  it('keeps listProjects({ extraDir }) ephemeral and rejects os.homedir() as a root', () => {
    const outsideDir = path.join(ws.root, 'ephemeral-extra');
    const outsideProj = createSyntheticEprj3(outsideDir, 'extra-board');

    const listed = loader.listProjects({ extraDir: outsideDir });
    assert.ok(
      listed.projects.some((p) => p.name === 'extra-board'),
      'ephemeral extraDir scan should list discovered valid projects',
    );

    // extraDir itself must NOT be permanently promoted into allowed roots
    const normalizedOutside = outsideDir.replace(/\\/g, '/').toLowerCase();
    assert.ok(
      !listed.projectRoots.some((r) => r.replace(/\\/g, '/').toLowerCase() === normalizedOutside),
      'extraDir must not be permanently added to projectRoots',
    );

    // Unrelated file dropped into extraDir afterward must NOT be readable
    const unlistedZip = createSyntheticEpro2(outsideDir, 'unrelated.zip', Buffer.from('UNLISTED'));
    assert.throws(
      () => loader.createLoadSession(unlistedZip.filePath),
      (err) => err?.code === 'PATH_DENIED',
      'unrelated files inside ephemeral extraDir must remain denied',
    );

    // Explicit homedir must be rejected as an extraDir root
    assert.throws(
      () => loader.listProjects({ extraDir: os.homedir() }),
      (err) => ['PATH_DENIED', 'INVALID_ARGS'].includes(err?.code),
      'os.homedir() must be rejected as a project root',
    );

    // Clean check: outsideProj itself is untouched and valid when opened explicitly
    assert.ok(fs.existsSync(outsideProj.manifestPath));
  });

  it('excludes sensitive secret files (.env*, *.pem, *.key, *.pfx, *.p12, .npmrc) from .eprj3 packs', () => {
    const leakyBoard = createSyntheticEprj3(ws.projectsDir, 'board-with-secrets', {
      extraFiles: {
        '.env': 'SECRET_TOKEN=dummy_value\n',
        '.env.local': 'LOCAL_SECRET=dummy_value\n',
        'certs/tls.pem': 'DUMMY PEM\n',
        'certs/private.key': 'DUMMY KEY\n',
        'certs/client.pfx': 'DUMMY PFX\n',
        'certs/keystore.p12': 'DUMMY P12\n',
        '.npmrc': '//registry.example.invalid/:_authToken=dummy\n',
      },
    });

    const meta = loader.createLoadSession(leakyBoard.projectDir);
    const chunks = [];
    for (let i = 0; i < meta.totalChunks; i++) {
      chunks.push(loader.getLoadChunk(meta.loadId, i).dataBase64);
    }
    const { entriesMap } = unpackChunkedPack(chunks);

    // Normal project files remain packed
    assert.ok(entriesMap.has('project.eprj3'));
    assert.ok(entriesMap.has('sch/sheet1.esch2'));
    assert.ok(entriesMap.has('pcb/board1.epcb2'));

    // Secret files are strictly excluded
    for (const forbidden of [
      '.env',
      '.env.local',
      'certs/tls.pem',
      'certs/private.key',
      'certs/client.pfx',
      'certs/keystore.p12',
      '.npmrc',
    ]) {
      assert.ok(!entriesMap.has(forbidden), `sensitive file ${forbidden} must be excluded from .eprj3 pack`);
    }
  });

  it('blocks exports directory symlink/junction escape outside project root', (t) => {
    const escapeTargetDir = path.join(ws.root, 'external-drop-zone');
    fs.mkdirSync(escapeTargetDir, { recursive: true });
    const symlinkedExports = path.join(demo.projectDir, 'exports');

    try {
      fs.symlinkSync(
        escapeTargetDir,
        symlinkedExports,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
        t.skip(`OS denied creating directory symlink/junction (${err.code})`);
        return;
      }
      throw err;
    }

    assert.throws(
      () =>
        loader.saveCanvasImage({
          projectPath: demo.projectDir,
          fileName: 'escaped.png',
          format: 'png',
          dataBase64: TINY_PNG_BASE64,
        }),
      (err) => err?.code === 'PATH_DENIED',
      'saveCanvasImage must reject symlinked/junctioned exports/ escaping project root',
    );
    assert.ok(
      !fs.existsSync(path.join(escapeTargetDir, 'escaped.png')),
      'must not write file into external symlink target',
    );
  });

  it('rejects Windows UNC and device paths with PATH_DENIED', (t) => {
    if (process.platform !== 'win32') {
      t.skip('Windows-only UNC/device path test');
      return;
    }
    for (const unc of ['\\\\127.0.0.1\\C$\\Windows', '//127.0.0.1/C$/Windows', '\\\\?\\C:\\Windows']) {
      assert.throws(
        () => loader.createLoadSession(unc),
        (err) => err?.code === 'PATH_DENIED',
        `expected PATH_DENIED for UNC/device path ${unc}`,
      );
    }
  });

  it('saves valid PNG/SVG canvas exports safely and rejects traversal, leading-dot names, bad ext, and oversized data', () => {
    const pngOut = loader.saveCanvasImage({
      projectPath: demo.projectDir,
      fileName: 'snapshot_01.png',
      format: 'png',
      dataBase64: TINY_PNG_BASE64,
    });
    assert.equal(pngOut.format, 'png');
    assert.ok(fs.existsSync(pngOut.path));
    assert.deepEqual(fs.readFileSync(pngOut.path), Buffer.from(TINY_PNG_BASE64, 'base64'));

    const svgOut = loader.saveCanvasImage({
      projectPath: demo.projectDir,
      fileName: 'snapshot_01.svg',
      format: 'svg',
      dataBase64: Buffer.from(TINY_SVG, 'utf8').toString('base64'),
    });
    assert.equal(svgOut.format, 'svg');
    assert.ok(fs.existsSync(svgOut.path));

    const badExports = [
      { fileName: '../evil.png', format: 'png', dataBase64: TINY_PNG_BASE64 },
      { fileName: '..\\evil.png', format: 'png', dataBase64: TINY_PNG_BASE64 },
      { fileName: '.', format: 'png', dataBase64: TINY_PNG_BASE64 },
      { fileName: '..', format: 'png', dataBase64: TINY_PNG_BASE64 },
      { fileName: '.hidden.png', format: 'png', dataBase64: TINY_PNG_BASE64 },
      { fileName: 'bad.exe', format: 'png', dataBase64: TINY_PNG_BASE64 },
      { fileName: 'mismatch.svg', format: 'png', dataBase64: TINY_PNG_BASE64 },
    ];
    for (const bad of badExports) {
      assert.throws(
        () => loader.saveCanvasImage({ projectPath: demo.projectDir, ...bad }),
        (err) => ['PATH_DENIED', 'INVALID_ARGS'].includes(err?.code),
        `expected rejection for export fileName=${bad.fileName}`,
      );
    }

    const oversizedB64 = Buffer.alloc(MAX_EXPORT_IMAGE_BYTES + 1024, 0x41).toString('base64');
    assert.throws(
      () =>
        loader.saveCanvasImage({
          projectPath: demo.projectDir,
          fileName: 'huge.png',
          format: 'png',
          dataBase64: oversizedB64,
        }),
      (err) => ['FILE_TOO_LARGE', 'INVALID_ARGS'].includes(err?.code),
    );
  });
});
