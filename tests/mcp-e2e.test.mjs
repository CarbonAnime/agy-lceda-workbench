import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  APP_ONLY_TOOLS,
  MAX_ANNOTATIONS_RESPONSE_BYTES,
  MAX_CHUNK_BASE64_BYTES,
  MAX_CHUNK_BYTES,
  MAX_OPEN_RESPONSE_BYTES,
  MODEL_VISIBLE_TOOLS,
  SERVER_ENTRY,
  TINY_PNG_BASE64,
  TINY_SVG,
  UI_RESOURCE_MIME,
  UI_RESOURCE_URI,
  createMcpClient,
  createSampleAnnotationSnapshot,
  createSampleSelection,
  createSensitiveFixtures,
  createSyntheticEpro2,
  createSyntheticEprj3,
  createSyntheticSingleFile,
  createTempWorkspace,
  expectedProjectId,
  unpackChunkedPack,
} from './fixtures.mjs';

describe('MCP server stdio end-to-end', () => {
  let ws;
  let demo;
  let single;
  let sensitive;
  let client;

  before(async () => {
    assert.ok(fs.existsSync(SERVER_ENTRY), 'server/index.mjs must exist before running E2E tests');
    ws = createTempWorkspace('lceda-mcp-e2e-');
    demo = createSyntheticEprj3(ws.projectsDir, 'e2e-demo');
    single = createSyntheticSingleFile(ws.projectsDir, 'e2e-single.esch2');
    sensitive = createSensitiveFixtures(ws.root);

    client = createMcpClient({
      serverPath: SERVER_ENTRY,
      args: [
        `--data-dir=${ws.dataDir}`,
        `--project-roots=${ws.projectsDir}`,
        `--html=${ws.htmlPath}`,
        `--cli-path=${path.join(ws.root, 'missing-lceda-cli')}`,
      ],
    });
  });

  after(async () => {
    if (client) {
      const exitInfo = await client.close(5000);
      assert.equal(exitInfo.code, 0, `server should exit with code 0, got ${exitInfo.code} (${exitInfo.signal})`);
    }
    if (ws) ws.cleanup();
  });

  it('completes initialize and notifications/initialized handshake', async () => {
    const init = await client.send('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'qa-tests-mcp-client', version: '1.0.0' },
    });

    assert.ok(init.protocolVersion, 'initialize must return protocolVersion');
    assert.ok(init.serverInfo?.name, 'initialize must return serverInfo.name');
    assert.ok(init.capabilities?.tools, 'server must advertise tools capability');
    assert.ok(init.capabilities?.resources, 'server must advertise resources capability');

    client.notify('notifications/initialized', {});
  });

  it('exposes UI resource with strict MIME type, prefersBorder=false, and no external CSP domains', async () => {
    const list = await client.send('resources/list', {});
    assert.ok(Array.isArray(list.resources));
    const uiRes = list.resources.find((r) => r.uri === UI_RESOURCE_URI);
    assert.ok(uiRes, `resources/list must include ${UI_RESOURCE_URI}`);
    assert.equal(uiRes.mimeType, UI_RESOURCE_MIME);

    const read = await client.send('resources/read', { uri: UI_RESOURCE_URI });
    assert.ok(Array.isArray(read.contents) && read.contents.length === 1);
    const content = read.contents[0];
    assert.equal(content.uri, UI_RESOURCE_URI);
    assert.equal(content.mimeType, UI_RESOURCE_MIME);
    assert.equal(typeof content.text, 'string');
    assert.ok(content.text.includes('data-workbench="fixture"'), 'resource should serve --html fixture');

    assert.equal(content._meta?.ui?.prefersBorder, false);
    const csp = content._meta?.ui?.csp;
    if (csp) {
      for (const field of ['connectDomains', 'resourceDomains', 'frameDomains']) {
        if (csp[field] !== undefined) {
          assert.deepEqual(csp[field], [], `CSP ${field} must not declare external domains`);
        }
      }
    }
  });

  it('lists all 4 model+app tools and all 9 app-only tools with exact Antigravity entrypoint _meta', async () => {
    const result = await client.send('tools/list', {});
    assert.ok(Array.isArray(result.tools));
    const byName = new Map(result.tools.map((t) => [t.name, t]));

    for (const name of MODEL_VISIBLE_TOOLS) {
      assert.ok(byName.has(name), `missing model-visible tool: ${name}`);
      const tool = byName.get(name);
      const visibility = tool._meta?.ui?.visibility;
      if (visibility !== undefined) {
        assert.ok(visibility.includes('model'), `${name} should remain visible to model`);
      }
    }

    // open_workbench declares aux_pane (hideFloatingComposer: true) + global entrypoints
    const openTool = byName.get('open_workbench');
    assert.equal(openTool._meta?.ui?.resourceUri, UI_RESOURCE_URI);
    const openEntrypoints = openTool._meta?.['com.google.antigravity/ui']?.entrypoints;
    assert.ok(Array.isArray(openEntrypoints), 'open_workbench must declare Antigravity UI entrypoints');
    const auxEntry = openEntrypoints.find((e) => e.type === 'aux_pane');
    const globalEntry = openEntrypoints.find((e) => e.type === 'global');
    assert.ok(auxEntry, 'open_workbench must declare aux_pane entrypoint');
    assert.equal(auxEntry.hideFloatingComposer, true, 'aux_pane entrypoint must set hideFloatingComposer: true');
    assert.ok(globalEntry, 'open_workbench must declare global entrypoint');

    // workbench_focus_components keeps ui.resourceUri WITHOUT duplicating aux_pane entrypoint
    const focusTool = byName.get('workbench_focus_components');
    assert.equal(focusTool._meta?.ui?.resourceUri, UI_RESOURCE_URI);
    const focusEntrypoints = focusTool._meta?.['com.google.antigravity/ui']?.entrypoints;
    assert.ok(
      !focusEntrypoints || focusEntrypoints.length === 0,
      'workbench_focus_components must NOT duplicate aux_pane entrypoints in "+" menu',
    );

    for (const name of APP_ONLY_TOOLS) {
      assert.ok(byName.has(name), `missing app-only tool: ${name}`);
      const tool = byName.get(name);
      const visibility = tool._meta?.ui?.visibility;
      assert.ok(
        Array.isArray(visibility) && visibility.includes('app'),
        `${name} must declare _meta.ui.visibility containing "app"`,
      );
      assert.ok(
        !visibility.includes('model'),
        `${name} must be app-only (must not include "model")`,
      );
    }

    assert.equal(result.tools.length, MODEL_VISIBLE_TOOLS.length + APP_ONLY_TOOLS.length);
  });

  it('calls open_workbench({}) and workbench_focus_components({}) cleanly and stays compact (< 128 KiB)', async () => {
    const res = await client.send('tools/call', {
      name: 'open_workbench',
      arguments: {},
    });

    assert.ok(!res.isError, `open_workbench({}) should succeed, got: ${JSON.stringify(res)}`);
    const sc = res.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(sc.event, 'open_workbench');
    assert.equal(sc.reload, false);
    assert.ok(Array.isArray(sc.projects));
    assert.ok(Array.isArray(sc.projectRoots));
    assert.ok(sc.cli && typeof sc.cli === 'object');
    assert.ok(Array.isArray(sc.highlightDesignators));
    assert.ok(sc.projects.some((p) => p.name === 'e2e-demo'));
    assert.ok(sc.projects.some((p) => p.name.startsWith('e2e-single')));

    const serializedBytes = Buffer.byteLength(JSON.stringify(res), 'utf8');
    assert.ok(
      serializedBytes < MAX_OPEN_RESPONSE_BYTES,
      `open_workbench payload must be < ${MAX_OPEN_RESPONSE_BYTES} bytes, got ${serializedBytes}`,
    );

    // open_workbench supports optional reload flag
    const openReload = await client.send('tools/call', {
      name: 'open_workbench',
      arguments: { projectPath: demo.projectDir, reload: true },
    });
    assert.ok(!openReload.isError, JSON.stringify(openReload));
    assert.equal(openReload.structuredContent.reload, true);

    // workbench_focus_components({}) must also succeed without input validation errors
    const focusEmpty = await client.send('tools/call', {
      name: 'workbench_focus_components',
      arguments: {},
    });
    assert.ok(!focusEmpty.isError, `workbench_focus_components({}) should succeed, got: ${JSON.stringify(focusEmpty)}`);
    assert.equal(focusEmpty.structuredContent.ok, true);
    assert.ok(Array.isArray(focusEmpty.structuredContent.projects));
    assert.ok(Buffer.byteLength(JSON.stringify(focusEmpty), 'utf8') < MAX_OPEN_RESPONSE_BYTES);
  });

  it('enforces payload budgets and ephemeral extraDir isolation on workbench_list_projects', async () => {
    const outsideDir = path.join(ws.root, 'outside-e2e-extra');
    createSyntheticEprj3(outsideDir, 'outside-extra-board');

    const listRes = await client.send('tools/call', {
      name: 'workbench_list_projects',
      arguments: { extraDir: outsideDir },
    });
    assert.ok(!listRes.isError, JSON.stringify(listRes));
    assert.equal(listRes.structuredContent.ok, true);
    assert.ok(listRes.structuredContent.projects.some((p) => p.name === 'outside-extra-board'));
    assert.ok(
      Buffer.byteLength(JSON.stringify(listRes), 'utf8') < MAX_OPEN_RESPONSE_BYTES,
      'workbench_list_projects must stay < 128 KiB',
    );

    // Unrelated file dropped into extraDir afterward must NOT be accessible via app_load_project_meta
    const unrelatedZip = createSyntheticEpro2(outsideDir, 'secret-unlisted.zip', Buffer.from('NOPE'));
    const loadDenied = await client.send('tools/call', {
      name: 'app_load_project_meta',
      arguments: { projectPath: unrelatedZip.filePath },
    });
    assert.equal(loadDenied.isError, true);
    assert.equal(loadDenied.structuredContent.code, 'PATH_DENIED');
  });

  it('round-trips app_load_project_meta + app_load_project_chunk via gunzip byte-for-byte', async () => {
    const metaRes = await client.send('tools/call', {
      name: 'app_load_project_meta',
      arguments: { projectPath: demo.projectDir },
    });
    assert.ok(!metaRes.isError, JSON.stringify(metaRes));
    const meta = metaRes.structuredContent;
    assert.equal(meta.ok, true);
    assert.equal(typeof meta.loadId, 'string');
    assert.equal(meta.projectId, expectedProjectId(demo.projectDir));
    assert.equal(meta.kind, 'eprj3');
    assert.match(meta.fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(meta.fileCount, Object.keys(demo.files).length);
    assert.ok(meta.totalChunks >= 1);

    const chunks = [];
    for (let i = 0; i < meta.totalChunks; i++) {
      const chunkRes = await client.send('tools/call', {
        name: 'app_load_project_chunk',
        arguments: { loadId: meta.loadId, chunkIndex: i },
      });
      assert.ok(!chunkRes.isError, JSON.stringify(chunkRes));
      const chunk = chunkRes.structuredContent;
      assert.equal(chunk.ok, true);
      assert.equal(chunk.loadId, meta.loadId);
      assert.equal(chunk.chunkIndex, i);
      assert.equal(chunk.totalChunks, meta.totalChunks);
      assert.ok(
        chunk.dataBase64.length <= MAX_CHUNK_BASE64_BYTES,
        `chunk base64 length ${chunk.dataBase64.length} exceeds ${MAX_CHUNK_BASE64_BYTES}`,
      );
      assert.ok(Buffer.from(chunk.dataBase64, 'base64').length <= MAX_CHUNK_BYTES);
      chunks.push(chunk.dataBase64);
    }

    const { compressedBytes, entriesMap } = unpackChunkedPack(chunks);
    assert.equal(compressedBytes, meta.totalCompressedBytes);
    assert.equal(entriesMap.size, Object.keys(demo.files).length);

    for (const [relPath, expectedBuf] of Object.entries(demo.files)) {
      assert.ok(entriesMap.has(relPath), `unpacked archive missing ${relPath}`);
      assert.deepEqual(entriesMap.get(relPath), expectedBuf, `content mismatch for ${relPath}`);
    }

    // Confirm single-file project list item is also loadable
    const singleMeta = await client.send('tools/call', {
      name: 'app_load_project_meta',
      arguments: { projectPath: single.filePath },
    });
    assert.ok(!singleMeta.isError, JSON.stringify(singleMeta));
    assert.equal(singleMeta.structuredContent.kind, 'esch2');
  });

  it('persists annotations, matches .eprj3 manifest path, enforces response budget, and blocks unvalidated paths', async () => {
    const projectId = expectedProjectId(demo.projectDir);
    const snapshot = createSampleAnnotationSnapshot(projectId);
    const selection = createSampleSelection();

    // Unvalidated/sensitive projectPath must be rejected by app_save_annotations & app_save_selection
    const deniedSaveAnn = await client.send('tools/call', {
      name: 'app_save_annotations',
      arguments: { projectId: 'evil-id', projectPath: ws.root, snapshot },
    });
    assert.equal(deniedSaveAnn.isError, true);
    assert.ok(['PATH_DENIED', 'INVALID_ARGS'].includes(deniedSaveAnn.structuredContent.code));

    const deniedSaveSel = await client.send('tools/call', {
      name: 'app_save_selection',
      arguments: { projectId: 'evil-id', projectPath: sensitive.sshDir, selection },
    });
    assert.equal(deniedSaveSel.isError, true);
    assert.ok(['PATH_DENIED', 'INVALID_ARGS'].includes(deniedSaveSel.structuredContent.code));

    const saveRes = await client.send('tools/call', {
      name: 'app_save_annotations',
      arguments: { projectId, projectPath: demo.projectDir, snapshot },
    });
    assert.ok(!saveRes.isError, JSON.stringify(saveRes));
    assert.equal(saveRes.structuredContent.ok, true);
    assert.equal(saveRes.structuredContent.count, 3);
    assert.equal(saveRes.structuredContent.pendingCount, 2);

    const selRes = await client.send('tools/call', {
      name: 'app_save_selection',
      arguments: { projectId, projectPath: demo.projectDir, selection },
    });
    assert.ok(!selRes.isError, JSON.stringify(selRes));
    assert.equal(selRes.structuredContent.ok, true);

    const getAll = await client.send('tools/call', {
      name: 'workbench_get_annotations',
      arguments: { projectPath: demo.projectDir, statusFilter: 'all' },
    });
    assert.ok(!getAll.isError, JSON.stringify(getAll));
    assert.equal(getAll.structuredContent.ok, true);
    assert.equal(getAll.structuredContent.pendingCount, 2);
    assert.equal(getAll.structuredContent.resolvedCount, 1);
    assert.equal(getAll.structuredContent.annotations.annotations.length, 3);
    assert.equal(getAll.structuredContent.selection.designator, 'R1');
    assert.ok(
      Buffer.byteLength(JSON.stringify(getAll), 'utf8') < MAX_ANNOTATIONS_RESPONSE_BYTES,
      'workbench_get_annotations response must stay < 512 KiB',
    );

    // Passing the .eprj3 manifest path returns the exact same saved annotations
    const getViaManifest = await client.send('tools/call', {
      name: 'workbench_get_annotations',
      arguments: { projectPath: demo.manifestPath, statusFilter: 'all' },
    });
    assert.ok(!getViaManifest.isError, JSON.stringify(getViaManifest));
    assert.equal(getViaManifest.structuredContent.projectId, projectId);
    assert.equal(getViaManifest.structuredContent.annotations.annotations.length, 3);

    const getPending = await client.send('tools/call', {
      name: 'workbench_get_annotations',
      arguments: { projectId, statusFilter: 'pending' },
    });
    assert.ok(!getPending.isError, JSON.stringify(getPending));
    assert.equal(getPending.structuredContent.annotations.annotations.length, 2);
    assert.ok(
      getPending.structuredContent.annotations.annotations.every((a) => a.status === 'pending'),
    );

    // Budget enforcement on large (~640 KiB, < 768 KiB save cap) saved snapshot -> workbench_get_annotations stays < 512 KiB with truncated=true
    const bigNote = 'N'.repeat(9000);
    const largeSnapshot = createSampleAnnotationSnapshot(projectId, {
      annotations: Array.from({ length: 70 }, (_, idx) => ({
        id: `big-${idx}`,
        documentId: 'doc-pcb-1',
        group: 'pcb',
        type: 'text',
        geometry: { x: idx * 10, y: 20 },
        text: bigNote,
        creator: { id: 'u1', name: 'Engineer' },
        createdAt: '2026-12-22T18:00:00.000Z',
        updatedAt: '2026-12-22T18:00:00.000Z',
        status: 'pending',
        replies: [],
      })),
    });
    const bigSave = await client.send('tools/call', {
      name: 'app_save_annotations',
      arguments: { projectId, projectPath: demo.projectDir, snapshot: largeSnapshot },
    });
    assert.ok(!bigSave.isError, JSON.stringify(bigSave));

    const bigRead = await client.send('tools/call', {
      name: 'workbench_get_annotations',
      arguments: { projectId, statusFilter: 'all' },
    });
    assert.ok(!bigRead.isError, JSON.stringify(bigRead));
    assert.ok(
      Buffer.byteLength(JSON.stringify(bigRead), 'utf8') < MAX_ANNOTATIONS_RESPONSE_BYTES,
      'workbench_get_annotations must cap response strictly below 512 KiB',
    );
    assert.equal(bigRead.structuredContent.truncated, true);
    assert.ok(bigRead.structuredContent.annotations.annotations.length < 70);
  });

  it('detects project file changes via app_check_project_changed', async () => {
    const initial = await client.send('tools/call', {
      name: 'app_load_project_meta',
      arguments: { projectPath: demo.projectDir },
    });
    const fp1 = initial.structuredContent.fingerprint;

    const unchanged = await client.send('tools/call', {
      name: 'app_check_project_changed',
      arguments: { projectPath: demo.projectDir, fingerprint: fp1 },
    });
    assert.ok(!unchanged.isError, JSON.stringify(unchanged));
    assert.equal(unchanged.structuredContent.changed, false);
    assert.equal(unchanged.structuredContent.fingerprint, fp1);

    const prev = fs.readFileSync(demo.schPath, 'utf8');
    fs.writeFileSync(demo.schPath, `${prev}${JSON.stringify({ type: 'NOTE', text: 'edited' })}\n`, 'utf8');

    const changed = await client.send('tools/call', {
      name: 'app_check_project_changed',
      arguments: { projectPath: demo.projectDir, fingerprint: fp1 },
    });
    assert.ok(!changed.isError, JSON.stringify(changed));
    assert.equal(changed.structuredContent.changed, true);
    assert.notEqual(changed.structuredContent.fingerprint, fp1);
  });

  it('supports app_export_canvas_image safely and rejects path traversal & blocked dirs', async () => {
    const pngRes = await client.send('tools/call', {
      name: 'app_export_canvas_image',
      arguments: {
        projectPath: demo.projectDir,
        fileName: 'board_preview.png',
        format: 'png',
        dataBase64: TINY_PNG_BASE64,
      },
    });
    assert.ok(!pngRes.isError, JSON.stringify(pngRes));
    assert.equal(pngRes.structuredContent.ok, true);
    assert.equal(pngRes.structuredContent.format, 'png');
    assert.ok(fs.existsSync(pngRes.structuredContent.path), 'exported PNG must exist on disk');
    assert.deepEqual(
      fs.readFileSync(pngRes.structuredContent.path),
      Buffer.from(TINY_PNG_BASE64, 'base64'),
    );

    const svgRes = await client.send('tools/call', {
      name: 'app_export_canvas_image',
      arguments: {
        projectPath: demo.projectDir,
        fileName: 'board_preview.svg',
        format: 'svg',
        dataBase64: Buffer.from(TINY_SVG, 'utf8').toString('base64'),
      },
    });
    assert.ok(!svgRes.isError, JSON.stringify(svgRes));
    assert.ok(fs.existsSync(svgRes.structuredContent.path));

    const traversal = await client.send('tools/call', {
      name: 'app_export_canvas_image',
      arguments: {
        projectPath: demo.projectDir,
        fileName: '../evil.png',
        format: 'png',
        dataBase64: TINY_PNG_BASE64,
      },
    });
    assert.equal(traversal.isError, true);
    assert.equal(traversal.structuredContent.ok, false);
    assert.ok(['PATH_DENIED', 'INVALID_ARGS'].includes(traversal.structuredContent.code));

    const blockedLoad = await client.send('tools/call', {
      name: 'app_load_project_meta',
      arguments: { projectPath: sensitive.sshFile },
    });
    assert.equal(blockedLoad.isError, true);
    assert.equal(blockedLoad.structuredContent.code, 'PATH_DENIED');
  });

  it('supports workbench_focus_components reload default/override and reports CLI unavailable cleanly', async () => {
    // Omitting reload with projectPath defaults reload to true
    const focusDefaultReload = await client.send('tools/call', {
      name: 'workbench_focus_components',
      arguments: {
        projectPath: demo.projectDir,
        designators: ['U1', 'R1'],
        docType: 'SCH_PAGE',
        notice: 'Highlighted updated pull-up resistor',
      },
    });
    assert.ok(!focusDefaultReload.isError, JSON.stringify(focusDefaultReload));
    assert.equal(focusDefaultReload.structuredContent.ok, true);
    assert.equal(focusDefaultReload.structuredContent.event, 'focus_components');
    assert.equal(focusDefaultReload.structuredContent.reload, true);
    assert.deepEqual(focusDefaultReload.structuredContent.highlightDesignators, ['U1', 'R1']);
    assert.equal(focusDefaultReload.structuredContent.docType, 'SCH_PAGE');

    // Explicit reload: false is preserved
    const focusNoReload = await client.send('tools/call', {
      name: 'workbench_focus_components',
      arguments: {
        projectPath: demo.projectDir,
        designators: ['U1'],
        reload: false,
      },
    });
    assert.ok(!focusNoReload.isError, JSON.stringify(focusNoReload));
    assert.equal(focusNoReload.structuredContent.reload, false);

    const cliStatus = await client.send('tools/call', {
      name: 'app_cli_status',
      arguments: {},
    });
    assert.ok(!cliStatus.isError, JSON.stringify(cliStatus));
    assert.equal(cliStatus.structuredContent.ok, true);
    assert.equal(cliStatus.structuredContent.cli.installed, false);

    const cliAction = await client.send('tools/call', {
      name: 'app_cli_action',
      arguments: { action: 'validate_file', filePath: demo.schPath },
    });
    assert.equal(cliAction.isError, true);
    assert.equal(cliAction.structuredContent.ok, false);
    assert.equal(cliAction.structuredContent.code, 'CLI_UNAVAILABLE');
  });
});
