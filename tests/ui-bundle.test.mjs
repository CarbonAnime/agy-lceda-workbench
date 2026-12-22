import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_UI_HTML_BYTES, REPO_ROOT } from './fixtures.mjs';

const ALLOWED_PLUGIN_KEYS = new Set([
  'name',
  'displayName',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'logo',
  'suggestedPrompts',
  'disabled',
]);

function collectTrackedFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    const relPaths = out.split('\0').filter(Boolean);
    if (relPaths.length > 0) {
      return relPaths
        .map((rel) => ({ abs: path.join(REPO_ROOT, rel), rel: rel.replace(/\\/g, '/') }))
        .filter((f) => fs.existsSync(f.abs) && fs.statSync(f.abs).isFile())
        .sort((a, b) => a.rel.localeCompare(b.rel));
    }
  } catch {
    // Fallback when running outside a git checkout
  }

  const results = [];
  const stack = [REPO_ROOT];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
        stack.push(full);
      } else if (entry.isFile()) {
        const rel = path.relative(REPO_ROOT, full).replace(/\\/g, '/');
        results.push({ abs: full, rel });
      }
    }
  }
  return results.sort((a, b) => a.rel.localeCompare(b.rel));
}

describe('plugin bundle & hygiene checks', () => {
  it('validates plugin.json uses only official Antigravity top-level keys', () => {
    const manifestPath = path.join(REPO_ROOT, 'plugin.json');
    assert.ok(fs.existsSync(manifestPath), 'plugin.json must exist');

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(typeof manifest, 'object');
    assert.ok(manifest !== null && !Array.isArray(manifest));

    for (const key of Object.keys(manifest)) {
      assert.ok(ALLOWED_PLUGIN_KEYS.has(key), `unexpected top-level plugin.json key: ${key}`);
    }

    assert.equal(manifest.name, 'lceda-workbench');
    assert.equal(manifest.displayName, 'LCEDA Pro Workbench');
    assert.match(manifest.version, /^\d+\.\d+\.\d+/);
    assert.equal(typeof manifest.description, 'string');
    assert.ok(manifest.description.trim().length > 0);

    if (manifest.logo !== undefined) {
      assert.equal(typeof manifest.logo, 'string');
      assert.ok(!/^https?:\/\//i.test(manifest.logo), 'logo must be a relative path, not URL');
      assert.ok(!path.isAbsolute(manifest.logo), 'logo must be a relative path');
      assert.match(manifest.logo, /\.(svg|png|jpe?g|webp)$/i);
      const logoPath = path.join(REPO_ROOT, manifest.logo);
      assert.ok(fs.existsSync(logoPath), `logo file must exist at ${manifest.logo}`);
    }

    if (manifest.suggestedPrompts !== undefined) {
      assert.ok(Array.isArray(manifest.suggestedPrompts));
      assert.ok(manifest.suggestedPrompts.length >= 1 && manifest.suggestedPrompts.length <= 3);
      for (const prompt of manifest.suggestedPrompts) {
        assert.equal(typeof prompt, 'string');
        assert.ok(prompt.trim().length > 0);
      }
    }

    if (manifest.author !== undefined && typeof manifest.author === 'object') {
      assert.equal(typeof manifest.author.name, 'string');
      if (manifest.author.url !== undefined) {
        assert.match(manifest.author.url, /^https:\/\//);
      }
    }

    if (manifest.homepage !== undefined) {
      assert.match(manifest.homepage, /^https:\/\//);
    }
    if (manifest.repository !== undefined) {
      const repoUrl = typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url;
      assert.match(repoUrl, /^https:\/\//);
    }
  });

  it('validates mcp_config.json defines the workbench stdio MCP server', () => {
    const configPath = path.join(REPO_ROOT, 'mcp_config.json');
    assert.ok(fs.existsSync(configPath), 'mcp_config.json must exist');

    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.ok(config?.mcpServers?.workbench, 'mcpServers.workbench must be defined');

    const server = config.mcpServers.workbench;
    assert.equal(server.command, 'node');
    assert.ok(Array.isArray(server.args));
    assert.ok(
      server.args.some((arg) => arg === '${PLUGIN_ROOT}/server/index.mjs'),
      'mcp_config.json args must reference ${PLUGIN_ROOT}/server/index.mjs',
    );
    assert.ok(
      server.args.some((arg) => arg === '--data-dir=${PLUGIN_DATA}'),
      'mcp_config.json args must pass --data-dir=${PLUGIN_DATA}',
    );
  });

  it('validates assets/logo.svg is well-formed, square, and self-contained', () => {
    const logoPath = path.join(REPO_ROOT, 'assets', 'logo.svg');
    assert.ok(fs.existsSync(logoPath), 'assets/logo.svg must exist');

    const svg = fs.readFileSync(logoPath, 'utf8');
    assert.ok(svg.trim().length > 0, 'assets/logo.svg must not be empty');
    assert.match(svg, /<svg\b[^>]*>/i, 'logo must contain an <svg> root tag');
    assert.match(svg, /<\/svg>\s*$/i, 'logo must close with </svg>');
    assert.match(svg, /viewBox\s*=\s*["']\s*0\s+0\s+(\d+)\s+\1\s*["']/i, 'logo viewBox should be square');
    assert.doesNotMatch(svg, /<script\b/i, 'logo SVG must not contain scripts');
    assert.doesNotMatch(svg, /(?:xlink:)?href\s*=\s*["']https?:\/\//i, 'logo SVG must not fetch external URLs');
  });

  it('validates rules/AGENTS.md (no YAML frontmatter, < 24 KB) and skills/lceda-workbench/SKILL.md frontmatter', () => {
    const rulesPath = path.join(REPO_ROOT, 'rules', 'AGENTS.md');
    assert.ok(fs.existsSync(rulesPath), 'rules/AGENTS.md must exist');
    const rulesRaw = fs.readFileSync(rulesPath, 'utf8');
    const rulesBytes = Buffer.byteLength(rulesRaw, 'utf8');
    assert.ok(rulesBytes > 0 && rulesBytes < 24 * 1024, `rules/AGENTS.md must be < 24 KiB, got ${rulesBytes}`);
    assert.ok(
      !rulesRaw.trimStart().startsWith('---'),
      'rules/AGENTS.md must be plain Markdown without YAML frontmatter',
    );

    const skillPath = path.join(REPO_ROOT, 'skills', 'lceda-workbench', 'SKILL.md');
    assert.ok(fs.existsSync(skillPath), 'skills/lceda-workbench/SKILL.md must exist');
    const skillRaw = fs.readFileSync(skillPath, 'utf8');
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(skillRaw);
    assert.ok(fmMatch, 'skills/lceda-workbench/SKILL.md must begin with valid YAML frontmatter');
    const frontmatter = fmMatch[1];
    assert.match(frontmatter, /^name:\s*lceda-workbench\s*$/m, 'SKILL.md frontmatter must declare name: lceda-workbench');
    assert.match(frontmatter, /^description:\s*\S+/m, 'SKILL.md frontmatter must declare a non-empty description');
  });

  it('verifies Apache-2.0 LICENSE, NOTICE, and vendor LICENSE exist', () => {
    const required = [
      'LICENSE',
      'NOTICE',
      'vendor/easyeda-viewer/LICENSE',
    ];
    for (const relPath of required) {
      const absPath = path.join(REPO_ROOT, relPath);
      assert.ok(fs.existsSync(absPath), `${relPath} must exist`);
      assert.ok(fs.statSync(absPath).size > 0, `${relPath} must not be empty`);
    }

    const notice = fs.readFileSync(path.join(REPO_ROOT, 'NOTICE'), 'utf8');
    assert.match(notice, /easyeda-viewer/i, 'NOTICE must credit easyeda-viewer');
    assert.match(notice, /Apache/i, 'NOTICE must mention Apache license');
  });

  it('validates ui/index.html standalone CSP meta tag and built ui/dist/index.html size, offline safety, and MCP App wire tokens', () => {
    const srcHtmlPath = path.join(REPO_ROOT, 'ui', 'index.html');
    assert.ok(fs.existsSync(srcHtmlPath), 'ui/index.html must exist');
    const srcHtml = fs.readFileSync(srcHtmlPath, 'utf8');
    const cspMetaMatch = /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/i.exec(srcHtml);
    assert.ok(cspMetaMatch, 'ui/index.html must include <meta http-equiv="Content-Security-Policy" ...>');
    assert.match(cspMetaMatch[0], /default-src\s+'none'/i, 'CSP must set default-src none');
    assert.match(cspMetaMatch[0], /connect-src\s+'none'/i, 'CSP must set connect-src none');
    assert.doesNotMatch(cspMetaMatch[0], /https?:\/\//i, 'CSP must not allow external origins');

    const htmlPath = path.join(REPO_ROOT, 'ui', 'dist', 'index.html');
    assert.ok(
      fs.existsSync(htmlPath),
      'ui/dist/index.html must exist (run "npm run build:ui" before running tests)',
    );

    const stat = fs.statSync(htmlPath);
    assert.ok(
      stat.size > 0 && stat.size < MAX_UI_HTML_BYTES,
      `ui/dist/index.html must be < ${MAX_UI_HTML_BYTES} bytes, got ${stat.size}`,
    );

    const html = fs.readFileSync(htmlPath, 'utf8');
    assert.match(
      html,
      /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/i,
      'built ui/dist/index.html must retain the strict CSP meta tag',
    );
    assert.doesNotMatch(
      html,
      /<script\b[^>]*\bsrc\s*=\s*["']?(?:https?:)?\/\//i,
      'ui/dist/index.html must not load external <script src>',
    );
    assert.doesNotMatch(
      html,
      /<link\b[^>]*\bhref\s*=\s*["']?(?:https?:)?\/\//i,
      'ui/dist/index.html must not load external <link href>',
    );
    assert.doesNotMatch(
      html,
      /<iframe\b[^>]*\bsrc\s*=\s*["']?(?:https?:)?\/\//i,
      'ui/dist/index.html must not embed external <iframe>',
    );
    assert.doesNotMatch(
      html,
      /<img\b[^>]*\bsrc\s*=\s*["']?(?:https?:)?\/\//i,
      'ui/dist/index.html must not reference external <img> URLs',
    );

    // Assert every required MCP App SDK & workbench tool wire token individually
    const requiredWireTokens = [
      'ui/initialize',
      'ui/notifications/initialized',
      'ui/notifications/tool-result',
      'ui/notifications/host-context-changed',
      'ui/message',
      'ui/update-model-context',
      'app_load_project_meta',
      'app_load_project_chunk',
      'app_save_annotations',
    ];
    for (const token of requiredWireTokens) {
      assert.ok(
        html.includes(token),
        `ui/dist/index.html is missing required MCP App wire token: ${token}`,
      );
    }

    // Regression guard: prevent overlap between Workbench empty state and upstream viewer chrome
    // under translucent/glass host themes (e.g. Wallpaper Prism) and eliminate duplicate controls.
    for (const cssToken of [
      'wb-empty-active',
      '.ev-welcome',
      '.ev-float-right',
      '--wb-surface-solid',
      '--wb-bg-solid',
    ]) {
      assert.ok(
        html.includes(cssToken),
        `ui/dist/index.html is missing required anti-overlap CSS token: ${cssToken}`,
      );
    }
    assert.ok(
      !html.includes('wb-tb-fit'),
      'ui/dist/index.html must not contain duplicate topbar fit button (.wb-tb-fit)',
    );
  });

  it('scans ALL git-tracked files for leaked personal paths or API secrets', () => {
    const files = collectTrackedFiles();
    assert.ok(files.length >= 20, `expected full tracked file list, got only ${files.length}`);

    const currentUser = os.userInfo().username;
    const genericUsers = new Set(['root', 'node', 'runner', 'admin', 'user', 'ubuntu', 'vscode']);
    const checkCurrentUser =
      typeof currentUser === 'string' &&
      currentUser.length >= 3 &&
      !genericUsers.has(currentUser.toLowerCase());

    const secretPatterns = [
      { label: 'Windows personal home path', re: /[A-Za-z]:\\+Users\\+(?!Public\\|Default\\|<)[^\\\s"'`<>]+/i },
      { label: 'Windows forward-slash home path', re: /[A-Za-z]:\/Users\/(?!Public\/|Default\/|<)[^/\s"'`<>]+/i },
      { label: 'macOS personal home path', re: /\/Users\/(?!Shared\/|<)[^/\s"'`<>]+\// },
      { label: 'Linux personal home path', re: /\/home\/(?!<)[^/\s"'`<>]+\// },
      { label: 'GitHub classic token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
      { label: 'GitHub fine-grained token', re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/ },
      { label: 'OpenAI-style secret key', re: /\bsk-[A-Za-z0-9]{24,}\b/ },
      { label: 'AWS access key ID', re: /\bAKIA[0-9A-Z]{16}\b/ },
      { label: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
      { label: 'PEM private key header', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/ },
    ];

    const violations = [];
    for (const file of files) {
      const rawBuf = fs.readFileSync(file.abs);
      if (rawBuf.includes(0)) continue; // skip binary assets
      const content = rawBuf.toString('utf8');
      const lines = content.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        for (const { label, re } of secretPatterns) {
          if (re.test(line)) {
            violations.push(`${file.rel}:${idx + 1} (${label})`);
          }
        }
        if (checkCurrentUser && line.toLowerCase().includes(currentUser.toLowerCase())) {
          violations.push(`${file.rel}:${idx + 1} (local username leak)`);
        }
      }
    }

    assert.deepEqual(violations, [], `Found leaked paths or secrets:\n${violations.join('\n')}`);
  });
});
