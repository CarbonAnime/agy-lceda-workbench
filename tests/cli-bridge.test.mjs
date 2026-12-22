import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as cliMod from '../server/cli-bridge.mjs';
import {
  RESERVED_STRUCTURAL_KEYS,
  createMockCli,
  createSensitiveFixtures,
  createSyntheticEpro2,
  createSyntheticEprj3,
  createTempWorkspace,
  toForwardSlashes,
} from './fixtures.mjs';

function makeBridge({ cliPath, dataDir, projectRoots }) {
  if (typeof cliMod.CliBridge === 'function') {
    return new cliMod.CliBridge({ cliPath, dataDir, projectRoots });
  }
  return cliMod;
}

function assertSessionClosedWithDestroy(mockCli, sessionId = 'mock-cli-session-1') {
  const argvCalls = mockCli.readArgvCalls();
  const closeCall = argvCalls.find(
    (c) =>
      c.argv[0] === 'session' &&
      c.argv[1] === 'close' &&
      c.argv.includes(sessionId) &&
      c.argv.includes('--destroy'),
  );
  assert.ok(
    closeCall,
    `expected session close --session ${sessionId} --destroy in calls: ${JSON.stringify(argvCalls)}`,
  );
  const destroyIdx = closeCall.argv.indexOf('--destroy');
  if (destroyIdx + 1 < closeCall.argv.length && !closeCall.argv[destroyIdx + 1].startsWith('--')) {
    assert.equal(closeCall.argv[destroyIdx + 1], 'true');
  }
}

