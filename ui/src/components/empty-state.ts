import { getLang, tr, trCliMode } from '../i18n';
import { wbBrandMark, wbIcon } from '../icons';
import type { CliStatus, ProjectEntry } from '../types';
import { clearEl, el, formatBytes, formatRelativeTime, setSvg } from '../utils';

export interface EmptyStateCallbacks {
  onOpenProject(projectPath: string): void;
  onRefreshProjects(): void;
  onPickLocalFiles(): void;
  onPickLocalFolder(): void;
}

export class EmptyStateView {
  readonly element: HTMLElement;
  private titleEl: HTMLElement;
  private subtitleEl: HTMLElement;
  private cliPillEl: HTMLElement;
  private standaloneBarEl: HTMLElement;
  private openFolderBtn: HTMLButtonElement;
  private openFilesBtn: HTMLButtonElement;
  private openBarEl: HTMLFormElement;
  private pathInput: HTMLInputElement;
  private openBtn: HTMLButtonElement;
  private listHeadEl: HTMLElement;
  private sectionTitleEl: HTMLElement;
  private refreshBtn: HTMLButtonElement;
  private gridEl: HTMLElement;
  private dropHintEl: HTMLElement;
  private projects: ProjectEntry[] = [];
  private cli: CliStatus | null = null;
  private standalone = false;

  constructor(private readonly cb: EmptyStateCallbacks) {
    this.element = el('div', 'wb-empty');
    const inner = el('div', 'wb-empty-inner');

    const hero = el('div', 'wb-empty-hero');
    const mark = el('div', 'wb-empty-mark');
    setSvg(mark, wbBrandMark(34));
    const headText = el('div', 'wb-empty-head');
    this.titleEl = el('h1', 'wb-empty-title');
    this.subtitleEl = el('p', 'wb-empty-subtitle');
    headText.append(this.titleEl, this.subtitleEl);
    this.cliPillEl = el('div', 'wb-empty-cli');

    // Standalone local file/folder picker bar (replaces dead MCP forms in browser preview)
    this.standaloneBarEl = el('div', 'wb-standalone-acts wb-hidden');
    this.openFolderBtn = el('button', 'wb-btn wb-btn-primary');
    this.openFolderBtn.type = 'button';
    this.openFolderBtn.addEventListener('click', () => this.cb.onPickLocalFolder());
    this.openFilesBtn = el('button', 'wb-btn wb-btn-secondary');
    this.openFilesBtn.type = 'button';
    this.openFilesBtn.addEventListener('click', () => this.cb.onPickLocalFiles());
    this.standaloneBarEl.append(this.openFolderBtn, this.openFilesBtn);

    hero.append(mark, headText, this.cliPillEl, this.standaloneBarEl);

    // MCP path bar
    this.openBarEl = el('form', 'wb-empty-openbar');
    this.pathInput = el('input', 'wb-input wb-mono');
    this.pathInput.type = 'text';
    this.pathInput.spellcheck = false;
    this.openBtn = el('button', 'wb-btn wb-btn-primary');
    this.openBtn.type = 'submit';
    this.openBarEl.append(this.pathInput, this.openBtn);
    this.openBarEl.addEventListener('submit', (e) => {
      e.preventDefault();
      const val = this.pathInput.value.trim();
      if (val) this.cb.onOpenProject(val);
    });

    this.listHeadEl = el('div', 'wb-empty-list-head');
    this.sectionTitleEl = el('h2', 'wb-empty-section');
    this.refreshBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-sm');
    this.refreshBtn.type = 'button';
    this.refreshBtn.addEventListener('click', () => this.cb.onRefreshProjects());
    this.listHeadEl.append(this.sectionTitleEl, this.refreshBtn);

    this.gridEl = el('div', 'wb-project-grid');
    this.dropHintEl = el('div', 'wb-empty-drop');

    inner.append(hero, this.openBarEl, this.listHeadEl, this.gridEl, this.dropHintEl);
    this.element.append(inner);
    this.render();
  }

  setVisible(visible: boolean): void {
    this.element.classList.toggle('wb-hidden', !visible);
  }

