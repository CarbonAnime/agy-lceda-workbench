import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  INSTALL_SCRIPT,
  REPO_ROOT,
  UI_RESOURCE_MIME,
  UI_RESOURCE_URI,
  createMcpClient,
  createSyntheticEprj3,
  createTempWorkspace,
} from './fixtures.mjs';

function runInstaller(args) {
  return spawnSync(process.execPath, [INSTALL_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

describe('scripts/install.mjs', () => {
  let ws;

  beforeEach(() => {
    ws = createTempWorkspace('lceda-install-test-');
  });

  afterEach(() => {
    ws.cleanup();
  });

  it('prints usage with --help and rejects invalid option combinations', () => {
    const help = runInstaller(['--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--target/);
    assert.match(help.stdout, /--link-deps/);
    assert.match(help.stdout, /--skip-npm/);

    const conflict = runInstaller([`--target=${path.join(ws.root, 'x')}`, '--link-deps', '--skip-npm']);
    assert.notEqual(conflict.status, 0, '--link-deps and --skip-npm together must fail');

    const unknown = runInstaller(['--nonexistent-flag']);
    assert.notEqual(unknown.status, 0, 'unknown option must fail');
  });

  it('rejects unsafe targets (REPO_ROOT, repo subdir, os.homedir(), OS system dir, and symlinked targets)', () => {
    const unsafeTargets = [
      REPO_ROOT,
      path.join(REPO_ROOT, 'tmp-install-subdir'),
      os.homedir(),
      process.platform === 'win32' ? (process.env.SystemRoot || 'C:\\Windows') : '/etc',
    ];

    for (const target of unsafeTargets) {
      const res = runInstaller([`--target=${target}`, '--skip-npm']);
      assert.notEqual(res.status, 0, `installer must refuse target: ${target}`);
    }

    // Symlink / junction aliasing REPO_ROOT must also be rejected via realpathSync
    const linkToRepo = path.join(ws.root, 'repo-alias');
    let linkCreated = false;
    try {
      fs.symlinkSync(REPO_ROOT, linkToRepo, process.platform === 'win32' ? 'junction' : 'dir');
      linkCreated = true;
    } catch (err) {
      if (!err || (err.code !== 'EPERM' && err.code !== 'EACCES')) {
        throw err;
      }
    }

    if (linkCreated) {
      const aliasRes = runInstaller([`--target=${linkToRepo}`, '--skip-npm']);
      assert.notEqual(aliasRes.status, 0, 'installer must refuse symlink/junction aliasing REPO_ROOT');

      const aliasSubRes = runInstaller([`--target=${path.join(linkToRepo, 'nested')}`, '--skip-npm']);
      assert.notEqual(aliasSubRes.status, 0, 'installer must refuse nested path inside symlink aliasing REPO_ROOT');
    }
  });

  it('installs only runtime files with --target <tmp> --skip-npm (no tests, vendor, ui/src, or .git)', () => {
    const targetDir = path.join(ws.root, 'installed-skip-npm');
    const res = runInstaller([`--target=${targetDir}`, '--skip-npm']);
    assert.equal(res.status, 0, `install --skip-npm failed:\nstdout=${res.stdout}\nstderr=${res.stderr}`);

    const mustExist = [
      'plugin.json',
      'mcp_config.json',
      'package.json',
      'package-lock.json',
      'LICENSE',
      'NOTICE',
      'README.md',
      'README.zh-CN.md',
      path.join('assets', 'logo.svg'),
      path.join('skills', 'lceda-workbench', 'SKILL.md'),
      path.join('rules', 'AGENTS.md'),
      path.join('server', 'index.mjs'),
      path.join('ui', 'dist', 'index.html'),
    ];
    for (const rel of mustExist) {
      assert.ok(fs.existsSync(path.join(targetDir, rel)), `installed plugin missing ${rel}`);
    }

    const mustNotExist = [
      'tests',
      'vendor',
      path.join('ui', 'src'),
      '.git',
      'node_modules',
    ];
    for (const rel of mustNotExist) {
      assert.ok(!fs.existsSync(path.join(targetDir, rel)), `installed plugin must not contain ${rel}`);
    }
  });

  it('produces a runnable MCP server with --target <tmp> --link-deps that serves bundled UI and exits cleanly', async () => {
    const targetDir = path.join(ws.root, 'installed-linked');
    const res = runInstaller([`--target=${targetDir}`, '--link-deps']);
    assert.equal(res.status, 0, `install --link-deps failed:\nstdout=${res.stdout}\nstderr=${res.stderr}`);

    const installedServer = path.join(targetDir, 'server', 'index.mjs');
    assert.ok(fs.existsSync(installedServer), 'installed server/index.mjs must exist');

    const demo = createSyntheticEprj3(ws.projectsDir, 'install-smoke-board');
    const client = createMcpClient({
      serverPath: installedServer,
      args: [
        `--data-dir=${ws.dataDir}`,
        `--project-roots=${ws.projectsDir}`,
        `--cli-path=${path.join(ws.root, 'missing-cli')}`,
      ],
    });

    try {
      const init = await client.send('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'install-smoke-client', version: '1.0.0' },
      });
      assert.ok(init.serverInfo?.name, 'installed server must answer initialize');
      client.notify('notifications/initialized', {});

      const uiRead = await client.send('resources/read', { uri: UI_RESOURCE_URI });
      assert.equal(uiRead.contents.length, 1);
      assert.equal(uiRead.contents[0].mimeType, UI_RESOURCE_MIME);
      assert.ok(
        uiRead.contents[0].text.includes('ui/initialize'),
        'installed server must serve bundled ui/dist/index.html by default',
      );

      const openRes = await client.send('tools/call', {
        name: 'open_workbench',
        arguments: {},
      });
      assert.ok(!openRes.isError, JSON.stringify(openRes));
      assert.equal(openRes.structuredContent.ok, true);
      assert.ok(openRes.structuredContent.projects.some((p) => p.name === 'install-smoke-board'));
      assert.ok(fs.existsSync(demo.manifestPath));
    } finally {
      const exitInfo = await client.close(5000);
      assert.equal(exitInfo.code, 0, `installed server must exit 0 on stdin close, got ${exitInfo.code}`);
    }
  });
});