describe('cli-bridge', () => {
  let ws;
  let demo;
  let epro2;
  let zipFile;
  let sensitive;
  let mockCli;

  beforeEach(() => {
    ws = createTempWorkspace('lceda-cli-test-');
    demo = createSyntheticEprj3(ws.projectsDir, 'cli-demo');
    epro2 = createSyntheticEpro2(ws.projectsDir, 'archive.epro2');
    zipFile = createSyntheticEpro2(ws.projectsDir, 'bundle.zip');
    sensitive = createSensitiveFixtures(ws.root);
    mockCli = createMockCli(path.join(ws.root, 'mock-bin'), {
      version: '4.1.128',
      mode: 'HALF_OFFLINE',
      connected: true,
    });
  });

  afterEach(() => {
    ws.cleanup();
  });

  it('reports installed=false and CLI_UNAVAILABLE for missing CLI or .cmd/.bat shell wrappers', async () => {
    const missingCli = path.join(ws.root, 'nonexistent-lceda-pro');
    const bridge = makeBridge({
      cliPath: missingCli,
      dataDir: ws.dataDir,
      projectRoots: [ws.projectsDir],
    });

    const status = await bridge.getStatus({ refresh: true });
    assert.equal(status.installed, false);
    assert.equal(status.executable, null);
    assert.equal(status.mode, 'UNKNOWN');

    const res = await bridge.runCliAction({
      action: 'validate_file',
      filePath: demo.schPath,
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'CLI_UNAVAILABLE');

    // Shell wrapper overrides (.cmd / .bat) must be refused to prevent shell escalation
    const cmdWrapper = path.join(ws.root, 'mock-bin', 'evil.cmd');
    fs.writeFileSync(cmdWrapper, '@echo off\r\necho pwned\r\n', 'utf8');
    const cmdBridge = makeBridge({
      cliPath: cmdWrapper,
      dataDir: ws.dataDir,
      projectRoots: [ws.projectsDir],
    });
    const cmdStatus = await cmdBridge.getStatus({ refresh: true });
    assert.equal(cmdStatus.installed, false);
    assert.equal(cmdStatus.executable, null);
  });

  it('rejects unknown actions, invalid attrKey, invalid targetMode, metacharacter designators, and sensitive paths', async () => {
    const bridge = makeBridge({
      cliPath: mockCli.scriptPath,
      dataDir: ws.dataDir,
      projectRoots: [ws.projectsDir],
    });

    const badAction = await bridge.runCliAction({
      action: 'exec_shell_cmd',
      projectPath: demo.projectDir,
    });
    assert.equal(badAction.ok, false);
    assert.equal(badAction.code, 'INVALID_ARGS');

    const badAttr = await bridge.runCliAction({
      action: 'update_component_attr',
      projectPath: demo.projectDir,
      docType: 'SCH',
      designator: 'R1',
      attrKey: '__proto__',
      attrValue: '10k',
    });
    assert.equal(badAttr.ok, false);
    assert.equal(badAttr.code, 'INVALID_ARGS');

    const badMode = await bridge.runCliAction({
      action: 'switch_mode',
      targetMode: 'online',
    });
    assert.equal(badMode.ok, false);
    assert.equal(badMode.code, 'INVALID_ARGS');

    const evilDesignator = await bridge.runCliAction({
      action: 'update_component_attr',
      projectPath: demo.projectDir,
      docType: 'SCH',
      designator: 'R1; echo INJECTED && whoami $(id)',
      attrKey: 'Value',
      attrValue: '10k',
    });
    assert.equal(evilDesignator.ok, false);
    assert.equal(evilDesignator.code, 'INVALID_ARGS');
    assert.equal(mockCli.readArgvCalls().length, 0, 'invalid designator must be rejected before invoking CLI');

    const deniedPath = await bridge.runCliAction({
      action: 'validate_file',
      filePath: sensitive.sshFile,
    });
    assert.equal(deniedPath.ok, false);
    assert.ok(['PATH_DENIED', 'INVALID_ARGS'].includes(deniedPath.code));
  });

  it('probes --help, doctor, and mode query deterministically with mock CLI', async () => {
    const bridge = makeBridge({
      cliPath: mockCli.scriptPath,
      dataDir: ws.dataDir,
      projectRoots: [ws.projectsDir],
    });

    const status = await bridge.getStatus({ refresh: true });
    assert.equal(status.installed, true);
    assert.equal(status.version, '4.1.128');
    assert.equal(status.mode, 'HALF_OFFLINE');
    assert.equal(status.doctor?.ok, true);
    assert.equal(status.doctor?.connected, true);
    assert.equal(status.doctor?.bridgeVersion, '4.1.128');
  });

  it('runs validate_file on single files, .eprj3 folders, tricky filenames, and rejects .epro2/.zip', async () => {
    const bridge = makeBridge({
      cliPath: mockCli.scriptPath,
      dataDir: ws.dataDir,
      projectRoots: [ws.projectsDir],
    });

    // 1. Tricky filename with shell metacharacters stays one forward-slash argv element
    const trickyFile = path.join(demo.projectDir, 'sch', 'a&b;c.esch2');
    fs.writeFileSync(trickyFile, '{"type":"DOCTYPE","value":"SCH"}\n', 'utf8');
    mockCli.clearCalls();
    const trickyRes = await bridge.runCliAction({
      action: 'validate_file',
      filePath: trickyFile,
    });
    assert.equal(trickyRes.ok, true, JSON.stringify(trickyRes));
    const expectedFile = toForwardSlashes(fs.realpathSync(trickyFile));
    const validateCall = mockCli
      .readArgvCalls()
      .find((c) => c.argv[0] === 'format' && c.argv[1] === 'validate');
    assert.ok(validateCall, 'expected format validate CLI invocation');
    const fileFlagIdx = validateCall.argv.indexOf('--file');
    assert.ok(fileFlagIdx >= 0 && fileFlagIdx + 1 < validateCall.argv.length);
    const actualFile = validateCall.argv[fileFlagIdx + 1];
    assert.equal(toForwardSlashes(actualFile), expectedFile);
    assert.equal(process.platform === 'win32' ? actualFile.includes('\\') : false, false);

    // 2. Folder .eprj3 project (via projectPath or filePath) collects and validates .esch2/.epcb2 streams
    mockCli.clearCalls();
    const folderRes = await bridge.runCliAction({
      action: 'validate_file',
      projectPath: demo.projectDir,
    });
    assert.equal(folderRes.ok, true, JSON.stringify(folderRes));
    const validatedFiles = mockCli
      .readArgvCalls()
      .filter((c) => c.argv[0] === 'format' && c.argv[1] === 'validate')
      .map((c) => c.argv[c.argv.indexOf('--file') + 1]);
    assert.ok(validatedFiles.some((f) => f.endsWith('sheet1.esch2')), 'should validate sheet1.esch2');
    assert.ok(validatedFiles.some((f) => f.endsWith('board1.epcb2')), 'should validate board1.epcb2');
    assert.ok(!validatedFiles.some((f) => f.endsWith('.eprj3')), 'must not pass .eprj3 manifest to format validate');

    // 3. Passing .eprj3 manifest file also validates its project streams
    const manifestRes = await bridge.runCliAction({
      action: 'validate_file',
      filePath: demo.manifestPath,
    });
    assert.equal(manifestRes.ok, true, JSON.stringify(manifestRes));

    // 4. Rejects .epro2 and .zip archives cleanly with INVALID_ARGS
    for (const unsupported of [epro2.filePath, zipFile.filePath]) {
      const badRes = await bridge.runCliAction({
        action: 'validate_file',
        filePath: unsupported,
      });
      assert.equal(badRes.ok, false, `expected rejection for ${unsupported}`);
      assert.equal(badRes.code, 'INVALID_ARGS');
    }
  });

  it('runs switch_mode and open_in_client (visible window without session close)', async () => {
    const bridge = makeBridge({
      cliPath: mockCli.scriptPath,
      dataDir: ws.dataDir,
      projectRoots: [ws.projectsDir],
    });

    const switchRes = await bridge.runCliAction({
      action: 'switch_mode',
      targetMode: 'offline',
    });
    assert.equal(switchRes.ok, true, JSON.stringify(switchRes));
    assert.equal(switchRes.action, 'switch_mode');

    mockCli.clearCalls();
    const openRes = await bridge.runCliAction({
      action: 'open_in_client',
      projectPath: demo.projectDir,
    });
    assert.equal(openRes.ok, true, JSON.stringify(openRes));
    assert.equal(openRes.action, 'open_in_client');

    const argvCalls = mockCli.readArgvCalls();
    const openCall = argvCalls.find((c) => c.argv[0] === 'open');
    assert.ok(openCall, 'open_in_client must invoke open');
    assert.equal(openCall.argv[openCall.argv.indexOf('--headless') + 1], 'false');
    assert.ok(
      !argvCalls.some((c) => c.argv[0] === 'session' && c.argv[1] === 'close'),
      'open_in_client must leave desktop window open without closing session',
    );
  });

  it('executes SCH and PCB DRC (IPCB_DrcResult passed vs failed) and closes headless session', async () => {
    const bridge = makeBridge({
      cliPath: mockCli.scriptPath,
      dataDir: ws.dataDir,
      projectRoots: [ws.projectsDir],
    });

    // Clean SCH DRC
    mockCli.clearCalls();
    const schRes = await bridge.runCliAction({
      action: 'drc',
      projectPath: demo.projectDir,
      docType: 'SCH',
    });
    assert.equal(schRes.ok, true, JSON.stringify(schRes));
    assert.equal(schRes.details.passed, true);
    assert.match(schRes.summary, /passed/i);
    assertSessionClosedWithDestroy(mockCli);

    // Clean PCB DRC with real IPCB_DrcResult shape (state='passed', totalCount=0, failedItems=0, NO .passed property)
    mockCli.clearCalls();
    mockCli.setScenario({
      pcbDrcResult: { state: 'passed', totalCount: 0, failedItems: 0, violations: [] },
    });
    const pcbPass = await bridge.runCliAction({
      action: 'drc',
      projectPath: demo.projectDir,
      docType: 'PCB',
    });
    assert.equal(pcbPass.ok, true, JSON.stringify(pcbPass));
    assert.equal(pcbPass.details.passed, true, 'clean IPCB_DrcResult must report passed === true');
    assert.match(pcbPass.summary, /passed/i);
    assertSessionClosedWithDestroy(mockCli);

    // Failing PCB DRC
    mockCli.clearCalls();
    mockCli.setScenario({
      pcbDrcResult: {
        state: 'failed',
        totalCount: 2,
        failedItems: 2,
        violations: [{ rule: 'clearance' }, { rule: 'trace_width' }],
      },
    });
    const pcbFail = await bridge.runCliAction({
      action: 'drc',
      projectPath: demo.projectDir,
      docType: 'PCB',
    });
    assert.equal(pcbFail.ok, true, JSON.stringify(pcbFail));
    assert.equal(pcbFail.details.passed, false, 'failed IPCB_DrcResult must report passed === false');
    assert.match(pcbFail.summary, /findings/i);
    assertSessionClosedWithDestroy(mockCli);
  });

  it('handles export_* with non-ASCII Chinese filenames, multi-page PNG .zip, base64 fallback, and missing-file failure', async () => {
    const bridge = makeBridge({
      cliPath: mockCli.scriptPath,
      dataDir: ws.dataDir,
      projectRoots: [ws.projectsDir],
    });

    // 1. CLI direct save with Chinese + spaces + parentheses filename
    mockCli.clearCalls();
    mockCli.setScenario({ exportMode: 'saved' });
    const bomRes = await bridge.runCliAction({
      action: 'export_bom',
      projectPath: demo.projectDir,
      docType: 'SCH',
    });
    assert.equal(bomRes.ok, true, `non-ASCII BOM export must succeed, got: ${JSON.stringify(bomRes)}`);
    assert.equal(bomRes.artifacts.length, 1);
    assert.ok(bomRes.artifacts[0].name.endsWith('.csv'));
    assert.ok(fs.existsSync(bomRes.artifacts[0].path), 'exported BOM file must exist on disk');
    assert.equal(bomRes.details.savedVia, 'cli');
    assertSessionClosedWithDestroy(mockCli);

    // 2. export_png preserves real .zip extension (multi-page schematic PNG) and reports docType='SCH'
    mockCli.clearCalls();
    const pngRes = await bridge.runCliAction({
      action: 'export_png',
      projectPath: demo.projectDir,
      docType: 'PCB', // even if caller passes PCB, export_png must accurately report SCH
    });
    assert.equal(pngRes.ok, true, `export_png must succeed, got: ${JSON.stringify(pngRes)}`);
    assert.equal(pngRes.artifacts.length, 1);
    assert.ok(
      pngRes.artifacts[0].name.endsWith('.zip'),
      `multi-page getPngFile should preserve .zip extension, got ${pngRes.artifacts[0].name}`,
    );
    assert.ok(fs.existsSync(pngRes.artifacts[0].path));
    assert.equal(pngRes.details.docType, 'SCH');
    assertSessionClosedWithDestroy(mockCli);

    // 3. Base64 fallback when saveFileToFileSystem returns false
    mockCli.clearCalls();
    mockCli.setScenario({ exportMode: 'fallback_base64' });
    const gerberRes = await bridge.runCliAction({
      action: 'export_gerber',
      projectPath: demo.projectDir,
    });
    assert.equal(gerberRes.ok, true, `base64 fallback export must succeed, got: ${JSON.stringify(gerberRes)}`);
    assert.equal(gerberRes.details.savedVia, 'bridge');
    assert.equal(gerberRes.artifacts.length, 1);
    assert.ok(fs.existsSync(gerberRes.artifacts[0].path));
    assert.ok(gerberRes.artifacts[0].bytes > 0);
    assertSessionClosedWithDestroy(mockCli);

    // 4. Missing file failure when saveFileToFileSystem returns true without writing file
    mockCli.clearCalls();
    mockCli.setScenario({ exportMode: 'missing_file' });
    const missingRes = await bridge.runCliAction({
      action: 'export_netlist',
      projectPath: demo.projectDir,
      docType: 'SCH',
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, 'CLI_FAILED');
    assertSessionClosedWithDestroy(mockCli);
  });

  it('update_component_attr preserves existing business properties, strips structural keys, passes --args verbatim, and handles multi-part components', async () => {
    const bridge = makeBridge({
      cliPath: mockCli.scriptPath,
      dataDir: ws.dataDir,
      projectRoots: [ws.projectsDir],
    });

    // 1. Single-part component with shell metacharacters in attrValue (safe via --args JSON)
    mockCli.clearCalls();
    const trickyValue = '4.7k `echo no-shell` | 1%';
    const updRes = await bridge.runCliAction({
      action: 'update_component_attr',
      projectPath: demo.projectDir,
      docType: 'SCH',
      designator: 'R1',
      attrKey: 'Value',
      attrValue: trickyValue,
    });
    assert.equal(updRes.ok, true, `update_component_attr must succeed, got: ${JSON.stringify(updRes)}`);
    assert.match(updRes.fingerprint, /^[0-9a-f]{64}$/);
    assertSessionClosedWithDestroy(mockCli);

    const calls = mockCli.readCalls();
    const invokeCall = calls.find((c) => c.event === 'argv' && c.argv[0] === 'invoke');
    assert.ok(invokeCall, 'expected invoke call');
    const argsIdx = invokeCall.argv.indexOf('--args');
    const passedArgs = JSON.parse(invokeCall.argv[argsIdx + 1]);
    assert.equal(passedArgs.designator, 'R1');
    assert.equal(passedArgs.attrKey, 'Value');
    assert.equal(passedArgs.attrValue, trickyValue);

    const edaUpdates = calls.filter((c) => c.event === 'eda_update');
    assert.equal(edaUpdates.length, 1, 'expected exactly 1 eda.sch_SourcePrimitiveComponent.update call');
    const sentProps = edaUpdates[0].updateOpts.properties;
    assert.equal(sentProps.Value, trickyValue);
    // Existing business properties MUST be preserved
    assert.equal(sentProps['Manufacturer Part'], 'RC0402FR-0710KL');
    assert.equal(sentProps['Supplier Part'], 'C25744');
    assert.equal(sentProps['Add into BOM'], 'Yes');
    assert.equal(sentProps.Comment, 'Pull-up');
    // ALL 9 reserved structural keys MUST be stripped before calling update()
    for (const reserved of RESERVED_STRUCTURAL_KEYS) {
      assert.ok(
        !(reserved in sentProps),
        `reserved structural key "${reserved}" must be stripped from updateOpts.properties`,
      );
    }

    // 2. Multi-part component (res.value is an array of parts)
    mockCli.clearCalls();
    mockCli.setScenario({ multiPartComponent: true });
    const multiRes = await bridge.runCliAction({
      action: 'update_component_attr',
      projectPath: demo.projectDir,
      docType: 'SCH',
      designator: 'U1',
      attrKey: 'Comment',
      attrValue: 'Dual OpAmp',
    });
    assert.equal(multiRes.ok, true, `multi-part update must succeed, got: ${JSON.stringify(multiRes)}`);
    const multiUpdates = mockCli.readCalls().filter((c) => c.event === 'eda_update');
    assert.equal(multiUpdates.length, 2, 'multi-part update should update all matching parts');
    assert.deepEqual(
      multiUpdates.map((u) => u.updateOpts.primitiveId),
      ['prim-u1a', 'prim-u1b'],
    );
    assertSessionClosedWithDestroy(mockCli);
  });

  it('always runs session close --destroy true in finally even when invoke fails', async () => {
    const bridge = makeBridge({
      cliPath: mockCli.scriptPath,
      dataDir: ws.dataDir,
      projectRoots: [ws.projectsDir],
    });

    mockCli.clearCalls();
    mockCli.setScenario({ invokeFail: 'Simulated headless crash' });
    const res = await bridge.runCliAction({
      action: 'drc',
      projectPath: demo.projectDir,
      docType: 'SCH',
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'CLI_FAILED');
    assert.match(res.error, /Simulated headless crash/);
    assertSessionClosedWithDestroy(mockCli);
  });
});
