import { gunzipSync } from 'fflate';
import {
  createViewer,
  type Annotation,
  type AnnotationSnapshot,
  type EextViewer,
  type ProjectModel,
  type RenderObject,
} from '../../vendor/easyeda-viewer/src/embed';
import { pickFiles, pickFolder } from '../../vendor/easyeda-viewer/src/ui/dnd';
import { applyDocumentTheme } from '@modelcontextprotocol/ext-apps';
import { EmptyStateView } from './components/empty-state';
import { InspectorDrawer } from './components/inspector-drawer';
import { ToastManager } from './components/toast';
import { TopbarView, type DocTabItem } from './components/topbar';
import { detectInitialLang, getLang, setLang, tr } from './i18n';
import { wbIcon } from './icons';
import { McpBridge } from './mcp-bridge';
import { extractSelectionInfo } from './selection';
import './styles.css';
import type {
  CliActionArgs,
  CliLogEntry,
  CliStatus,
  EditableAttrKey,
  HostCapabilitiesSummary,
  OpenWorkbenchPayload,
  PackedProjectV1,
  ProjectEntry,
  ProjectKind,
  SaveState,
  SelectionInfo,
  WorkbenchLang,
  WorkbenchTheme,
} from './types';
import {
  base64ToBytes,
  bytesToBase64,
  clearEl,
  concatBytes,
  debounce,
  el,
  formatBytes,
  makeFileWithRelativePath,
  sanitizeFileName,
  setSvg,
} from './utils';

const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;
const POLL_BASE_MS = 4000;
const POLL_MAX_MS = 30_000;

interface ActiveProjectState {
  projectId: string;
  name: string;
  path: string;
  kind: ProjectKind;
  fingerprint: string;
  updatedAt: string;
}

interface ViewerShellInternals {
  curNode?: { id?: string; title?: string; docType?: string } | null;
  camera?: { scale: number; tx: number; ty: number };
}

function getViewerInternals(): ViewerShellInternals | null {
  const win = window as unknown as { __ev?: { shell?: ViewerShellInternals } };
  return win.__ev?.shell ?? null;
}

function mapModelFormatToKind(fmt?: ProjectModel['format']): ProjectKind {
  if (fmt === 'eprj3' || fmt === 'epro2' || fmt === 'elibz2') return fmt;
  return 'esch2';
}

function isValidAnnotationItem(item: unknown): item is Annotation {
  if (!item || typeof item !== 'object') return false;
  const a = item as Record<string, unknown>;
  if (typeof a.id !== 'string' || !a.id.trim()) return false;
  if (typeof a.documentId !== 'string' || !a.documentId.trim()) return false;
  if (a.type !== 'text' && a.type !== 'rectangle' && a.type !== 'circle') return false;
  if (typeof a.text !== 'string' || !a.text.trim()) return false;
  if (a.status !== 'pending' && a.status !== 'resolved') return false;
  const geom = a.geometry as Record<string, unknown> | undefined;
  if (!geom || typeof geom !== 'object') return false;
  if (typeof geom.x !== 'number' || !Number.isFinite(geom.x)) return false;
  if (typeof geom.y !== 'number' || !Number.isFinite(geom.y)) return false;
  if (a.type !== 'text') {
    if (typeof geom.width !== 'number' || !Number.isFinite(geom.width) || geom.width <= 0) return false;
    if (typeof geom.height !== 'number' || !Number.isFinite(geom.height) || geom.height <= 0) return false;
    if (a.type === 'circle' && Math.abs(geom.width - geom.height) > 1e-6) return false;
  }
  const creator = a.creator as Record<string, unknown> | undefined;
  if (!creator || typeof creator.id !== 'string' || typeof creator.name !== 'string') return false;
  if (!Array.isArray(a.replies)) return false;
  return true;
}

class WorkbenchApp {
  private root: HTMLElement;
  private shellEl: HTMLElement;
  private workspaceEl: HTMLElement;
  private stageEl: HTMLElement;
  private viewerHost: HTMLElement;
  private noticeBar: HTMLElement;
  private noticeTextEl: HTMLElement;
  private noticeCloseBtn: HTMLButtonElement;
  private loadOverlay: HTMLElement;
  private loadTitleEl: HTMLElement;
  private loadFillEl: HTMLElement;
  private loadMetaTextEl: HTMLElement;
  private loadPctEl: HTMLElement;
  private loadCancelBtn: HTMLButtonElement;
  private drawerBackdrop: HTMLElement;

  private viewer: EextViewer;
  private bridge: McpBridge;
  private topbar: TopbarView;
  private drawer: InspectorDrawer;
  private emptyState: EmptyStateView;
  private toasts: ToastManager;

  private theme: WorkbenchTheme;
  private hostTheme: WorkbenchTheme | null = null;
  private lang: WorkbenchLang;
  private userOverrodeLang = false;
  private drawerOpen = false;
  private hasAutoOpenedDrawer = false;
  private lastWindowWidth = window.innerWidth;

  private projects: ProjectEntry[] = [];
  private cli: CliStatus | null = null;
  private hostCaps: HostCapabilitiesSummary = {
    connected: false,
    canSendMessage: false,
    canUpdateContext: false,
    canCallTools: false,
  };

  private activeProject: ActiveProjectState | null = null;
  private localProjectInfo: { name: string; kind: ProjectKind } | null = null;
  private docs: DocTabItem[] = [];
  private activeDocId: string | null = null;
  private selection: SelectionInfo | null = null;
  private snapshot: AnnotationSnapshot | null = null;
  private saveState: SaveState = 'idle';
  private diskChanged = false;
  private autoRefresh = false;
  private cliBusyAction: string | null = null;
  private cliLogs: CliLogEntry[] = [];

  private loadSeq = 0;
  private loading = false;
  private viewerLoadLock: Promise<void> = Promise.resolve();
  private suppressAnnotationSave = false;
  private suppressSelectionSave = false;
  private saveChain: Promise<void> = Promise.resolve();
  private pendingSnapshotToSave: AnnotationSnapshot | null = null;

  private pollTimer: number | null = null;
  private pollInFlight = false;
  private pollDelayMs = POLL_BASE_MS;
  private offAnnotations: (() => void) | null = null;
  private destroyed = false;

  private debouncedSaveAnnotations = debounce((snap: AnnotationSnapshot) => {
    this.enqueueAnnotationSave(snap);
  }, 450);

  private debouncedSaveSelection = debounce((sel: SelectionInfo | null) => {
    void this.persistSelection(sel);
  }, 240);

  private boundUnload: () => void;
  private boundKeydown: (e: KeyboardEvent) => void;
  private boundResize: () => void;
  private boundViewerClick: (e: MouseEvent) => void;

