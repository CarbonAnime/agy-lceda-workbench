import type { LayerInfo, PrimitiveInfo } from '../../../vendor/easyeda-viewer/src/embed';
import { getLang, tr, trCliMode } from '../i18n';
import { wbBrandMark, wbIcon } from '../icons';
import type { CliStatus, ProjectEntry, WorkbenchTheme } from '../types';
import { clearEl, el, formatBytes, formatRelativeTime, setSvg } from '../utils';

export interface DocTabItem {
  nodeId: string;
  title: string;
  docType: string;
}

export interface TopbarCallbacks {
  onSelectProject(projectPath: string): void;
  onRefreshProjects(): void;
  onPickLocalFiles(): void;
  onPickLocalFolder(): void;
  onOpenDocument(nodeId: string): void;
  onReloadChanged(): void;
  onToggleAutoRefresh(enabled: boolean): void;
  onFit(): void;
  onExport(format: 'png' | 'svg'): void;
  onToggleLang(): void;
  onToggleTheme(): void;
  onToggleDrawer(): void;
  onOpenCliTab(): void;
  onGetLayers(): LayerInfo[];
  onSetLayerVisible(id: string | string[], visible: boolean): void;
  onGetPrimitives(): PrimitiveInfo[];
  onSetPrimitiveVisible(kind: string | string[], visible: boolean): void;
}

type PopoverKind = 'projects' | 'layers' | 'export' | null;