  update(projects: ProjectEntry[], cli: CliStatus | null, standalone: boolean): void {
    this.projects = projects;
    this.cli = cli;
    this.standalone = standalone;
    this.render();
  }

  refreshLang(): void {
    this.render();
  }

  private render(): void {
    this.titleEl.textContent = tr('emptyTitle');
    this.subtitleEl.textContent = this.standalone ? tr('standaloneSubtitle') : tr('emptySubtitle');
    this.pathInput.placeholder = tr('customPathPlaceholder');
    this.openBtn.textContent = tr('openPath');
    this.sectionTitleEl.textContent = tr('emptyRecentTitle');

    clearEl(this.refreshBtn);
    const rIco = el('span', 'wb-btn-ico');
    setSvg(rIco, wbIcon('refresh', 13));
    this.refreshBtn.append(rIco, document.createTextNode(tr('refreshProjects')));

    clearEl(this.openFolderBtn);
    const fldIco = el('span', 'wb-btn-ico');
    setSvg(fldIco, wbIcon('folderOpen', 14));
    this.openFolderBtn.append(fldIco, document.createTextNode(tr('btnOpenFolder')));

    clearEl(this.openFilesBtn);
    const flIco = el('span', 'wb-btn-ico');
    setSvg(flIco, wbIcon('folder', 14));
    this.openFilesBtn.append(flIco, document.createTextNode(tr('btnOpenFiles')));

    clearEl(this.cliPillEl);
    const dot = el('span', 'wb-dot');
    const cliText = el('span');
    if (this.standalone) {
      dot.classList.add('wb-dot-idle');
      cliText.textContent = tr('standaloneBadge');
    } else if (this.cli?.installed) {
      dot.classList.add(this.cli.doctor?.connected ? 'wb-dot-ok' : 'wb-dot-warn');
      const dist = this.cli.distribution ?? 'lceda-pro';
      const ver = this.cli.version ? ` v${this.cli.version}` : '';
      const status = this.cli.doctor?.connected ? tr('cliConnected') : tr('cliReady');
      cliText.textContent = `${status} · ${dist}${ver} (${trCliMode(this.cli.mode)})`;
    } else {
      dot.classList.add('wb-dot-idle');
      cliText.textContent = tr('emptyCliMissing');
    }
    this.cliPillEl.append(dot, cliText);

    // Toggle MCP vs Standalone controls cleanly.
    this.standaloneBarEl.classList.toggle('wb-hidden', !this.standalone);
    this.openBarEl.classList.toggle('wb-hidden', this.standalone);
    this.listHeadEl.classList.toggle('wb-hidden', this.standalone);
    this.gridEl.classList.toggle('wb-hidden', this.standalone);

    if (!this.standalone) {
      clearEl(this.gridEl);
      if (!this.projects.length) {
        this.gridEl.append(el('div', 'wb-empty-none', tr('emptyNoProjects')));
      } else {
        const lang = getLang();
        for (const proj of this.projects) {
          const card = el('button', 'wb-proj-card');
          card.type = 'button';
          card.title = proj.path;

          const top = el('div', 'wb-proj-card-top');
          const name = el('span', 'wb-proj-card-name', proj.name);
          const kind = el('span', `wb-kind-badge wb-kind-${proj.kind}`, `.${proj.kind}`);
          top.append(name, kind);

          const pathLine = el('div', 'wb-proj-card-path wb-mono', proj.path);

          const meta = el('div', 'wb-proj-card-meta');
          const root = el('span', 'wb-proj-card-root', proj.rootLabel);
          const stats = el(
            'span',
            'wb-mono',
            `${proj.fileCount} ${tr('filesUnit')} · ${formatBytes(proj.totalBytes)}`,
          );
          const updated = el('span', '', formatRelativeTime(proj.updatedAt, lang));
          meta.append(root, stats, updated);

          card.append(top, pathLine, meta);
          card.addEventListener('click', () => this.cb.onOpenProject(proj.path));
          this.gridEl.append(card);
        }
      }
    }

    this.dropHintEl.classList.toggle('wb-hidden', !this.standalone);
    this.dropHintEl.textContent = tr('emptyDropHint');
  }
}