  constructor(root: HTMLElement) {
    this.root = root;
    this.theme = window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    this.lang = detectInitialLang();
    // Always start with drawer closed so welcome screen is never blocked (#16 #2).
    this.drawerOpen = false;

    setLang(this.lang);
    applyDocumentTheme(this.theme);

    this.shellEl = el('div', 'wb-shell');
    this.workspaceEl = el('div', 'wb-workspace');
    this.stageEl = el('div', 'wb-stage');

    // Dismissible notice banner
    this.noticeBar = el('div', 'wb-notice-bar wb-hidden');
    this.noticeTextEl = el('span', 'wb-notice-text');
    this.noticeCloseBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-icon wb-btn-xs');
    this.noticeCloseBtn.type = 'button';
    this.noticeCloseBtn.title = tr('dismiss');
    this.noticeCloseBtn.setAttribute('aria-label', tr('dismiss'));
    setSvg(this.noticeCloseBtn, wbIcon('x', 13));
    this.noticeCloseBtn.addEventListener('click', () => this.noticeBar.classList.add('wb-hidden'));
    this.noticeBar.append(this.noticeTextEl, this.noticeCloseBtn);

    // Viewer host
    this.viewerHost = el('div', 'wb-viewer-host');

    // Smooth chunked loading overlay with Cancel action (#16 #13)
    this.loadOverlay = el('div', 'wb-load-overlay wb-hidden');
    const loadCard = el('div', 'wb-load-card');
    const loadHead = el('div', 'wb-load-head');
    this.loadTitleEl = el('div', 'wb-load-title');
    this.loadCancelBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-xs', tr('loadingCancel'));
    this.loadCancelBtn.type = 'button';
    this.loadCancelBtn.addEventListener('click', () => {
      ++this.loadSeq;
      this.loading = false;
      this.hideLoading();
    });
    loadHead.append(this.loadTitleEl, this.loadCancelBtn);

    const loadTrack = el('div', 'wb-load-track');
    this.loadFillEl = el('div', 'wb-load-fill');
    loadTrack.append(this.loadFillEl);
    const loadMeta = el('div', 'wb-load-meta');
    this.loadMetaTextEl = el('span');
    this.loadPctEl = el('span', 'wb-mono', '0%');
    loadMeta.append(this.loadMetaTextEl, this.loadPctEl);
    loadCard.append(loadHead, loadTrack, loadMeta);
    this.loadOverlay.append(loadCard);

    this.toasts = new ToastManager(this.shellEl);

    // Topbar
    this.topbar = new TopbarView({
      onSelectProject: (path) => void this.openProject(path),
      onRefreshProjects: () => void this.refreshProjects(true),
      onPickLocalFiles: () => void this.handlePickLocalFiles(),
      onPickLocalFolder: () => void this.handlePickLocalFolder(),
      onOpenDocument: (nodeId) => void this.openDocument(nodeId),
      onReloadChanged: () => void this.reloadActiveProject(false),
      onToggleAutoRefresh: (enabled) => {
        this.autoRefresh = enabled;
        if (enabled && this.diskChanged) void this.reloadActiveProject(true);
      },
      onExport: (format) => void this.exportActiveCanvas(format),
      onToggleLang: () => this.toggleLang(),
      onToggleTheme: () => this.toggleThemeManual(),
      onToggleDrawer: () => this.setDrawerOpen(!this.drawerOpen),
      onOpenCliTab: () => {
        this.setDrawerOpen(true);
        this.drawer.setTab('cli');
      },
      onGetLayers: () => this.viewer.listLayers(),
      onSetLayerVisible: (id, visible) => this.viewer.setLayerVisible(id, visible),
      onGetPrimitives: () => this.viewer.listPrimitives(),
      onSetPrimitiveVisible: (kind, visible) =>
        this.viewer.setPrimitiveVisible(
          kind as Parameters<EextViewer['setPrimitiveVisible']>[0],
          visible,
        ),
    });

    // Empty state overlay
    this.emptyState = new EmptyStateView({
      onOpenProject: (path) => void this.openProject(path),
      onRefreshProjects: () => void this.refreshProjects(true),
      onPickLocalFiles: () => void this.handlePickLocalFiles(),
      onPickLocalFolder: () => void this.handlePickLocalFolder(),
    });

    // Inspector Drawer
    this.drawer = new InspectorDrawer({
      onJumpDesignators: (list) => void this.jumpToDesignators(list),
      onQuickEditAttr: (des, key, val) => void this.quickEditAttribute(des, key, val),
      onQuickEditMissingDes: () => this.toasts.show(tr('quickEditNeedDes'), 'warn'),
      onAttachSelectionContext: (sel, note) => void this.attachSelectionToContext(sel, note),
      onAskAiModifySelection: (sel, note) => void this.askAiToModifySelection(sel, note),
      onFocusAnnotation: (id) => void this.focusAnnotation(id),
      onToggleAnnotationStatus: (id, status) => this.toggleAnnotationStatus(id, status),
      onDeleteAnnotation: (id) => this.deleteAnnotation(id),
      onReplyAnnotation: (id, text) => this.replyAnnotation(id, text),
      onQuickAddAnnotation: (text) => this.quickAddAnnotation(text),
      onRetrySaveAnnotations: () => {
        if (this.pendingSnapshotToSave) {
          this.enqueueAnnotationSave(this.pendingSnapshotToSave);
        } else if (this.snapshot) {
          this.enqueueAnnotationSave(this.snapshot);
        }
      },
      onSendPendingAnnotationsToAi: () => void this.sendPendingAnnotationsToAi(),
      onAttachAnnotationsContext: () => void this.attachAnnotationsToContext(),
      onRunCliAction: (args) => void this.runCliAction(args),
      onRefreshCliStatus: () => void this.refreshCliStatus(),
      onCopySuccess: () => this.toasts.show(tr('selCopied'), 'success', 1800),
      onCloseDrawer: () => this.setDrawerOpen(false),
    });

    this.drawerBackdrop = el('div', 'wb-drawer-backdrop');
    this.drawerBackdrop.addEventListener('click', () => this.setDrawerOpen(false));

    this.stageEl.append(this.noticeBar, this.viewerHost, this.emptyState.element, this.loadOverlay);
    this.setEmptyStateVisible(true);
    this.workspaceEl.append(this.stageEl, this.drawerBackdrop, this.drawer.element);
    this.shellEl.append(this.topbar.element, this.workspaceEl);
    clearEl(this.root);
    this.root.append(this.shellEl);

    // Mount easyeda-viewer cleanly; keep floating left tree collapsed on side-pane widths (< 960px)
    // so PCB/schematic canvas opens unobstructed edge-to-edge.
    this.viewer = createViewer(this.viewerHost, {
      theme: this.theme,
      lang: this.lang,
      chrome: {
        logo: false,
        open: false,
        toolbar: true,
        left: window.innerWidth >= 960,
        right: false,
        status: true,
        annotations: true,
        annotationToolbar: true,
        annotationPanel: true,
        components: true,
      },
      onSelect: (obj) => this.handleCanvasSelect(obj),
      onLoaded: (model) => this.handleViewerLoaded(model),
      onError: (err) => {
        this.toasts.show(err.message || tr('errorGeneric'), 'error', 4600);
      },
    });

    // Keep activeDocId synced when user switches docs from the viewer's left tree (#19 #12).
    this.boundViewerClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.ev-tree-row.ev-openable')) {
        window.setTimeout(() => this.syncDocsFromViewer(), 60);
      }
    };
    this.viewerHost.addEventListener('click', this.boundViewerClick);

    // Subscribe to annotation changes (ignore 'import' and programmatic load suppression).
    this.offAnnotations = this.viewer.annotations.onChange((event) => {
      this.snapshot = event.data;
      this.syncUi();
      if (this.suppressAnnotationSave || event.reason === 'import') return;
      if (!this.activeProject || !this.bridge.isConnected()) return;
      this.saveState = 'saving';
      this.syncUi();
      this.debouncedSaveAnnotations.run(event.data);
    });

    // Bridge lifecycle (handlers registered BEFORE connect(), with early-event buffering).
    this.bridge = new McpBridge({
      onWorkbenchEvent: (payload, eventName) => void this.handleWorkbenchEvent(payload, eventName),
      onToolInput: () => {
        // Wait for authoritative toolresult structuredContent.
      },
      onToolCancelled: (reason) => {
        this.hideLoading();
        if (reason) this.toasts.show(reason, 'warn');
      },
      onHostTheme: (theme) => {
        this.hostTheme = theme;
        document.documentElement.removeAttribute('data-theme-override');
        this.applyTheme(theme);
      },
      onHostLocale: (locale) => {
        if (this.userOverrodeLang) return;
        const detected = detectInitialLang(locale);
        if (detected !== this.lang) {
          this.applyLang(detected);
        }
      },
      onCapabilities: (caps) => {
        this.hostCaps = caps;
        this.syncUi();
      },
      onTeardown: async () => {
        this.debouncedSaveAnnotations.flush();
        this.debouncedSaveSelection.flush();
        await this.saveChain;
        this.destroy();
      },
    });

    this.boundUnload = () => {
      this.debouncedSaveAnnotations.flush();
      this.debouncedSaveSelection.flush();
      this.stopPolling();
    };
    this.boundKeydown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (this.topbar.hasOpenPopover()) {
        this.topbar.closePopovers();
        return;
      }
      if (window.innerWidth <= 920 && this.drawerOpen && !e.defaultPrevented) {
        this.setDrawerOpen(false);
      }
    };
    this.boundResize = () => {
      const nextW = window.innerWidth;
      if (this.lastWindowWidth > 920 && nextW <= 920 && this.drawerOpen) {
        this.setDrawerOpen(false);
      }
      this.lastWindowWidth = nextW;
    };
    window.addEventListener('beforeunload', this.boundUnload);
    window.addEventListener('keydown', this.boundKeydown);
    window.addEventListener('resize', this.boundResize);

    this.applyDrawerVisibility();
    this.syncUi();
    void this.init();
  }

  private async init(): Promise<void> {
    const caps = await this.bridge.connect();
    this.hostCaps = caps;
    this.syncUi();
    if (caps.connected) {
      this.scheduleNextPoll();
      if (!this.projects.length) {
        void this.refreshProjects(false);
      }
    }
  }

  private runSerializedViewerLoad<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.viewerLoadLock.then(fn, fn);
    this.viewerLoadLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private hasOpenAnnotationDraft(): boolean {
    return Boolean(this.viewerHost.querySelector('.ann-editor:not([hidden])'));
  }

  private dismissOpenAnnotationDraft(): void {
    if (!this.hasOpenAnnotationDraft()) return;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  }

  private maybeAutoOpenDrawerOnFirstProject(): void {
    if (this.hasAutoOpenedDrawer) return;
    this.hasAutoOpenedDrawer = true;
    if (window.innerWidth > 920 && !this.drawerOpen) {
      this.setDrawerOpen(true);
    }
  }

  private setEmptyStateVisible(visible: boolean): void {
    this.emptyState.setVisible(visible);
    this.stageEl.classList.toggle('wb-empty-active', visible);
  }

  private handleViewerLoaded(model: ProjectModel): void {
    // Direct drag-and-drop / local viewer load (not triggered by MCP openProject).
    if (!this.loading) {
      this.debouncedSaveAnnotations.cancel();
      this.debouncedSaveSelection.cancel();
      this.activeProject = null;
      this.localProjectInfo = {
        name: model?.name || tr('rootLocal'),
        kind: mapModelFormatToKind(model?.format),
      };
      this.diskChanged = false;
      this.saveState = 'idle';
      this.snapshot = this.viewer.annotations.exportAnnotations();
      this.setEmptyStateVisible(false);
      this.maybeAutoOpenDrawerOnFirstProject();
      this.syncDocsFromViewer();
      this.syncUi();
      return;
    }
    this.setEmptyStateVisible(false);
    this.syncDocsFromViewer();
  }

  private async handlePickLocalFiles(): Promise<void> {
    try {
      const files = await pickFiles();
      if (files.length) await this.openLocalFiles(files);
    } catch (err) {
      this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private async handlePickLocalFolder(): Promise<void> {
    try {
      const files = await pickFolder();
      if (files.length) await this.openLocalFiles(files);
    } catch (err) {
      this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private async openLocalFiles(files: File[]): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading = true;
    this.showLoading(tr('loadingUnpack'), 65, `${files.length} ${tr('filesUnit')}`);
    try {
      await this.runSerializedViewerLoad(async () => {
        if (seq !== this.loadSeq) return;
        this.dismissOpenAnnotationDraft();
        this.suppressAnnotationSave = true;
        this.suppressSelectionSave = true;
        try {
          await this.viewer.annotations.loadProject(files, {
            user: { id: 'local-user', name: tr('defaultAuthor') },
          });
        } finally {
          this.suppressAnnotationSave = false;
          this.suppressSelectionSave = false;
          this.debouncedSaveSelection.cancel();
        }
      });
      if (seq !== this.loadSeq) return;
      const model = this.viewer.getModel();
      this.activeProject = null;
      this.localProjectInfo = {
        name: model?.name || files[0]?.name || tr('rootLocal'),
        kind: mapModelFormatToKind(model?.format),
      };
      this.diskChanged = false;
      this.selection = null;
      this.snapshot = this.viewer.annotations.exportAnnotations();
      this.saveState = 'idle';
      this.setEmptyStateVisible(false);
      this.maybeAutoOpenDrawerOnFirstProject();
      this.syncDocsFromViewer();
      this.syncUi();
    } catch (err) {
      if (seq === this.loadSeq) {
        this.toasts.show(`${tr('loadFailed')}${String((err as Error).message || err)}`, 'error', 4800);
      }
    } finally {
      if (seq === this.loadSeq) {
        this.loading = false;
        this.hideLoading();
      }
    }
  }

  private async handleWorkbenchEvent(payload: OpenWorkbenchPayload, eventName: string): Promise<void> {
    if (Array.isArray(payload.projects)) this.projects = payload.projects;
    if (payload.cli) this.cli = payload.cli;
    this.syncUi();

    if (payload.notice) {
      this.showNotice(payload.notice);
    }

    const targetPath = payload.activeProjectPath;
    if (!targetPath) return;

    const sameProject =
      this.activeProject &&
      this.activeProject.path.replace(/\\/g, '/').toLowerCase() ===
        targetPath.replace(/\\/g, '/').toLowerCase();

    const shouldReload = !sameProject || payload.reload === true;
    const highlight = Array.isArray(payload.highlightDesignators) ? payload.highlightDesignators : [];

    if (shouldReload) {
      await this.openProject(targetPath, {
        preferredDocType: payload.docType ?? undefined,
        highlightDesignators: highlight,
        silentReload: eventName === 'focus_components' && Boolean(sameProject),
      });
    } else {
      if (payload.docType) {
        await this.openDocByType(payload.docType);
      }
      if (highlight.length) {
        await this.jumpToDesignators(highlight, true);
      }
    }
  }

  private async refreshProjects(showToast = false): Promise<void> {
    if (!this.bridge.isConnected()) return;
    try {
      const res = await this.bridge.listProjects(undefined, showToast);
      this.projects = res.projects;
      this.cli = res.cli;
      this.syncUi();
    } catch (err) {
      if (showToast) this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private async refreshCliStatus(): Promise<void> {
    if (!this.bridge.isConnected()) return;
    try {
      const res = await this.bridge.cliStatus();
      this.cli = res.cli;
      this.syncUi();
    } catch (err) {
      this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private async openProject(
    projectPath: string,
    opts: {
      preferredDocType?: string;
      preferredDocTitle?: string;
      highlightDesignators?: string[];
      silentReload?: boolean;
      isAutoRefresh?: boolean;
    } = {},
  ): Promise<void> {
    const cleanPath = projectPath.trim();
    if (!cleanPath) {
      this.toasts.show(tr('openPathError'), 'warn');
      return;
    }
    if (!this.bridge.isConnected()) {
      this.toasts.show(tr('emptyDropHint'), 'info');
      return;
    }

    // Defer background autoRefresh if user has an open annotation draft (#19 #7).
    if (opts.isAutoRefresh && this.hasOpenAnnotationDraft()) {
      this.diskChanged = true;
      this.syncUi();
      this.toasts.show(tr('annDraftDefer'), 'info', 2500);
      return;
    }

    const seq = ++this.loadSeq;
    this.loading = true;
    this.diskChanged = false;
    this.pollDelayMs = POLL_BASE_MS;

    // Flush pending annotations & cancel stale selection saves BEFORE fetching metadata (#19 #7).
    this.debouncedSaveAnnotations.flush();
    this.debouncedSaveSelection.cancel();
    await this.saveChain;
    if (seq !== this.loadSeq) return;
    const unsavedSnap =
      this.saveState === 'error' && this.pendingSnapshotToSave ? this.pendingSnapshotToSave : null;

    this.showLoading(tr('loadingMeta'), 6, cleanPath);

    try {
      const meta = await this.bridge.loadProjectMeta(cleanPath);
      if (seq !== this.loadSeq) return;

      const totalChunks = Math.max(1, meta.totalChunks);
      const chunks: Uint8Array[] = [];
      let receivedBytes = 0;

      for (let i = 0; i < totalChunks; i++) {
        const pct = Math.min(82, 10 + Math.round((i / totalChunks) * 72));
        this.showLoading(
          `${tr('loadingChunks')} (${i + 1}/${totalChunks})`,
          pct,
          `${formatBytes(receivedBytes)} / ${formatBytes(meta.totalCompressedBytes)}`,
        );
        const chunkRes = await this.bridge.loadProjectChunk(meta.loadId, i);
        if (seq !== this.loadSeq) return;
        const decoded = base64ToBytes(chunkRes.dataBase64);
        receivedBytes += decoded.byteLength;
        chunks.push(decoded);
      }

      this.showLoading(tr('loadingUnpack'), 88, `${meta.fileCount} ${tr('filesUnit')}`);
      // Double-rAF guarantees browser paints the 88% progress bar before synchronous gunzipSync (#16 #13).
      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())),
      );
      if (seq !== this.loadSeq) return;

      const compressed = concatBytes(chunks);
      const rawJsonBytes = gunzipSync(compressed);
      if (rawJsonBytes.byteLength > MAX_UNPACKED_BYTES) {
        throw new Error(tr('loadTooLarge'));
      }
      const rawText = new TextDecoder().decode(rawJsonBytes);
      const packed = JSON.parse(rawText) as PackedProjectV1;

      if (packed.format !== 'lceda-pack-v1' || !Array.isArray(packed.entries)) {
        throw new Error(`Unsupported packed format: ${String((packed as { format?: unknown }).format)}`);
      }

      const files = packed.entries.map((entry) =>
        makeFileWithRelativePath(base64ToBytes(entry.base64), entry.path),
      );

      this.showLoading(tr('loadingUnpack'), 95, meta.projectName);

      // Serialize viewer.annotations.loadProject to eliminate annBusy races (#19 #7).
      let loadedInThisSeq = false;
      await this.runSerializedViewerLoad(async () => {
        if (seq !== this.loadSeq) return;
        this.dismissOpenAnnotationDraft();
        this.suppressAnnotationSave = true;
        this.suppressSelectionSave = true;
        try {
          await this.viewer.annotations.loadProject(files, {
            projectId: meta.projectId,
            revision: '',
            user: { id: 'local-user', name: tr('defaultAuthor') },
          });
          if (seq !== this.loadSeq) return;

          loadedInThisSeq = true;
          this.localProjectInfo = null;
          this.activeProject = {
            projectId: meta.projectId,
            name: meta.projectName,
            path: meta.projectPath,
            kind: meta.kind,
            fingerprint: meta.fingerprint,
            updatedAt: meta.updatedAt,
          };

          const sourceSnap =
            unsavedSnap && unsavedSnap.projectId === meta.projectId
              ? unsavedSnap
              : meta.annotations;
          this.restoreAnnotationsResilient(sourceSnap);
          this.snapshot = this.viewer.annotations.exportAnnotations();
          this.saveState =
            unsavedSnap && unsavedSnap.projectId === meta.projectId
              ? 'error'
              : this.snapshot.annotations.length > 0
                ? 'saved'
                : 'idle';

          this.setEmptyStateVisible(false);
          this.syncDocsFromViewer();

          if (opts.preferredDocTitle || opts.preferredDocType) {
            await this.openPreferredDoc(opts.preferredDocTitle, opts.preferredDocType);
          }
        } finally {
          this.suppressAnnotationSave = false;
          this.suppressSelectionSave = false;
          this.debouncedSaveSelection.cancel();
        }
      });

      if (!loadedInThisSeq || seq !== this.loadSeq) return;

      this.maybeAutoOpenDrawerOnFirstProject();

      const toHighlight = opts.highlightDesignators?.length ? opts.highlightDesignators : [];
      if (toHighlight.length) {
        await this.jumpToDesignators(toHighlight, true);
      } else if (meta.selection && !opts.silentReload) {
        this.selection = meta.selection;
      } else {
        this.selection = null;
      }

      if (!this.projects.some((p) => p.path === meta.projectPath)) {
        void this.refreshProjects(false);
      }

      if (opts.silentReload) {
        this.toasts.show(tr('reloadedNotice'), 'success', 2200);
      }
      this.syncUi();
      this.scheduleNextPoll();
    } catch (err) {
      if (seq === this.loadSeq) {
        this.toasts.show(`${tr('loadFailed')}${String((err as Error).message || err)}`, 'error', 5200);
      }
    } finally {
      if (seq === this.loadSeq) {
        this.loading = false;
        this.hideLoading();
      }
    }
  }

  private restoreAnnotationsResilient(source: AnnotationSnapshot | null): void {
    if (!source || !Array.isArray(source.annotations) || source.annotations.length === 0) return;
    const ctx = this.viewer.annotations.getContext();
    if (!ctx.documents.length) return;

    const byId = new Map(ctx.documents.map((d) => [d.id, d]));
    const byGroupTitle = new Map<string, (typeof ctx.documents)[number] | null>();
    for (const d of ctx.documents) {
      const key = `${d.group}\0${d.title}`;
      byGroupTitle.set(key, byGroupTitle.has(key) ? null : d);
    }
    const origDocsById = new Map(
      (Array.isArray(source.documents) ? source.documents : []).map((d) => [d.id, d]),
    );

    const normalized: Annotation[] = [];
    for (const raw of source.annotations) {
      if (!isValidAnnotationItem(raw)) continue;
      let targetDoc = byId.get(raw.documentId);
      if (!targetDoc) {
        const orig = origDocsById.get(raw.documentId);
        if (orig) {
          targetDoc = byGroupTitle.get(`${orig.group}\0${orig.title}`) ?? undefined;
        }
      }
      if (!targetDoc) continue;
      normalized.push({
        ...raw,
        documentId: targetDoc.id,
        group: targetDoc.group,
      });
    }
    if (!normalized.length) return;

    try {
      this.viewer.annotations.importAnnotations({
        schemaVersion: 1,
        projectId: ctx.projectId,
        revision: ctx.revision,
        documents: ctx.documents,
        annotations: normalized,
      });
      return;
    } catch {
      // Fallback: filter out any single bad item so valid notes still load (#19 #13).
    }

    const accepted: Annotation[] = [];
    for (const item of normalized) {
      try {
        this.viewer.annotations.importAnnotations({
          schemaVersion: 1,
          projectId: ctx.projectId,
          revision: ctx.revision,
          documents: ctx.documents,
          annotations: [...accepted, item],
        });
        accepted.push(item);
      } catch {
        // Skip invalid legacy item.
      }
    }
  }

  private async reloadActiveProject(isAutoRefresh = false): Promise<void> {
    if (!this.activeProject) return;
    const activeDoc = this.docs.find((d) => d.nodeId === this.activeDocId);
    const keepDesignator = this.selection?.designator ? [this.selection.designator] : [];
    await this.openProject(this.activeProject.path, {
      preferredDocTitle: activeDoc?.title,
      preferredDocType: activeDoc?.docType,
      highlightDesignators: keepDesignator,
      silentReload: true,
      isAutoRefresh,
    });
  }

  private syncDocsFromViewer(): void {
    this.docs = this.viewer.listDocuments();
    const curNodeId = getViewerInternals()?.curNode?.id ?? null;
    const curAnnDocId = this.viewer.annotations.getContext().currentDocument?.nodeId ?? null;
    const detected = curNodeId ?? curAnnDocId;
    if (detected && this.docs.some((d) => d.nodeId === detected)) {
      this.activeDocId = detected;
    } else if (!this.activeDocId || !this.docs.some((d) => d.nodeId === this.activeDocId)) {
      this.activeDocId = this.docs[0]?.nodeId ?? null;
    }
    this.syncUi();
  }

  private async openDocument(nodeId: string): Promise<void> {
    try {
      await this.viewer.annotations.open(nodeId);
      this.activeDocId = nodeId;
      this.syncUi();
    } catch {
      const ok = this.viewer.open(nodeId);
      if (ok) {
        this.activeDocId = nodeId;
        this.syncUi();
      }
    }
  }

  private async openDocByType(docType: string): Promise<void> {
    const target = docType.toUpperCase();
    const match = this.docs.find(
      (d) =>
        d.docType.toUpperCase() === target ||
        (target === 'SCH' && d.docType.toUpperCase().startsWith('SCH')),
    );
    if (match && match.nodeId !== this.activeDocId) {
      await this.openDocument(match.nodeId);
    }
  }

  private async openPreferredDoc(title?: string, docType?: string): Promise<void> {
    let match: DocTabItem | undefined;
    if (title && docType) {
      match = this.docs.find((d) => d.title === title && d.docType === docType);
    }
    if (!match && title) {
      match = this.docs.find((d) => d.title === title);
    }
    if (!match && docType) {
      const target = docType.toUpperCase();
      match = this.docs.find(
        (d) =>
          d.docType.toUpperCase() === target ||
          (target === 'SCH' && d.docType.toUpperCase().startsWith('SCH')),
      );
    }
    if (match && match.nodeId !== this.activeDocId) {
      await this.openDocument(match.nodeId);
    }
  }

  private handleCanvasSelect(obj: RenderObject | null): void {
    const curNodeId = getViewerInternals()?.curNode?.id ?? null;
    const docCtx = this.viewer.annotations.getContext().currentDocument;
    const resolvedDocId = curNodeId ?? docCtx?.nodeId ?? this.activeDocId;
    if (resolvedDocId && resolvedDocId !== this.activeDocId && this.docs.some((d) => d.nodeId === resolvedDocId)) {
      this.activeDocId = resolvedDocId;
    }
    const activeDoc = this.docs.find((d) => d.nodeId === this.activeDocId);
    const sel = extractSelectionInfo(obj, {
      documentId: docCtx?.id ?? null,
      documentTitle: docCtx?.title ?? activeDoc?.title ?? null,
      docType: activeDoc?.docType ?? null,
    });
    this.selection = sel;
    this.syncUi();
    if (!this.suppressSelectionSave && this.activeProject && this.bridge.isConnected()) {
      this.debouncedSaveSelection.run(sel);
    }
  }

  private async persistSelection(sel: SelectionInfo | null): Promise<void> {
    if (!this.activeProject || !this.bridge.isConnected()) return;
    try {
      await this.bridge.saveSelection(this.activeProject.projectId, this.activeProject.path, sel);
    } catch {
      // Non-fatal background sync.
    }
  }

  private enqueueAnnotationSave(snap: AnnotationSnapshot): void {
    if (!this.activeProject || !this.bridge.isConnected()) return;
    const { projectId, path } = this.activeProject;
    this.pendingSnapshotToSave = snap;
    this.saveState = 'saving';
    this.syncUi();

    this.saveChain = this.saveChain
      .then(async () => {
        const latest = this.pendingSnapshotToSave;
        if (!latest) return;
        this.pendingSnapshotToSave = null;
        await this.bridge.saveAnnotations(projectId, path, latest);
        if (!this.pendingSnapshotToSave) {
          this.saveState = 'saved';
          this.syncUi();
        }
      })
      .catch(() => {
        this.pendingSnapshotToSave = snap;
        this.saveState = 'error';
        this.syncUi();
      });
  }

  private async jumpToDesignators(list: string[], fromPush = false): Promise<void> {
    try {
      const hits = await this.viewer.selectByDesignators(list);
      this.syncDocsFromViewer();
      if (hits > 0) {
        this.toasts.show(
          fromPush ? `${tr('focusHighlight')}${list.join(', ')}` : `${tr('jumpHit')}${hits}`,
          'success',
          2200,
        );
      } else {
        this.toasts.show(
          `${fromPush ? tr('focusNotFound') : tr('jumpNotFound')}${list.join(', ')}`,
          'warn',
          3200,
        );
      }
    } catch (err) {
      this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private async quickEditAttribute(
    designator: string,
    attrKey: EditableAttrKey,
    attrValue: string,
  ): Promise<void> {
    if (!this.activeProject) {
      this.toasts.show(tr('cliNeedProject'), 'warn');
      return;
    }
    const activeDoc = this.docs.find((d) => d.nodeId === this.activeDocId);
    const docType: 'SCH' | 'PCB' = activeDoc?.docType === 'PCB' ? 'PCB' : 'SCH';
    await this.runCliAction({
      action: 'update_component_attr',
      projectPath: this.activeProject.path,
      docType,
      designator,
      attrKey,
      attrValue,
    });
  }

  private async runCliAction(rawArgs: CliActionArgs): Promise<void> {
    if (!this.bridge.isConnected()) return;
    if (rawArgs.action !== 'switch_mode' && !this.activeProject) {
      this.toasts.show(tr('cliNeedProject'), 'warn');
      return;
    }
    const activeDoc = this.docs.find((d) => d.nodeId === this.activeDocId);
    const activeIsPcb = activeDoc?.docType === 'PCB';
    const inferredDocType: 'SCH' | 'PCB' | undefined =
      rawArgs.docType ??
      (rawArgs.action === 'export_bom' || rawArgs.action === 'export_netlist'
        ? activeIsPcb
          ? 'PCB'
          : 'SCH'
        : undefined);

    const args: CliActionArgs = {
      ...rawArgs,
      docType: inferredDocType,
      projectPath:
        rawArgs.projectPath ??
        (rawArgs.action !== 'switch_mode' ? this.activeProject?.path : undefined),
      filePath:
        rawArgs.action === 'validate_file'
          ? (rawArgs.filePath ?? this.activeProject?.path)
          : rawArgs.filePath,
    };
    const busyKey = args.action === 'drc' ? `drc:${args.docType ?? 'PCB'}` : args.action;
    this.cliBusyAction = busyKey;
    this.syncUi();

    try {
      const res = await this.bridge.cliAction(args);
      this.cliLogs = [
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          action: busyKey,
          ok: true,
          summary: res.summary,
          durationMs: res.durationMs,
          artifacts: res.artifacts ?? [],
          timestamp: new Date().toISOString(),
        },
        ...this.cliLogs,
      ].slice(0, 20);

      if (args.action === 'switch_mode') {
        await this.refreshCliStatus();
        this.toasts.show(`${tr('cliSwitchOk')}${args.targetMode}`, 'success');
      } else if (args.action === 'update_component_attr') {
        // Track renamed designator before reload so the new designator is highlighted (#19 #10).
        if (args.attrKey === 'Designator' && args.attrValue && this.selection) {
          this.selection = { ...this.selection, designator: args.attrValue };
        }
        this.toasts.show(
          activeIsPcb ? tr('quickEditPcbHint') : tr('quickEditOk'),
          'success',
          activeIsPcb ? 4500 : 2800,
        );
        await this.reloadActiveProject(false);
      } else {
        this.toasts.show(res.summary || `${args.action} OK`, 'success', 3200);
        if (res.fingerprint && this.activeProject && res.fingerprint !== this.activeProject.fingerprint) {
          this.diskChanged = true;
        }
      }
    } catch (err) {
      const msg = String((err as Error).message || err);
      this.cliLogs = [
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          action: busyKey,
          ok: false,
          summary: '',
          durationMs: 0,
          artifacts: [],
          timestamp: new Date().toISOString(),
          errorText: msg,
        },
        ...this.cliLogs,
      ].slice(0, 20);
      this.toasts.show(`${tr('errorGeneric')}${msg}`, 'error', 5000);
    } finally {
      this.cliBusyAction = null;
      this.syncUi();
    }
  }

  private async focusAnnotation(id: string): Promise<void> {
    try {
      await this.viewer.annotations.focusAnnotation(id);
      this.syncDocsFromViewer();
    } catch (err) {
      this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private toggleAnnotationStatus(id: string, status: 'pending' | 'resolved'): void {
    try {
      this.viewer.annotations.updateAnnotation(id, { status });
    } catch (err) {
      this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private deleteAnnotation(id: string): void {
    try {
      this.viewer.annotations.deleteAnnotation(id);
    } catch (err) {
      this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private replyAnnotation(id: string, text: string): void {
    try {
      this.viewer.annotations.addReply(id, text);
    } catch (err) {
      this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private quickAddAnnotation(text: string): void {
    const ctx = this.viewer.annotations.getContext();
    if (!ctx.currentDocument) {
      this.toasts.show(tr('annQuickAddNeedDoc'), 'warn');
      return;
    }

    const docMatchesSelection =
      this.selection &&
      this.selection.bbox &&
      (!this.selection.documentId || this.selection.documentId === ctx.currentDocument.id);

    let geometry = { x: 0, y: 0 };
    if (docMatchesSelection && this.selection?.bbox) {
      geometry = {
        x: Math.round((this.selection.bbox.x + this.selection.bbox.width / 2) * 100) / 100,
        y: Math.round((this.selection.bbox.y + this.selection.bbox.height / 2) * 100) / 100,
      };
    } else {
      // Pin at current viewport center when camera is accessible (#19 #13).
      const cam = getViewerInternals()?.camera;
      const canvasRect = this.viewerHost.querySelector('.ev-canvas')?.getBoundingClientRect();
      if (cam && cam.scale > 0 && canvasRect && canvasRect.width > 0 && canvasRect.height > 0) {
        geometry = {
          x: Math.round(((canvasRect.width / 2 - cam.tx) / cam.scale) * 100) / 100,
          y: Math.round(((canvasRect.height / 2 - cam.ty) / cam.scale) * 100) / 100,
        };
      }
    }

    try {
      this.viewer.annotations.createAnnotation({
        type: 'text',
        documentId: ctx.currentDocument.id,
        geometry,
        text,
      });
    } catch (err) {
      this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private buildSelectionMarkdown(sel: SelectionInfo, note: string): string {
    const lines = [
      `### LCEDA Workbench — Selected Object`,
      `- **Project**: \`${this.activeProject?.path ?? this.localProjectInfo?.name ?? 'local'}\``,
      `- **Document**: ${sel.documentTitle ?? 'unknown'} (${sel.docType ?? 'unknown'})`,
      `- **Kind**: ${sel.kind ?? 'unknown'}`,
    ];
    if (sel.designator) lines.push(`- **Designator**: \`${sel.designator}\``);
    if (sel.value || sel.name) lines.push(`- **Value / Name**: ${sel.value ?? sel.name}`);
    if (sel.footprint) lines.push(`- **Footprint**: ${sel.footprint}`);
    if (sel.net) lines.push(`- **Net**: \`${sel.net}\``);
    if (sel.layer) lines.push(`- **Layer**: ${sel.layer}`);
    if (sel.bbox) {
      lines.push(
        `- **BBox**: x=${sel.bbox.x}, y=${sel.bbox.y}, w=${sel.bbox.width}, h=${sel.bbox.height}`,
      );
    }
    if (note.trim()) {
      lines.push('', `**Request**: ${note.trim()}`);
    }
    return lines.join('\n');
  }

  private buildAnnotationsMarkdown(pendingOnly: boolean): string {
    const snap = this.snapshot ?? this.viewer.annotations.exportAnnotations();
    const docsById = new Map(snap.documents.map((d) => [d.id, d]));
    const items = pendingOnly
      ? snap.annotations.filter((a) => a.status === 'pending')
      : snap.annotations;

    const lines = [
      `### LCEDA Workbench — ${pendingOnly ? 'Pending Annotations' : 'Annotations'} (${items.length})`,
      `- **Project**: \`${this.activeProject?.path ?? snap.projectId}\``,
      `- **Active Document**: ${this.docs.find((d) => d.nodeId === this.activeDocId)?.title ?? 'none'}`,
    ];
    if (this.selection?.designator) {
      lines.push(`- **Selected Component**: \`${this.selection.designator}\``);
    }
    lines.push('');

    items.forEach((a, idx) => {
      const doc = docsById.get(a.documentId);
      const coord = `x=${Math.round(a.geometry.x)}, y=${Math.round(a.geometry.y)}`;
      lines.push(
        `${idx + 1}. **[${a.status.toUpperCase()}] ${doc?.title ?? a.group}** (${a.type}, ${coord}): ${a.text}`,
      );
      for (const rep of a.replies) {
        lines.push(`   - Reply (${rep.creator.name}): ${rep.text}`);
      }
    });
    if (pendingOnly) {
      lines.push('', tr('annPendingPromptFooter'));
    }
    return lines.join('\n');
  }

  private async attachSelectionToContext(sel: SelectionInfo, note: string): Promise<void> {
    if (!this.hostCaps.canUpdateContext) {
      this.toasts.show(tr('aiUnavailable'), 'warn');
      return;
    }
    try {
      const tag = sel.designator || sel.name || sel.kind || 'Selection';
      await this.bridge.updateModelContext(
        this.buildSelectionMarkdown(sel, note),
        `LCEDA · ${tag}`,
      );
      this.toasts.show(tr('aiContextSent'), 'success');
    } catch (err) {
      this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private async askAiToModifySelection(sel: SelectionInfo, note: string): Promise<void> {
    if (!this.hostCaps.canSendMessage) {
      this.toasts.show(tr('aiUnavailable'), 'warn');
      return;
    }
    const prompt = `${this.buildSelectionMarkdown(sel, note)}\n\n${tr('aiModifyPromptFooter')}`;
    try {
      const ok = await this.bridge.sendMessage(prompt);
      if (ok) this.toasts.show(tr('aiMessageSent'), 'success');
    } catch (err) {
      this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private async attachAnnotationsToContext(): Promise<void> {
    if (!this.hostCaps.canUpdateContext) {
      this.toasts.show(tr('aiUnavailable'), 'warn');
      return;
    }
    try {
      const count = (this.snapshot?.annotations ?? []).length;
      await this.bridge.updateModelContext(
        this.buildAnnotationsMarkdown(false),
        `LCEDA · ${count} ${tr('annCtxSuffix')}`,
      );
      this.toasts.show(tr('annContextAttached'), 'success');
    } catch (err) {
      this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private async sendPendingAnnotationsToAi(): Promise<void> {
    if (!this.hostCaps.canSendMessage) {
      this.toasts.show(tr('aiUnavailable'), 'warn');
      return;
    }
    const pending = (this.snapshot?.annotations ?? []).filter((a) => a.status === 'pending');
    if (!pending.length) {
      this.toasts.show(tr('annNoPending'), 'warn');
      return;
    }
    try {
      const ok = await this.bridge.sendMessage(this.buildAnnotationsMarkdown(true));
      if (ok) this.toasts.show(tr('annPackSent'), 'success');
    } catch (err) {
      this.toasts.show(String((err as Error).message || err), 'error');
    }
  }

  private async exportActiveCanvas(format: 'png' | 'svg'): Promise<void> {
    const activeDoc = this.docs.find((d) => d.nodeId === this.activeDocId);
    if (!activeDoc) {
      this.toasts.show(tr('exportNoDoc'), 'warn');
      return;
    }
    try {
      // Cap PNG offscreen dimensions to 4096x4096 to avoid giant-PCB canvas OOM (#19 #12).
      const result = await this.viewer.exportImage(
        format === 'png'
          ? { nodeId: activeDoc.nodeId, format: 'png', width: 4096, height: 4096, pixelRatio: 1 }
          : { nodeId: activeDoc.nodeId, format: 'svg' },
      );
      const baseName = this.activeProject?.name ?? this.localProjectInfo?.name ?? 'lceda';
      const fileName = sanitizeFileName(`${baseName}_${activeDoc.title}`, format);

      if (this.bridge.isConnected() && this.activeProject) {
        const buf = new Uint8Array(await result.blob.arrayBuffer());
        const b64 = bytesToBase64(buf);
        const saved = await this.bridge.exportCanvasImage(
          this.activeProject.path,
          fileName,
          format,
          b64,
        );
        this.toasts.show(`${tr('exportSaved')}${saved.path}`, 'success', 4200);
      } else {
        const url = URL.createObjectURL(result.blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        this.toasts.show(tr('exportDownloaded'), 'success');
      }
    } catch (err) {
      this.toasts.show(
        `${tr('errorGeneric')}${String((err as Error).message || err)}`,
        'error',
        4600,
      );
    }
  }

  private scheduleNextPoll(): void {
    this.stopPolling();
    if (this.destroyed || !this.bridge.isConnected()) return;
    this.pollTimer = window.setTimeout(() => {
      void this.checkProjectChanged();
    }, this.pollDelayMs);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async checkProjectChanged(): Promise<void> {
    if (this.destroyed || !this.bridge.isConnected()) return;
    if (
      this.pollInFlight ||
      this.loading ||
      !this.activeProject ||
      document.visibilityState !== 'visible' ||
      (this.diskChanged && !this.autoRefresh)
    ) {
      this.scheduleNextPoll();
      return;
    }

    this.pollInFlight = true;
    try {
      const target = this.activeProject;
      const res = await this.bridge.checkProjectChanged(target.path, target.fingerprint);
      this.pollDelayMs = POLL_BASE_MS;
      if (this.activeProject?.path === target.path && res.changed && res.fingerprint !== target.fingerprint) {
        if (this.autoRefresh) {
          await this.reloadActiveProject(true);
        } else {
          this.diskChanged = true;
          this.syncUi();
        }
      }
    } catch {
      // Exponential error backoff: 4s -> 8s -> 16s -> 30s (#19 #13).
      this.pollDelayMs = Math.min(POLL_MAX_MS, this.pollDelayMs * 2);
    } finally {
      this.pollInFlight = false;
      this.scheduleNextPoll();
    }
  }

  private toggleThemeManual(): void {
    const next: WorkbenchTheme = this.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.toggleAttribute(
      'data-theme-override',
      this.hostTheme !== null && next !== this.hostTheme,
    );
    this.applyTheme(next);
  }

  private applyTheme(theme: WorkbenchTheme): void {
    this.theme = theme;
    applyDocumentTheme(theme);
    this.viewer.setTheme(theme);
    this.syncUi();
  }

  private toggleLang(): void {
    this.userOverrodeLang = true;
    const next: WorkbenchLang = getLang() === 'zh' ? 'en' : 'zh';
    this.applyLang(next);
  }

  private applyLang(lang: WorkbenchLang): void {
    this.lang = lang;
    setLang(lang);
    this.viewer.setLang(lang);
    this.noticeCloseBtn.title = tr('dismiss');
    this.noticeCloseBtn.setAttribute('aria-label', tr('dismiss'));
    this.loadCancelBtn.textContent = tr('loadingCancel');
    this.topbar.refreshLang();
    this.drawer.refreshLang();
    this.emptyState.refreshLang();
  }

  private setDrawerOpen(open: boolean): void {
    this.drawerOpen = open;
    this.applyDrawerVisibility();
    this.syncUi();
  }

  private applyDrawerVisibility(): void {
    this.drawer.element.classList.toggle('wb-hidden', !this.drawerOpen);
    this.workspaceEl.classList.toggle('wb-drawer-open', this.drawerOpen);
  }

  private showNotice(text: string): void {
    this.noticeTextEl.textContent = text;
    this.noticeBar.classList.remove('wb-hidden');
  }

  private showLoading(title: string, percent: number, detail: string): void {
    this.loadTitleEl.textContent = title;
    this.loadFillEl.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    this.loadMetaTextEl.textContent = detail;
    this.loadPctEl.textContent = `${Math.round(percent)}%`;
    this.loadOverlay.classList.remove('wb-hidden');
  }

  private hideLoading(): void {
    this.loadOverlay.classList.add('wb-hidden');
  }

  private syncUi(): void {
    const standalone = !this.hostCaps.connected;
    const pendingNotes = (this.snapshot?.annotations ?? []).filter((a) => a.status === 'pending').length;

    let activeEntry: ProjectEntry | null = null;
    if (this.activeProject) {
      activeEntry =
        this.projects.find((p) => p.path === this.activeProject?.path) ?? {
          id: this.activeProject.projectId,
          name: this.activeProject.name,
          path: this.activeProject.path,
          kind: this.activeProject.kind,
          updatedAt: this.activeProject.updatedAt,
          fileCount: 0,
          totalBytes: 0,
          rootLabel: tr('rootActive'),
        };
    } else if (this.localProjectInfo) {
      activeEntry = {
        id: 'local',
        name: this.localProjectInfo.name,
        path: '',
        kind: this.localProjectInfo.kind,
        updatedAt: new Date().toISOString(),
        fileCount: 0,
        totalBytes: 0,
        rootLabel: tr('rootLocal'),
      };
    }

    this.topbar.setState({
      projects: this.projects,
      activeProject: activeEntry,
      docs: this.docs,
      activeDocId: this.activeDocId,
      cli: this.cli,
      standalone,
      theme: this.theme,
      drawerOpen: this.drawerOpen,
      pendingNotes,
      diskChanged: this.diskChanged,
      autoRefresh: this.autoRefresh,
    });

    this.drawer.setState({
      selection: this.selection,
      snapshot: this.snapshot,
      saveState: this.saveState,
      cli: this.cli,
      cliBusyAction: this.cliBusyAction,
      cliLogs: this.cliLogs,
      hasProject: Boolean(this.activeProject || this.localProjectInfo || this.docs.length > 0),
      standalone,
      hostCaps: this.hostCaps,
    });

    if (!this.emptyState.element.classList.contains('wb-hidden')) {
      this.emptyState.update(this.projects, this.cli, standalone);
    }
  }

  private destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stopPolling();
    this.debouncedSaveAnnotations.cancel();
    this.debouncedSaveSelection.cancel();
    this.offAnnotations?.();
    this.viewerHost.removeEventListener('click', this.boundViewerClick);
    window.removeEventListener('beforeunload', this.boundUnload);
    window.removeEventListener('keydown', this.boundKeydown);
    window.removeEventListener('resize', this.boundResize);
    this.topbar.destroy();
    this.toasts.destroy();
    this.viewer.destroy();
  }
}

const mount = document.getElementById('app');
if (mount) {
  new WorkbenchApp(mount);
}
