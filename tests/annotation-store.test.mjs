import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AnnotationStore,
  StoreError,
  computeProjectId,
  normalizeProjectPath,
  validateSafeId,
} from '../server/annotation-store.mjs';
import {
  MAX_ANNOTATION_BYTES,
  createSampleAnnotationSnapshot,
  createSampleSelection,
  createSyntheticEprj3,
  createTempWorkspace,
  expectedProjectId,
} from './fixtures.mjs';

describe('annotation-store', () => {
  let ws;
  let store;
  let demo;

  beforeEach(() => {
    ws = createTempWorkspace('lceda-ann-test-');
    store = new AnnotationStore(ws.dataDir);
    demo = createSyntheticEprj3(ws.projectsDir, 'ann-demo');
  });

  afterEach(() => {
    ws.cleanup();
  });

  it('atomically saves and reloads AnnotationSnapshot v1 with accurate counts', () => {
    const projectId = computeProjectId(demo.projectDir);
    assert.equal(projectId, expectedProjectId(demo.projectDir));

    const snapshot = createSampleAnnotationSnapshot(projectId);
    const saved = store.saveAnnotations({
      projectId,
      projectPath: demo.projectDir,
      snapshot,
    });

    assert.equal(saved.projectId, projectId);
    assert.equal(saved.count, 3);
    assert.equal(saved.pendingCount, 2);
    assert.equal(typeof saved.savedAt, 'string');

    // No stray .tmp files left after atomic rename
    const files = fs.readdirSync(path.join(ws.dataDir, 'annotations'));
    assert.ok(!files.some((f) => f.endsWith('.tmp')), `leftover temp files: ${files.join(', ')}`);
    assert.ok(files.includes(`${projectId}.json`));
    assert.ok(files.includes('index.json'));

    // Reload from a fresh AnnotationStore instance to verify disk durability
    const reloadedStore = new AnnotationStore(ws.dataDir);
    const all = reloadedStore.getAnnotations({ projectId, statusFilter: 'all' });
    assert.equal(all.projectId, projectId);
    assert.equal(all.pendingCount, 2);
    assert.equal(all.resolvedCount, 1);
    assert.equal(all.annotations.schemaVersion, 1);
    assert.deepEqual(all.annotations.annotations, snapshot.annotations);
    assert.deepEqual(all.annotations.documents, snapshot.documents);
  });

  it('normalizes .eprj3 manifest file paths to the exact same projectId as their folder', () => {
    const folderId = computeProjectId(demo.projectDir);
    const manifestId = computeProjectId(demo.manifestPath);
    assert.equal(manifestId, folderId, 'manifest .eprj3 file path must hash identically to its folder');
    assert.equal(
      normalizeProjectPath(demo.manifestPath).toLowerCase(),
      normalizeProjectPath(demo.projectDir).toLowerCase(),
    );

    const snapshot = createSampleAnnotationSnapshot(folderId);
    store.saveAnnotations({ projectId: folderId, projectPath: demo.projectDir, snapshot });

    // Querying via the manifest path must find the exact same annotations
    const viaManifest = store.getAnnotations({ projectPath: demo.manifestPath, statusFilter: 'all' });
    assert.equal(viaManifest.projectId, folderId);
    assert.equal(viaManifest.pendingCount, 2);
    assert.equal(viaManifest.resolvedCount, 1);
    assert.equal(viaManifest.annotations.annotations.length, 3);
  });

  it('filters annotations by statusFilter (all / pending / resolved) while keeping total counts', () => {
    const projectId = computeProjectId(demo.projectDir);
    const snapshot = createSampleAnnotationSnapshot(projectId);
    store.saveAnnotations({ projectId, projectPath: demo.projectDir, snapshot });

    const pending = store.getAnnotations({ projectPath: demo.projectDir, statusFilter: 'pending' });
    assert.equal(pending.pendingCount, 2);
    assert.equal(pending.resolvedCount, 1);
    assert.equal(pending.annotations.annotations.length, 2);
    assert.ok(pending.annotations.annotations.every((a) => a.status === 'pending'));

    const resolved = store.getAnnotations({ projectPath: demo.projectDir, statusFilter: 'resolved' });
    assert.equal(resolved.pendingCount, 2);
    assert.equal(resolved.resolvedCount, 1);
    assert.equal(resolved.annotations.annotations.length, 1);
    assert.equal(resolved.annotations.annotations[0].id, 'ann-3');

    assert.throws(
      () => store.getAnnotations({ projectId, statusFilter: 'archived' }),
      (err) => err instanceof StoreError && err.code === 'INVALID_ARGS',
    );
  });

  it('persists and clears SelectionInfo alongside annotations', () => {
    const projectId = computeProjectId(demo.projectDir);
    const selection = createSampleSelection();

    const saved = store.saveSelection({
      projectId,
      projectPath: demo.projectDir,
      selection,
    });
    assert.equal(saved.projectId, projectId);
    assert.equal(typeof saved.updatedAt, 'string');

    const loaded = store.getAnnotations({ projectId });
    assert.equal(loaded.annotations, null);
    assert.equal(loaded.pendingCount, 0);
    assert.equal(loaded.resolvedCount, 0);
    assert.equal(loaded.selection.designator, 'R1');
    assert.equal(loaded.selection.net, 'I2C_SDA');
    assert.deepEqual(loaded.selection.attrs, selection.attrs);

    store.saveSelection({ projectId, projectPath: demo.projectDir, selection: null });
    const cleared = store.getAnnotations({ projectId });
    assert.equal(cleared.selection, null);
  });

  it('rejects invalid schemaVersion, malformed item geometry/group/status/replies, bad IDs, and >768 KiB payloads', () => {
    const projectId = computeProjectId(demo.projectDir);
    const baseItem = createSampleAnnotationSnapshot(projectId).annotations[0];

    assert.throws(
      () =>
        store.saveAnnotations({
          projectId,
          projectPath: demo.projectDir,
          snapshot: { schemaVersion: 2, annotations: [] },
        }),
      (err) => err instanceof StoreError && err.code === 'INVALID_ARGS',
    );

    assert.throws(
      () =>
        store.saveAnnotations({
          projectId,
          projectPath: demo.projectDir,
          snapshot: { schemaVersion: 1, annotations: 'not-an-array' },
        }),
      (err) => err instanceof StoreError && err.code === 'INVALID_ARGS',
    );

    // Invalid circle geometry ({x, y, r} instead of {x, y, width, height} with width === height > 0)
    const badItems = [
      { ...baseItem, id: 'bad-circle-r', type: 'circle', group: 'pcb', geometry: { x: 50, y: 60, r: 8 } },
      { ...baseItem, id: 'bad-circle-rect', type: 'circle', group: 'pcb', geometry: { x: 50, y: 60, width: 16, height: 10 } },
      { ...baseItem, id: 'bad-circle-zero', type: 'circle', group: 'pcb', geometry: { x: 50, y: 60, width: 0, height: 0 } },
      { ...baseItem, id: 'bad-rect', type: 'rectangle', group: 'pcb', geometry: { x: 10, y: 20 } },
      { ...baseItem, id: 'bad-text', type: 'text', group: 'schematic', geometry: { x: 'NaN', y: 10 } },
      { ...baseItem, id: 'bad-group-sch', group: 'SCH' },
      { ...baseItem, id: 'bad-group-pcb', group: 'PCB' },
      { ...baseItem, id: 'bad-type', type: 'polygon' },
      { ...baseItem, id: 'bad-status', status: 'dismissed' },
      { ...baseItem, id: 'bad-replies', replies: 'not-an-array' },
    ];

    for (const badItem of badItems) {
      assert.throws(
        () =>
          store.saveAnnotations({
            projectId,
            projectPath: demo.projectDir,
            snapshot: {
              schemaVersion: 1,
              projectId,
              revision: 'rev-bad',
              documents: [],
              annotations: [badItem],
            },
          }),
        (err) => err instanceof StoreError && err.code === 'INVALID_ARGS',
        `expected INVALID_ARGS for malformed item ${badItem.id}`,
      );
    }

    assert.throws(
      () =>
        store.saveAnnotations({
          projectId: '../escape',
          projectPath: demo.projectDir,
          snapshot: createSampleAnnotationSnapshot(projectId),
        }),
      (err) => err instanceof StoreError && err.code === 'INVALID_ARGS',
    );

    assert.throws(
      () => validateSafeId('bad/id'),
      (err) => err instanceof StoreError && err.code === 'INVALID_ARGS',
    );

    // Payload exceeding 768 KiB cap (with schema-valid <= 10,000-char items) must be rejected with FILE_TOO_LARGE
    const perItemText = 'X'.repeat(9000);
    const oversizedCount = Math.ceil((MAX_ANNOTATION_BYTES + 32 * 1024) / perItemText.length);
    const oversized = {
      schemaVersion: 1,
      projectId,
      revision: 'big',
      documents: [],
      annotations: Array.from({ length: oversizedCount }, (_, idx) => ({
        id: `huge-${idx}`,
        documentId: 'doc-1',
        group: 'pcb',
        type: 'text',
        geometry: { x: idx, y: 0 },
        text: perItemText,
        creator: { id: 'u1', name: 'Test' },
        createdAt: '2026-12-22T18:00:00.000Z',
        updatedAt: '2026-12-22T18:00:00.000Z',
        status: 'pending',
        replies: [],
      })),
    };
    assert.throws(
      () => store.saveAnnotations({ projectId, projectPath: demo.projectDir, snapshot: oversized }),
      (err) => err instanceof StoreError && err.code === 'FILE_TOO_LARGE',
    );

    const hugeSelection = {
      ...createSampleSelection(),
      attrs: { blob: 'Y'.repeat(300 * 1024) },
    };
    assert.throws(
      () => store.saveSelection({ projectId, projectPath: demo.projectDir, selection: hugeSelection }),
      (err) => err instanceof StoreError && err.code === 'FILE_TOO_LARGE',
    );
  });

  it('preserves persisted annotations cleanly across rapid repeated atomic overwrites', () => {
    const projectId = computeProjectId(demo.projectDir);
    const annFile = path.join(ws.dataDir, 'annotations', `${projectId}.json`);

    for (let i = 1; i <= 25; i++) {
      const snap = createSampleAnnotationSnapshot(projectId, { revision: `rev-${i}` });
      snap.annotations[0].text = `Iteration note #${i}`;
      store.saveAnnotations({ projectId, projectPath: demo.projectDir, snapshot: snap });

      // File must exist immediately after every overwrite and parse cleanly
      assert.ok(fs.existsSync(annFile), `annotation file missing after save #${i}`);
      const readBack = store.getAnnotations({ projectId, statusFilter: 'all' });
      assert.equal(readBack.annotations.revision, `rev-${i}`);
      assert.equal(readBack.annotations.annotations[0].text, `Iteration note #${i}`);
    }

    const leftovers = fs.readdirSync(path.join(ws.dataDir, 'annotations')).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], 'rapid atomic saves must leave zero .tmp files');
  });

  it('rejects Windows UNC / device paths in normalizeProjectPath', (t) => {
    if (process.platform !== 'win32') {
      t.skip('Windows-only UNC path guard');
      return;
    }
    for (const unc of ['\\\\127.0.0.1\\C$\\Windows', '//127.0.0.1/C$/Windows', '\\\\?\\C:\\Windows']) {
      assert.throws(
        () => normalizeProjectPath(unc),
        (err) => err instanceof StoreError && err.code === 'PATH_DENIED',
        `expected PATH_DENIED for UNC/device path ${unc}`,
      );
    }
  });

  it('deduplicates recentPaths, keeps most-recent first, and caps at 20 entries', () => {
    const createdPaths = [];
    for (let i = 0; i < 25; i++) {
      const proj = createSyntheticEprj3(ws.projectsDir, `proj-${String(i).padStart(2, '0')}`);
      createdPaths.push(proj.projectPath);
      store.recordRecentPath(proj.projectDir);
    }

    let recent = store.getRecentPaths();
    assert.equal(recent.length, 20);
    assert.equal(recent[0].toLowerCase(), createdPaths[24].toLowerCase());

    // Re-recording an older existing path moves it to the front without duplicates
    store.recordRecentPath(createdPaths[10]);
    recent = store.getRecentPaths();
    assert.equal(recent.length, 20);
    assert.equal(recent[0].toLowerCase(), createdPaths[10].toLowerCase());
    const matches = recent.filter((p) => p.toLowerCase() === createdPaths[10].toLowerCase());
    assert.equal(matches.length, 1);
  });
});