function setIconTip(btn: HTMLButtonElement, label: string): void {
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

export class TopbarView {
  readonly element: HTMLElement;
  private projectBtn: HTMLButtonElement;
  private projectMenu: HTMLElement;
  private projectHeadEl: HTMLElement;
  private projectSearch: HTMLInputElement;
  private projectRefreshBtn: HTMLButtonElement;
  private projectListEl: HTMLElement;
  private customFormEl: HTMLFormElement;
  private customPathInput: HTMLInputElement;
  private customSubmitBtn: HTMLButtonElement;
  private localPickerEl: HTMLElement;
  private docStripEl: HTMLElement;
  private reloadBannerEl: HTMLElement;
  private reloadBtn: HTMLButtonElement;
  private autoRefreshCb: HTMLInputElement;
  private autoRefreshLabel: HTMLElement;
  private layerBtn: HTMLButtonElement;
  private layerMenu: HTMLElement;
  private fitBtn: HTMLButtonElement;
  private exportBtn: HTMLButtonElement;
  private exportMenu: HTMLElement;
  private langBtn: HTMLButtonElement;
  private themeBtn: HTMLButtonElement;
  private cliBtn: HTMLButtonElement;
  private drawerBtn: HTMLButtonElement;
  private brandTextEl: HTMLElement;

  private openPopover: PopoverKind = null;
  private projects: ProjectEntry[] = [];
  private activeProject: ProjectEntry | null = null;
  private docs: DocTabItem[] = [];
  private docsSig = '';
  private activeDocId: string | null = null;
  private cli: CliStatus | null = null;
  private cliSig = '';
  private standalone = false;
  private theme: WorkbenchTheme = 'light';
  private drawerOpen = false;
  private pendingNotes = 0;
  private diskChanged = false;
  private autoRefresh = false;

  private boundOutsideClick: (e: PointerEvent) => void;
  private docResizeObserver: ResizeObserver | null = null;

  constructor(private readonly cb: TopbarCallbacks) {
    this.element = el('header', 'wb-topbar');

    // Left cluster: Brand + Project Switcher
    const left = el('div', 'wb-tb-left');
    const brand = el('div', 'wb-brand');
    const mark = el('span', 'wb-brand-mark');
    setSvg(mark, wbBrandMark(20));
    this.brandTextEl = el('span', 'wb-brand-text', tr('brand'));
    brand.append(mark, this.brandTextEl);

    const projWrap = el('div', 'wb-pop-wrap');
    this.projectBtn = el('button', 'wb-btn wb-proj-trigger');
    this.projectBtn.type = 'button';
    this.projectBtn.setAttribute('aria-haspopup', 'dialog');
    this.projectBtn.setAttribute('aria-expanded', 'false');
    this.projectBtn.addEventListener('click', () => this.togglePopover('projects'));

    this.projectMenu = el('div', 'wb-popover wb-proj-menu wb-hidden');
    this.projectSearch = el('input', 'wb-input wb-input-sm');
    this.projectSearch.type = 'search';
    this.projectSearch.addEventListener('input', () => this.renderProjectList());
    this.projectRefreshBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-icon');
    this.projectRefreshBtn.type = 'button';
    setSvg(this.projectRefreshBtn, wbIcon('refresh', 14));
    this.projectRefreshBtn.addEventListener('click', () => this.cb.onRefreshProjects());
    this.projectHeadEl = el('div', 'wb-pop-head');
    this.projectHeadEl.append(this.projectSearch, this.projectRefreshBtn);

    this.projectListEl = el('div', 'wb-proj-menu-list');

    this.customFormEl = el('form', 'wb-proj-custom');
    this.customPathInput = el('input', 'wb-input wb-input-sm wb-mono');
    this.customPathInput.type = 'text';
    this.customPathInput.spellcheck = false;
    this.customSubmitBtn = el('button', 'wb-btn wb-btn-primary wb-btn-sm');
    this.customSubmitBtn.type = 'submit';
    this.customFormEl.append(this.customPathInput, this.customSubmitBtn);
    this.customFormEl.addEventListener('submit', (e) => {
      e.preventDefault();
      const val = this.customPathInput.value.trim();
      if (!val) return;
      this.customPathInput.value = '';
      this.closePopovers();
      this.cb.onSelectProject(val);
    });

    this.localPickerEl = el('div', 'wb-local-picker wb-hidden');
    this.projectMenu.append(
      this.projectHeadEl,
      this.projectListEl,
      this.customFormEl,
      this.localPickerEl,
    );
    projWrap.append(this.projectBtn, this.projectMenu);

    left.append(brand, projWrap);

    // Middle cluster: Document pills + disk-change reload pill
    const center = el('div', 'wb-tb-center');
    this.docStripEl = el('nav', 'wb-doc-strip');
    this.docStripEl.addEventListener('scroll', () => this.updateDocOverflowFade(), { passive: true });

    this.reloadBannerEl = el('div', 'wb-reload-pill wb-hidden');
    this.reloadBtn = el('button', 'wb-reload-action');
    this.reloadBtn.type = 'button';
    this.reloadBtn.addEventListener('click', () => this.cb.onReloadChanged());
    const autoLabel = el('label', 'wb-reload-auto');
    this.autoRefreshCb = el('input');
    this.autoRefreshCb.type = 'checkbox';
    this.autoRefreshCb.addEventListener('change', () => {
      this.autoRefresh = this.autoRefreshCb.checked;
      this.cb.onToggleAutoRefresh(this.autoRefresh);
    });
    this.autoRefreshLabel = el('span');
    autoLabel.append(this.autoRefreshCb, this.autoRefreshLabel);
    this.reloadBannerEl.append(this.reloadBtn, autoLabel);
    center.append(this.docStripEl, this.reloadBannerEl);

    // Right cluster: Quick canvas controls + CLI status + Drawer toggle
    const right = el('div', 'wb-tb-right');

    const layerWrap = el('div', 'wb-pop-wrap');
    this.layerBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-icon');
    this.layerBtn.type = 'button';
    this.layerBtn.setAttribute('aria-haspopup', 'dialog');
    this.layerBtn.setAttribute('aria-expanded', 'false');
    setSvg(this.layerBtn, wbIcon('layers', 15));
    this.layerBtn.addEventListener('click', () => {
      if (this.openPopover !== 'layers') this.renderLayersMenu();
      this.togglePopover('layers');
    });
    this.layerMenu = el('div', 'wb-popover wb-layer-menu wb-hidden');
    layerWrap.append(this.layerBtn, this.layerMenu);

    this.fitBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-icon wb-tb-fit');
    this.fitBtn.type = 'button';
    setSvg(this.fitBtn, wbIcon('fit', 15));
    this.fitBtn.addEventListener('click', () => this.cb.onFit());

    const exportWrap = el('div', 'wb-pop-wrap');
    this.exportBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-icon');
    this.exportBtn.type = 'button';
    this.exportBtn.setAttribute('aria-haspopup', 'menu');
    this.exportBtn.setAttribute('aria-expanded', 'false');
    setSvg(this.exportBtn, wbIcon('download', 15));
    this.exportBtn.addEventListener('click', () => this.togglePopover('export'));
    this.exportMenu = el('div', 'wb-popover wb-export-menu wb-hidden');
    exportWrap.append(this.exportBtn, this.exportMenu);

    this.langBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-lang');
    this.langBtn.type = 'button';
    this.langBtn.addEventListener('click', () => this.cb.onToggleLang());

    this.themeBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-icon');
    this.themeBtn.type = 'button';
    this.themeBtn.addEventListener('click', () => this.cb.onToggleTheme());

    this.cliBtn = el('button', 'wb-btn wb-cli-pill');
    this.cliBtn.type = 'button';
    this.cliBtn.addEventListener('click', () => this.cb.onOpenCliTab());

    this.drawerBtn = el('button', 'wb-btn wb-btn-ghost wb-drawer-toggle');
    this.drawerBtn.type = 'button';
    this.drawerBtn.setAttribute('aria-expanded', 'false');
    this.drawerBtn.addEventListener('click', () => this.cb.onToggleDrawer());

    right.append(
      layerWrap,
      this.fitBtn,
      exportWrap,
      el('span', 'wb-tb-sep'),
      this.langBtn,
      this.themeBtn,
      this.cliBtn,
      this.drawerBtn,
    );

    this.element.append(left, center, right);

    this.boundOutsideClick = (e: PointerEvent) => {
      if (!this.openPopover) return;
      if (!this.element.contains(e.target as Node)) {
        this.closePopovers();
      }
    };
    document.addEventListener('pointerdown', this.boundOutsideClick);

    if (typeof ResizeObserver !== 'undefined') {
      this.docResizeObserver = new ResizeObserver(() => this.updateDocOverflowFade());
      this.docResizeObserver.observe(this.docStripEl);
    }

    this.renderAll();
  }

  hasOpenPopover(): boolean {
    return this.openPopover !== null;
  }

  setState(partial: {
    projects?: ProjectEntry[];
    activeProject?: ProjectEntry | null;
    docs?: DocTabItem[];
    activeDocId?: string | null;
    cli?: CliStatus | null;
    standalone?: boolean;
    theme?: WorkbenchTheme;
    drawerOpen?: boolean;
    pendingNotes?: number;
    diskChanged?: boolean;
    autoRefresh?: boolean;
  }): void {
    let dirtyProject = false;
    let dirtyProjectsList = false;
    let dirtyDocs = false;
    let dirtyActiveDoc = false;
    let dirtyReload = false;
    let dirtyCli = false;
    let dirtyTheme = false;
    let dirtyDrawer = false;

    if (partial.projects !== undefined && partial.projects !== this.projects) {
      this.projects = partial.projects;
      dirtyProjectsList = true;
    }
    if (partial.activeProject !== undefined) {
      const prev = this.activeProject;
      const next = partial.activeProject;
      if (
        prev?.path !== next?.path ||
        prev?.name !== next?.name ||
        prev?.kind !== next?.kind
      ) {
        this.activeProject = next;
        dirtyProject = true;
        dirtyProjectsList = true;
      }
    }
    if (partial.docs !== undefined) {
      const nextSig = partial.docs.map((d) => `${d.nodeId}|${d.title}|${d.docType}`).join('\n');
      if (nextSig !== this.docsSig) {
        this.docs = partial.docs;
        this.docsSig = nextSig;
        dirtyDocs = true;
      }
    }
    if (partial.activeDocId !== undefined && partial.activeDocId !== this.activeDocId) {
      this.activeDocId = partial.activeDocId;
      dirtyActiveDoc = true;
    }
    if (partial.standalone !== undefined && partial.standalone !== this.standalone) {
      this.standalone = partial.standalone;
      dirtyCli = true;
      dirtyProjectsList = true;
    }
    if (partial.cli !== undefined) {
      const c = partial.cli;
      const nextCliSig = c
        ? `${c.installed}|${c.distribution}|${c.version}|${c.mode}|${c.doctor?.connected}`
        : 'null';
      if (nextCliSig !== this.cliSig) {
        this.cli = c;
        this.cliSig = nextCliSig;
        dirtyCli = true;
      }
    }
    if (partial.theme !== undefined && partial.theme !== this.theme) {
      this.theme = partial.theme;
      dirtyTheme = true;
    }
    if (partial.drawerOpen !== undefined && partial.drawerOpen !== this.drawerOpen) {
      this.drawerOpen = partial.drawerOpen;
      dirtyDrawer = true;
    }
    if (partial.pendingNotes !== undefined && partial.pendingNotes !== this.pendingNotes) {
      this.pendingNotes = partial.pendingNotes;
      dirtyDrawer = true;
    }
    if (partial.diskChanged !== undefined && partial.diskChanged !== this.diskChanged) {
      this.diskChanged = partial.diskChanged;
      dirtyReload = true;
    }
    if (partial.autoRefresh !== undefined && partial.autoRefresh !== this.autoRefresh) {
      this.autoRefresh = partial.autoRefresh;
      this.autoRefreshCb.checked = partial.autoRefresh;
    }

    if (dirtyProject) this.renderProjectTrigger();
    if (dirtyDocs) {
      this.renderDocStrip();
    } else if (dirtyActiveDoc) {
      this.syncActiveDocPill();
    }
    if (dirtyActiveDoc || dirtyDocs) this.renderQuickActions();
    if (dirtyReload) this.renderReloadPill();
    if (dirtyCli) this.renderCliPill();
    if (dirtyTheme) this.renderThemeBtn();
    if (dirtyDrawer) this.renderDrawerBtn();
    if (dirtyProjectsList && this.openPopover === 'projects') this.renderProjectMenuContent();
  }

  refreshLang(): void {
    this.renderAll();
    if (this.openPopover === 'projects') this.renderProjectMenuContent();
    if (this.openPopover === 'layers') this.renderLayersMenu();
  }

  private togglePopover(kind: PopoverKind): void {
    this.openPopover = this.openPopover === kind ? null : kind;
    this.projectMenu.classList.toggle('wb-hidden', this.openPopover !== 'projects');
    this.layerMenu.classList.toggle('wb-hidden', this.openPopover !== 'layers');
    this.exportMenu.classList.toggle('wb-hidden', this.openPopover !== 'export');
    this.projectBtn.setAttribute('aria-expanded', String(this.openPopover === 'projects'));
    this.layerBtn.setAttribute('aria-expanded', String(this.openPopover === 'layers'));
    this.exportBtn.setAttribute('aria-expanded', String(this.openPopover === 'export'));
    if (this.openPopover === 'projects') {
      this.renderProjectMenuContent();
      if (!this.standalone) window.setTimeout(() => this.projectSearch.focus(), 10);
    }
  }

  closePopovers(): void {
    if (!this.openPopover) return;
    this.openPopover = null;
    this.projectMenu.classList.add('wb-hidden');
    this.layerMenu.classList.add('wb-hidden');
    this.exportMenu.classList.add('wb-hidden');
    this.projectBtn.setAttribute('aria-expanded', 'false');
    this.layerBtn.setAttribute('aria-expanded', 'false');
    this.exportBtn.setAttribute('aria-expanded', 'false');
  }

  private renderAll(): void {
    this.brandTextEl.textContent = tr('brand');
    this.projectSearch.placeholder = tr('searchProjects');
    this.customPathInput.placeholder = tr('customPathPlaceholder');
    this.customSubmitBtn.textContent = tr('openPath');
    setIconTip(this.projectRefreshBtn, tr('refreshProjects'));

    this.renderProjectTrigger();
    this.renderDocStrip();
    this.renderReloadPill();
    this.renderQuickActions();
    this.renderExportMenu();
    this.renderLangBtn();
    this.renderThemeBtn();
    this.renderCliPill();
    this.renderDrawerBtn();
  }

  private renderProjectTrigger(): void {
    clearEl(this.projectBtn);
    const fIco = el('span', 'wb-btn-ico');
    setSvg(fIco, wbIcon('folder', 14));
    const label = el(
      'span',
      'wb-proj-trigger-name',
      this.activeProject ? this.activeProject.name : tr('selectProject'),
    );
    this.projectBtn.append(fIco, label);
    if (this.activeProject) {
      this.projectBtn.append(
        el('span', `wb-kind-badge wb-kind-${this.activeProject.kind}`, `.${this.activeProject.kind}`),
      );
      this.projectBtn.title = this.activeProject.path || this.activeProject.name;
    } else {
      this.projectBtn.title = tr('selectProject');
    }
    const chev = el('span', 'wb-btn-ico wb-dim');
    setSvg(chev, wbIcon('chevronDown', 13));
    this.projectBtn.append(chev);
  }

  private renderDocStrip(): void {
    const prevScroll = this.docStripEl.scrollLeft;
    clearEl(this.docStripEl);
    for (const doc of this.docs) {
      const pill = el('button', 'wb-doc-pill');
      pill.type = 'button';
      pill.dataset.nodeId = doc.nodeId;
      if (doc.nodeId === this.activeDocId) pill.classList.add('wb-active');
      const shortType =
        doc.docType === 'PCB'
          ? 'PCB'
          : doc.docType.startsWith('SCH')
            ? 'SCH'
            : doc.docType.slice(0, 4);
      const tag = el('span', `wb-doc-tag wb-doc-${shortType.toLowerCase()}`, shortType);
      const title = el('span', 'wb-doc-title', doc.title);
      pill.title = `${doc.title} (${doc.docType})`;
      pill.append(tag, title);
      pill.addEventListener('click', () => this.cb.onOpenDocument(doc.nodeId));
      this.docStripEl.append(pill);
    }
    this.docStripEl.scrollLeft = prevScroll;
    this.updateDocOverflowFade();
  }

  private syncActiveDocPill(): void {
    for (const child of this.docStripEl.children) {
      const btn = child as HTMLElement;
      const isActive = btn.dataset.nodeId === this.activeDocId;
      btn.classList.toggle('wb-active', isActive);
      if (isActive) {
        btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
    this.updateDocOverflowFade();
  }

  private updateDocOverflowFade(): void {
    const elStrip = this.docStripEl;
    const hasOverflow =
      elStrip.scrollWidth > elStrip.clientWidth + 2 &&
      elStrip.scrollLeft + elStrip.clientWidth < elStrip.scrollWidth - 2;
    elStrip.classList.toggle('wb-overflowing', hasOverflow);
  }

  private renderReloadPill(): void {
    this.reloadBannerEl.classList.toggle('wb-hidden', !this.diskChanged);
    clearEl(this.reloadBtn);
    const rIco = el('span', 'wb-btn-ico');
    setSvg(rIco, wbIcon('refresh', 12));
    this.reloadBtn.append(rIco, document.createTextNode(tr('projectUpdated')));
    this.autoRefreshLabel.textContent = tr('autoRefresh');
    this.autoRefreshLabel.parentElement?.setAttribute('title', tr('autoRefreshTip'));
  }

  private renderQuickActions(): void {
    setIconTip(this.layerBtn, tr('layersFilter'));
    setIconTip(this.fitBtn, tr('fitView'));
    setIconTip(this.exportBtn, tr('exportImage'));
    const disabled = !this.activeDocId;
    this.layerBtn.disabled = disabled;
    this.fitBtn.disabled = disabled;
    this.exportBtn.disabled = disabled;
  }

  private renderExportMenu(): void {
    clearEl(this.exportMenu);
    const pngBtn = el('button', 'wb-menu-item', tr('exportPng'));
    pngBtn.type = 'button';
    pngBtn.addEventListener('click', () => {
      this.closePopovers();
      this.cb.onExport('png');
    });
    const svgBtn = el('button', 'wb-menu-item', tr('exportSvg'));
    svgBtn.type = 'button';
    svgBtn.addEventListener('click', () => {
      this.closePopovers();
      this.cb.onExport('svg');
    });
    this.exportMenu.append(pngBtn, svgBtn);
  }

  private renderLangBtn(): void {
    this.langBtn.textContent = getLang() === 'zh' ? 'EN' : '中文';
    setIconTip(this.langBtn, tr('toggleLang'));
  }

  private renderThemeBtn(): void {
    setSvg(this.themeBtn, wbIcon(this.theme === 'dark' ? 'sun' : 'moon', 15));
    setIconTip(this.themeBtn, tr('toggleTheme'));
  }

  private renderCliPill(): void {
    clearEl(this.cliBtn);
    const dot = el('span', 'wb-dot');
    const txt = el('span', 'wb-cli-pill-text');
    if (this.standalone) {
      dot.classList.add('wb-dot-idle');
      txt.textContent = tr('standaloneBadge');
      setIconTip(this.cliBtn, tr('standaloneBadge'));
    } else if (this.cli?.installed) {
      dot.classList.add(this.cli.doctor?.connected ? 'wb-dot-ok' : 'wb-dot-warn');
      const ver = this.cli.version ? `v${this.cli.version}` : 'CLI';
      const modeLabel = trCliMode(this.cli.mode);
      txt.textContent = `${ver} · ${modeLabel}`;
      setIconTip(this.cliBtn, `${this.cli.distribution ?? 'lceda-pro'} ${ver} (${modeLabel})`);
    } else {
      dot.classList.add('wb-dot-idle');
      txt.textContent = tr('cliNotInstalled');
      setIconTip(this.cliBtn, tr('emptyCliMissing'));
    }
    this.cliBtn.append(dot, txt);
  }

  private renderDrawerBtn(): void {
    clearEl(this.drawerBtn);
    this.drawerBtn.classList.toggle('wb-active', this.drawerOpen);
    this.drawerBtn.setAttribute('aria-expanded', String(this.drawerOpen));
    setIconTip(this.drawerBtn, tr('toggleDrawer'));
    const dIco = el('span', 'wb-btn-ico');
    setSvg(dIco, wbIcon('panelRight', 15));
    this.drawerBtn.append(dIco);
    if (this.pendingNotes > 0) {
      this.drawerBtn.append(
        el('span', 'wb-badge-count', String(this.pendingNotes > 99 ? '99+' : this.pendingNotes)),
      );
    }
  }

  private renderProjectMenuContent(): void {
    this.projectHeadEl.classList.toggle('wb-hidden', this.standalone);
    this.projectListEl.classList.toggle('wb-hidden', this.standalone);
    this.customFormEl.classList.toggle('wb-hidden', this.standalone);
    this.localPickerEl.classList.toggle('wb-hidden', !this.standalone);

    if (this.standalone) {
      clearEl(this.localPickerEl);
      const fldBtn = el('button', 'wb-btn wb-btn-primary wb-btn-sm wb-w-full');
      fldBtn.type = 'button';
      const fldIco = el('span', 'wb-btn-ico');
      setSvg(fldIco, wbIcon('folderOpen', 14));
      fldBtn.append(fldIco, document.createTextNode(tr('btnOpenFolder')));
      fldBtn.addEventListener('click', () => {
        this.closePopovers();
        this.cb.onPickLocalFolder();
      });

      const fileBtn = el('button', 'wb-btn wb-btn-secondary wb-btn-sm wb-w-full');
      fileBtn.type = 'button';
      const fileIco = el('span', 'wb-btn-ico');
      setSvg(fileIco, wbIcon('folder', 14));
      fileBtn.append(fileIco, document.createTextNode(tr('btnOpenFiles')));
      fileBtn.addEventListener('click', () => {
        this.closePopovers();
        this.cb.onPickLocalFiles();
      });
      this.localPickerEl.append(fldBtn, fileBtn);
      return;
    }
    this.renderProjectList();
  }

  private renderProjectList(): void {
    clearEl(this.projectListEl);
    const q = this.projectSearch.value.trim().toLowerCase();
    const filtered = q
      ? this.projects.filter(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            p.path.toLowerCase().includes(q) ||
            p.rootLabel.toLowerCase().includes(q),
        )
      : this.projects;

    if (!filtered.length) {
      this.projectListEl.append(el('div', 'wb-pop-empty', tr('projectsEmpty')));
      return;
    }

    const lang = getLang();
    for (const proj of filtered) {
      const row = el('button', 'wb-proj-menu-row');
      row.type = 'button';
      if (this.activeProject?.path === proj.path) row.classList.add('wb-active');
      const top = el('div', 'wb-proj-menu-row-top');
      top.append(
        el('span', 'wb-proj-menu-name', proj.name),
        el('span', `wb-kind-badge wb-kind-${proj.kind}`, `.${proj.kind}`),
      );
      const sub = el(
        'div',
        'wb-proj-menu-sub wb-mono',
        `${proj.rootLabel} · ${proj.fileCount} ${tr('filesUnit')} · ${formatBytes(proj.totalBytes)} · ${formatRelativeTime(proj.updatedAt, lang)}`,
      );
      row.title = proj.path;
      row.append(top, sub);
      row.addEventListener('click', () => {
        this.closePopovers();
        this.cb.onSelectProject(proj.path);
      });
      this.projectListEl.append(row);
    }
  }

  private renderLayersMenu(): void {
    clearEl(this.layerMenu);
    const layers = this.cb.onGetLayers().filter((l) => l.count > 0);
    const prims = this.cb.onGetPrimitives();

    const layerHead = el('div', 'wb-layer-sec-head');
    layerHead.append(el('span', 'wb-sec-label', tr('layersTitle')));
    if (layers.length) {
      const acts = el('div', 'wb-inline-acts');
      const allOn = el('button', 'wb-link-btn', tr('showAll'));
      allOn.type = 'button';
      allOn.addEventListener('click', () => {
        this.cb.onSetLayerVisible(
          layers.map((l) => l.id),
          true,
        );
        this.renderLayersMenu();
      });
      const allOff = el('button', 'wb-link-btn', tr('hideAll'));
      allOff.type = 'button';
      allOff.addEventListener('click', () => {
        this.cb.onSetLayerVisible(
          layers.map((l) => l.id),
          false,
        );
        this.renderLayersMenu();
      });
      acts.append(allOn, allOff);
      layerHead.append(acts);
    }
    this.layerMenu.append(layerHead);

    if (!layers.length) {
      this.layerMenu.append(el('div', 'wb-pop-empty', tr('layersEmpty')));
    } else {
      const list = el('div', 'wb-layer-list');
      for (const layer of layers) {
        const row = el('button', `wb-layer-row ${layer.visible ? 'wb-on' : 'wb-off'}`);
        row.type = 'button';
        const eye = el('span', 'wb-layer-eye');
        setSvg(eye, wbIcon(layer.visible ? 'eye' : 'eyeOff', 13));
        const name = el('span', 'wb-layer-name', layer.name);
        const count = el('span', 'wb-layer-count wb-mono', String(layer.count));
        row.append(eye, name, count);
        row.addEventListener('click', () => {
          this.cb.onSetLayerVisible(layer.id, !layer.visible);
          this.renderLayersMenu();
        });
        list.append(row);
      }
      this.layerMenu.append(list);
    }

    const primHead = el('div', 'wb-layer-sec-head wb-mt-8');
    primHead.append(el('span', 'wb-sec-label', tr('primsTitle')));
    this.layerMenu.append(primHead);

    if (!prims.length) {
      this.layerMenu.append(el('div', 'wb-pop-empty', tr('primsEmpty')));
    } else {
      const wrap = el('div', 'wb-prim-chips');
      for (const prim of prims) {
        const chip = el('button', `wb-chip ${prim.visible ? 'wb-chip-on' : ''}`);
        chip.type = 'button';
        chip.textContent = `${prim.name} (${prim.count})`;
        chip.addEventListener('click', () => {
          this.cb.onSetPrimitiveVisible(prim.kind, !prim.visible);
          this.renderLayersMenu();
        });
        wrap.append(chip);
      }
      this.layerMenu.append(wrap);
    }
  }

  destroy(): void {
    document.removeEventListener('pointerdown', this.boundOutsideClick);
    this.docResizeObserver?.disconnect();
  }
}
