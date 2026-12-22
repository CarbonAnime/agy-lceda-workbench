import type { Annotation, AnnotationSnapshot } from '../../../vendor/easyeda-viewer/src/embed';
import { getLang, tr, trAttrKey, trCliAction, trCliMode } from '../i18n';
import { wbIcon } from '../icons';
import {
  EDITABLE_ATTR_KEYS,
  type CliActionArgs,
  type CliLogEntry,
  type CliStatus,
  type DrawerTab,
  type EditableAttrKey,
  type HostCapabilitiesSummary,
  type SaveState,
  type SelectionInfo,
} from '../types';
import { clearEl, copyText, el, formatBytes, setSvg } from '../utils';

export interface DrawerCallbacks {
  onJumpDesignators(designators: string[]): void;
  onQuickEditAttr(designator: string, attrKey: EditableAttrKey, attrValue: string): void;
  onQuickEditMissingDes(): void;
  onAttachSelectionContext(sel: SelectionInfo, note: string): void;
  onAskAiModifySelection(sel: SelectionInfo, note: string): void;
  onFocusAnnotation(id: string): void;
  onToggleAnnotationStatus(id: string, status: 'pending' | 'resolved'): void;
  onDeleteAnnotation(id: string): void;
  onReplyAnnotation(id: string, text: string): void;
  onQuickAddAnnotation(text: string): void;
  onRetrySaveAnnotations(): void;
  onSendPendingAnnotationsToAi(): void;
  onAttachAnnotationsContext(): void;
  onRunCliAction(args: CliActionArgs): void;
  onRefreshCliStatus(): void;
  onCopySuccess(): void;
  onCloseDrawer(): void;
}

export class InspectorDrawer {
  readonly element: HTMLElement;
  private tabBtns: Record<DrawerTab, HTMLButtonElement>;
  private bodyEl: HTMLElement;
  private closeBtn: HTMLButtonElement;
  private saveChipEl: HTMLButtonElement | null = null;

  private activeTab: DrawerTab = 'inspect';
  private selection: SelectionInfo | null = null;
  private snapshot: AnnotationSnapshot | null = null;
  private saveState: SaveState = 'idle';
  private annFilter: 'all' | 'pending' | 'resolved' = 'all';
  private cli: CliStatus | null = null;
  private cliBusyAction: string | null = null;
  private cliLogs: CliLogEntry[] = [];
  private hasProject = false;
  private standalone = false;
  private hostCaps: HostCapabilitiesSummary = {
    connected: false,
    canSendMessage: false,
    canUpdateContext: false,
    canCallTools: false,
  };

  // Preserved user input drafts across re-renders (#16 #8)
  private jumpDraft = '';
  private editDesDraft = '';
  private editKey: EditableAttrKey = 'Value';
  private editValue = '';
  private aiNoteText = '';
  private quickAddDraft = '';
  private replyDrafts = new Map<string, string>();
  private lastSelectionId: string | null = null;
  private expandedReplies = new Set<string>();

  constructor(private readonly cb: DrawerCallbacks) {
    this.element = el('aside', 'wb-drawer');
    const head = el('div', 'wb-drawer-head');
    const tabs = el('div', 'wb-drawer-tabs');
    tabs.setAttribute('role', 'tablist');

    this.tabBtns = {
      inspect: this.makeTabBtn('inspect', 'crosshair'),
      annotations: this.makeTabBtn('annotations', 'messageSquare'),
      cli: this.makeTabBtn('cli', 'terminal'),
    };
    tabs.append(this.tabBtns.inspect, this.tabBtns.annotations, this.tabBtns.cli);

    this.closeBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-icon wb-drawer-close');
    this.closeBtn.type = 'button';
    setSvg(this.closeBtn, wbIcon('x', 14));
    this.closeBtn.title = tr('close');
    this.closeBtn.setAttribute('aria-label', tr('close'));
    this.closeBtn.addEventListener('click', () => this.cb.onCloseDrawer());

    head.append(tabs, this.closeBtn);
    this.bodyEl = el('div', 'wb-drawer-body');
    this.element.append(head, this.bodyEl);
    this.render(false);
  }

  private makeTabBtn(tab: DrawerTab, iconName: 'crosshair' | 'messageSquare' | 'terminal'): HTMLButtonElement {
    const btn = el('button', 'wb-tab-btn');
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.dataset.tab = tab;
    const ico = el('span', 'wb-btn-ico');
    setSvg(ico, wbIcon(iconName, 13));
    btn.append(ico, el('span', 'wb-tab-label'));
    btn.addEventListener('click', () => {
      if (this.activeTab === tab) return;
      this.activeTab = tab;
      this.render(false);
    });
    return btn;
  }

  setTab(tab: DrawerTab): void {
    const same = this.activeTab === tab;
    this.activeTab = tab;
    this.render(same);
  }

  setState(partial: {
    selection?: SelectionInfo | null;
    snapshot?: AnnotationSnapshot | null;
    saveState?: SaveState;
    cli?: CliStatus | null;
    cliBusyAction?: string | null;
    cliLogs?: CliLogEntry[];
    hasProject?: boolean;
    standalone?: boolean;
    hostCaps?: HostCapabilitiesSummary;
  }): void {
    let needsRender = false;
    let needsTabs = false;

    if (partial.selection !== undefined && partial.selection !== this.selection) {
      this.selection = partial.selection;
      const selKey = partial.selection
        ? `${partial.selection.id ?? ''}|${partial.selection.designator ?? ''}`
        : null;
      if (selKey !== this.lastSelectionId) {
        this.lastSelectionId = selKey;
        this.editDesDraft = this.selection?.designator ?? '';
        this.editValue = this.selection?.attrs?.[this.editKey] ?? this.selection?.value ?? '';
      }
      if (this.activeTab === 'inspect') needsRender = true;
    }
    if (partial.snapshot !== undefined && partial.snapshot !== this.snapshot) {
      this.snapshot = partial.snapshot;
      needsTabs = true;
      if (this.activeTab === 'annotations') needsRender = true;
    }
    if (partial.saveState !== undefined && partial.saveState !== this.saveState) {
      this.saveState = partial.saveState;
      this.updateSaveChipInPlace();
    }
    if (partial.cli !== undefined && partial.cli !== this.cli) {
      this.cli = partial.cli;
      if (this.activeTab === 'cli' || this.activeTab === 'inspect') needsRender = true;
    }
    if (partial.cliBusyAction !== undefined && partial.cliBusyAction !== this.cliBusyAction) {
      this.cliBusyAction = partial.cliBusyAction;
      if (this.activeTab === 'cli' || this.activeTab === 'inspect') needsRender = true;
    }
    if (partial.cliLogs !== undefined && partial.cliLogs !== this.cliLogs) {
      this.cliLogs = partial.cliLogs;
      if (this.activeTab === 'cli') needsRender = true;
    }
    if (partial.hasProject !== undefined && partial.hasProject !== this.hasProject) {
      this.hasProject = partial.hasProject;
      needsRender = true;
    }
    if (partial.standalone !== undefined && partial.standalone !== this.standalone) {
      this.standalone = partial.standalone;
      needsRender = true;
    }
    if (partial.hostCaps !== undefined) {
      const changed =
        partial.hostCaps.connected !== this.hostCaps.connected ||
        partial.hostCaps.canSendMessage !== this.hostCaps.canSendMessage ||
        partial.hostCaps.canUpdateContext !== this.hostCaps.canUpdateContext;
      if (changed) {
        this.hostCaps = partial.hostCaps;
        needsRender = true;
      }
    }

    if (needsRender) {
      this.render(true);
    } else if (needsTabs) {
      this.renderTabs();
    }
  }

  refreshLang(): void {
    this.closeBtn.title = tr('close');
    this.closeBtn.setAttribute('aria-label', tr('close'));
    this.render(true);
  }

  private updateSaveChipInPlace(): void {
    const chip = this.saveChipEl;
    if (!chip) return;
    chip.className = `wb-save-chip wb-save-${this.saveState}`;
    const saveTextMap: Record<SaveState, string> = {
      idle: tr('annSaveIdle'),
      saving: tr('annSaveSaving'),
      saved: tr('annSaveSaved'),
      error: tr('annSaveError'),
    };
    chip.textContent = saveTextMap[this.saveState];
    chip.disabled = this.saveState !== 'error';
  }

  private renderTabs(): void {
    const pendingCount = (this.snapshot?.annotations ?? []).filter((a) => a.status === 'pending').length;
    const labels: Record<DrawerTab, string> = {
      inspect: tr('tabInspect'),
      annotations: pendingCount > 0 ? `${tr('tabAnnotations')} (${pendingCount})` : tr('tabAnnotations'),
      cli: tr('tabCli'),
    };
    (['inspect', 'annotations', 'cli'] as DrawerTab[]).forEach((k) => {
      const btn = this.tabBtns[k];
      btn.classList.toggle('wb-active', this.activeTab === k);
      btn.setAttribute('aria-selected', String(this.activeTab === k));
      const labelEl = btn.querySelector('.wb-tab-label');
      if (labelEl) labelEl.textContent = labels[k];
    });
  }

  private render(preserveScroll = true): void {
    const prevScroll = preserveScroll
      ? this.bodyEl.querySelector('.wb-drawer-scroll')?.scrollTop ?? 0
      : 0;
    this.renderTabs();
    this.saveChipEl = null;
    clearEl(this.bodyEl);
    if (this.activeTab === 'inspect') {
      this.renderInspectTab();
    } else if (this.activeTab === 'annotations') {
      this.renderAnnotationsTab();
    } else {
      this.renderCliTab();
    }
    if (preserveScroll && prevScroll > 0) {
      const scrollEl = this.bodyEl.querySelector('.wb-drawer-scroll');
      if (scrollEl) scrollEl.scrollTop = prevScroll;
    }
  }

  private renderInspectTab(): void {
    const wrap = el('div', 'wb-drawer-scroll');

    // Quick Designator jump bar
    const jumpForm = el('form', 'wb-jump-bar');
    const jumpInput = el('input', 'wb-input wb-input-sm wb-mono');
    jumpInput.type = 'text';
    jumpInput.placeholder = tr('jumpPlaceholder');
    jumpInput.value = this.jumpDraft;
    jumpInput.disabled = !this.hasProject;
    jumpInput.addEventListener('input', () => {
      this.jumpDraft = jumpInput.value;
    });
    const jumpBtn = el('button', 'wb-btn wb-btn-secondary wb-btn-sm', tr('jumpBtn'));
    jumpBtn.type = 'submit';
    jumpBtn.disabled = !this.hasProject;
    jumpForm.append(jumpInput, jumpBtn);
    jumpForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const list = jumpInput.value
        .split(/[\s,;，；]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (list.length) this.cb.onJumpDesignators(list);
    });
    wrap.append(jumpForm);

    const sel = this.selection;
    if (!sel) {
      const empty = el('div', 'wb-panel-empty');
      const ico = el('div', 'wb-panel-empty-ico');
      setSvg(ico, wbIcon('crosshair', 24));
      empty.append(
        ico,
        el('div', 'wb-panel-empty-title', tr('selEmptyTitle')),
        el('p', 'wb-panel-empty-desc', tr('selEmptyHint')),
      );
      wrap.append(empty);
      this.bodyEl.append(wrap);
      return;
    }

    // Selected hero card
    const hero = el('section', 'wb-card wb-sel-hero');
    const heroTop = el('div', 'wb-sel-hero-top');
    const primaryTitle = sel.designator || sel.name || sel.id || sel.kind || 'Object';
    heroTop.append(
      el('div', 'wb-sel-title wb-mono', primaryTitle),
      el('span', 'wb-pill-subtle wb-mono', (sel.kind || 'OBJ').toUpperCase()),
    );
    hero.append(heroTop);

    const metaRows: Array<[string, string | null]> = [
      [tr('selLabelDes'), sel.designator],
      [tr('selLabelName'), sel.value ?? sel.name],
      [tr('selLabelFootprint'), sel.footprint],
      [tr('selLabelNet'), sel.net],
      [tr('selLabelLayer'), sel.layer],
      [
        tr('selLabelBBox'),
        sel.bbox ? `${sel.bbox.x}, ${sel.bbox.y} (${sel.bbox.width}×${sel.bbox.height})` : null,
      ],
    ];
    const kvGrid = el('div', 'wb-kv-grid');
    for (const [k, v] of metaRows) {
      if (!v) continue;
      kvGrid.append(el('span', 'wb-kv-k', k));
      const valBtn = el('button', 'wb-kv-v wb-mono', v);
      valBtn.type = 'button';
      valBtn.title = tr('selCopyVal');
      valBtn.addEventListener('click', () => {
        void copyText(v).then((ok) => {
          if (ok) this.cb.onCopySuccess();
        });
      });
      kvGrid.append(valBtn);
    }
    if (kvGrid.children.length) hero.append(kvGrid);
    wrap.append(hero);

    // Quick attribute edit form (allowlisted attrKey -> app_cli_action update_component_attr)
    if (!this.standalone && this.hasProject) {
      const editCard = el('section', 'wb-card');
      const editHead = el('div', 'wb-card-title');
      const eIco = el('span', 'wb-btn-ico');
      setSvg(eIco, wbIcon('edit', 13));
      editHead.append(eIco, document.createTextNode(tr('quickEditTitle')));
      editCard.append(editHead);

      const editForm = el('form', 'wb-edit-form');
      const desInput = el('input', 'wb-input wb-input-sm wb-mono');
      desInput.type = 'text';
      desInput.placeholder = tr('selLabelDes');
      desInput.value = this.editDesDraft;
      desInput.addEventListener('input', () => {
        this.editDesDraft = desInput.value;
      });

      const keySelect = el('select', 'wb-select wb-input-sm');
      keySelect.setAttribute('aria-label', tr('quickEditKey'));
      for (const key of EDITABLE_ATTR_KEYS) {
        const opt = el('option', '', trAttrKey(key));
        opt.value = key;
        if (key === this.editKey) opt.selected = true;
        keySelect.append(opt);
      }

      const valInput = el('input', 'wb-input wb-input-sm wb-mono');
      valInput.type = 'text';
      valInput.placeholder = tr('quickEditValue');
      valInput.value = this.editValue;

      keySelect.addEventListener('change', () => {
        this.editKey = keySelect.value as EditableAttrKey;
        this.editValue = sel.attrs?.[this.editKey] ?? '';
        valInput.value = this.editValue;
      });
      valInput.addEventListener('input', () => {
        this.editValue = valInput.value;
      });

      const applyBtn = el('button', 'wb-btn wb-btn-secondary wb-btn-sm wb-w-full', tr('quickEditApply'));
      applyBtn.type = 'submit';
      const cliReady = Boolean(this.cli?.installed);
      applyBtn.disabled = !cliReady || this.cliBusyAction !== null;
      if (!cliReady) applyBtn.title = tr('quickEditNeedCli');

      editForm.append(desInput, keySelect, valInput, applyBtn);
      editForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const des = desInput.value.trim();
        if (!des) {
          this.cb.onQuickEditMissingDes();
          desInput.focus();
          return;
        }
        this.cb.onQuickEditAttr(des, keySelect.value as EditableAttrKey, valInput.value.trim());
      });
      editCard.append(editForm);
      wrap.append(editCard);
    }

    // AI handoff card (strictly gated on host capabilities!)
    if (this.hostCaps.canSendMessage || this.hostCaps.canUpdateContext) {
      const aiCard = el('section', 'wb-card wb-ai-card');
      const aiHead = el('div', 'wb-card-title');
      const sIco = el('span', 'wb-btn-ico wb-accent-text');
      setSvg(sIco, wbIcon('sparkles', 13));
      aiHead.append(sIco, document.createTextNode(tr('aiSectionTitle')));
      const noteArea = el('textarea', 'wb-textarea');
      noteArea.rows = 2;
      noteArea.placeholder = tr('aiPromptPlaceholder');
      noteArea.value = this.aiNoteText;
      noteArea.addEventListener('input', () => {
        this.aiNoteText = noteArea.value;
      });
      const aiBtns = el('div', 'wb-btn-stack');
      if (this.hostCaps.canUpdateContext) {
        const ctxBtn = el('button', 'wb-btn wb-btn-secondary wb-btn-sm wb-w-full');
        ctxBtn.type = 'button';
        const pIco = el('span', 'wb-btn-ico');
        setSvg(pIco, wbIcon('paperclip', 13));
        ctxBtn.append(pIco, document.createTextNode(tr('aiAttachContext')));
        ctxBtn.addEventListener('click', () => this.cb.onAttachSelectionContext(sel, this.aiNoteText));
        aiBtns.append(ctxBtn);
      }
      if (this.hostCaps.canSendMessage) {
        const sendBtn = el('button', 'wb-btn wb-btn-primary wb-btn-sm wb-w-full');
        sendBtn.type = 'button';
        const mIco = el('span', 'wb-btn-ico');
        setSvg(mIco, wbIcon('send', 13));
        sendBtn.append(mIco, document.createTextNode(tr('aiAskModify')));
        sendBtn.addEventListener('click', () => this.cb.onAskAiModifySelection(sel, this.aiNoteText));
        aiBtns.append(sendBtn);
      }
      aiCard.append(aiHead, noteArea, aiBtns);
      wrap.append(aiCard);
    }

    // All attributes table
    const attrCard = el('section', 'wb-card');
    attrCard.append(el('div', 'wb-card-title', tr('selAttrsTitle')));
    const entries = Object.entries(sel.attrs).sort(([a], [b]) => a.localeCompare(b));
    if (!entries.length) {
      attrCard.append(el('div', 'wb-muted-sm', tr('selNoAttrs')));
    } else {
      const table = el('table', 'wb-attr-table');
      const tbody = el('tbody');
      for (const [k, v] of entries) {
        const trEl = el('tr');
        const tdK = el('td', 'wb-attr-k', k);
        const tdV = el('td', 'wb-attr-v wb-mono', v);
        tdV.title = v;
        tdV.addEventListener('click', () => {
          void copyText(v).then((ok) => {
            if (ok) this.cb.onCopySuccess();
          });
        });
        trEl.append(tdK, tdV);
        tbody.append(trEl);
      }
      table.append(tbody);
      attrCard.append(table);
    }
    wrap.append(attrCard);
    this.bodyEl.append(wrap);
  }

  private renderAnnotationsTab(): void {
    const headBar = el('div', 'wb-ann-bar');
    const filterGroup = el('div', 'wb-seg');
    (['all', 'pending', 'resolved'] as const).forEach((f) => {
      const btn = el('button', `wb-seg-btn ${this.annFilter === f ? 'wb-active' : ''}`);
      btn.type = 'button';
      btn.textContent =
        f === 'all'
          ? tr('annFilterAll')
          : f === 'pending'
            ? tr('annFilterPending')
            : tr('annFilterResolved');
      btn.addEventListener('click', () => {
        this.annFilter = f;
        this.render(false);
      });
      filterGroup.append(btn);
    });

    const saveChip = el('button', `wb-save-chip wb-save-${this.saveState}`);
    saveChip.type = 'button';
    saveChip.addEventListener('click', () => {
      if (this.saveState === 'error') this.cb.onRetrySaveAnnotations();
    });
    this.saveChipEl = saveChip;
    this.updateSaveChipInPlace();
    headBar.append(filterGroup, saveChip);

    const scroll = el('div', 'wb-drawer-scroll');

    // Quick add note form
    if (this.hasProject) {
      const addForm = el('form', 'wb-ann-quick');
      const addInput = el('input', 'wb-input wb-input-sm');
      addInput.type = 'text';
      addInput.maxLength = 2000;
      addInput.placeholder = tr('annQuickAddPlaceholder');
      addInput.value = this.quickAddDraft;
      addInput.addEventListener('input', () => {
        this.quickAddDraft = addInput.value;
      });
      const addBtn = el('button', 'wb-btn wb-btn-secondary wb-btn-sm');
      addBtn.type = 'submit';
      const pIco = el('span', 'wb-btn-ico');
      setSvg(pIco, wbIcon('plus', 13));
      addBtn.append(pIco, document.createTextNode(tr('annQuickAddBtn')));
      addForm.append(addInput, addBtn);
      addForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const txt = addInput.value.trim();
        if (!txt) return;
        this.quickAddDraft = '';
        addInput.value = '';
        this.cb.onQuickAddAnnotation(txt);
      });
      scroll.append(addForm);
    }

    const docsById = new Map((this.snapshot?.documents ?? []).map((d) => [d.id, d]));
    const allNotes = this.snapshot?.annotations ?? [];
    const filtered = allNotes.filter((a) => this.annFilter === 'all' || a.status === this.annFilter);

    if (!filtered.length) {
      const empty = el('div', 'wb-panel-empty');
      const ico = el('div', 'wb-panel-empty-ico');
      setSvg(ico, wbIcon('mapPin', 24));
      empty.append(ico, el('p', 'wb-panel-empty-desc', tr('annEmpty')));
      scroll.append(empty);
    } else {
      const lang = getLang();
      for (const note of filtered) {
        scroll.append(
          this.buildAnnotationCard(note, docsById.get(note.documentId)?.title ?? note.group, lang),
        );
      }
    }

    scroll.append(el('div', 'wb-muted-hint', tr('annDrawTip')));
    this.bodyEl.append(headBar, scroll);

    // Sticky footer for AI handoff (strictly gated on host capabilities!)
    if (this.hostCaps.canSendMessage || this.hostCaps.canUpdateContext) {
      const pendingCount = allNotes.filter((a) => a.status === 'pending').length;
      const footer = el('div', 'wb-drawer-footer');
      if (this.hostCaps.canSendMessage) {
        const sendAll = el('button', 'wb-btn wb-btn-primary wb-w-full');
        sendAll.type = 'button';
        sendAll.disabled = pendingCount === 0;
        const sIco = el('span', 'wb-btn-ico');
        setSvg(sIco, wbIcon('send', 14));
        sendAll.append(
          sIco,
          document.createTextNode(
            pendingCount > 0 ? `${tr('annSendAllBtn')} (${pendingCount})` : tr('annSendAllBtn'),
          ),
        );
        sendAll.addEventListener('click', () => this.cb.onSendPendingAnnotationsToAi());
        footer.append(sendAll);
      }
      if (this.hostCaps.canUpdateContext) {
        const attach = el('button', 'wb-btn wb-btn-secondary wb-btn-sm wb-w-full');
        attach.type = 'button';
        attach.disabled = allNotes.length === 0;
        const pIco = el('span', 'wb-btn-ico');
        setSvg(pIco, wbIcon('paperclip', 13));
        attach.append(pIco, document.createTextNode(tr('annAttachBtn')));
        attach.addEventListener('click', () => this.cb.onAttachAnnotationsContext());
        footer.append(attach);
      }
      this.bodyEl.append(footer);
    }
  }

  private buildAnnotationCard(note: Annotation, docTitle: string, lang: 'zh' | 'en'): HTMLElement {
    const card = el('article', `wb-ann-card wb-ann-${note.status}`);
    const top = el('div', 'wb-ann-card-top');
    const shapeLabel =
      note.type === 'text'
        ? tr('annShapeText')
        : note.type === 'rectangle'
          ? tr('annShapeRect')
          : tr('annShapeCircle');
    const leftMeta = el('div', 'wb-ann-badges');
    leftMeta.append(
      el('span', `wb-status-dot wb-st-${note.status}`),
      el('span', 'wb-ann-doc', docTitle),
      el('span', 'wb-pill-subtle', shapeLabel),
    );
    const coords = el(
      'span',
      'wb-ann-coord wb-mono',
      `${Math.round(note.geometry.x)}, ${Math.round(note.geometry.y)}`,
    );
    top.append(leftMeta, coords);

    const body = el('div', 'wb-ann-text', note.text);
    const focusHandler = () => this.cb.onFocusAnnotation(note.id);
    top.addEventListener('click', focusHandler);
    body.addEventListener('click', focusHandler);

    const meta = el('div', 'wb-ann-meta');
    const timeStr = new Date(note.updatedAt).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', {
      hour12: false,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    meta.append(el('span', '', `${note.creator?.name || tr('defaultUser')} · ${timeStr}`));

    const acts = el('div', 'wb-ann-acts');
    const toggleBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-xs');
    toggleBtn.type = 'button';
    const nextStatus = note.status === 'pending' ? 'resolved' : 'pending';
    toggleBtn.textContent = note.status === 'pending' ? tr('annResolve') : tr('annReopen');
    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.cb.onToggleAnnotationStatus(note.id, nextStatus);
    });

    const replyToggle = el('button', 'wb-btn wb-btn-ghost wb-btn-xs');
    replyToggle.type = 'button';
    replyToggle.textContent = `${note.replies.length} ${tr('annRepliesSuffix')}`;
    replyToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.expandedReplies.has(note.id)) this.expandedReplies.delete(note.id);
      else this.expandedReplies.add(note.id);
      this.render(true);
    });

    const delBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-xs wb-btn-danger-ghost');
    delBtn.type = 'button';
    delBtn.title = tr('annDelete');
    delBtn.setAttribute('aria-label', tr('annDelete'));
    setSvg(delBtn, wbIcon('trash', 12));
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.replyDrafts.delete(note.id);
      this.cb.onDeleteAnnotation(note.id);
    });

    acts.append(toggleBtn, replyToggle, delBtn);
    card.append(top, body, meta, acts);

    if (this.expandedReplies.has(note.id)) {
      const thread = el('div', 'wb-ann-thread');
      for (const rep of note.replies) {
        const item = el('div', 'wb-ann-reply');
        item.append(
          el('strong', '', `${rep.creator?.name || tr('defaultUser')}: `),
          document.createTextNode(rep.text),
        );
        thread.append(item);
      }
      const repForm = el('form', 'wb-ann-reply-form');
      const repInput = el('input', 'wb-input wb-input-sm');
      repInput.type = 'text';
      repInput.placeholder = tr('annReplyPlaceholder');
      repInput.value = this.replyDrafts.get(note.id) ?? '';
      repInput.addEventListener('input', () => {
        this.replyDrafts.set(note.id, repInput.value);
      });
      const repBtn = el('button', 'wb-btn wb-btn-secondary wb-btn-xs', tr('annReplySend'));
      repBtn.type = 'submit';
      repForm.append(repInput, repBtn);
      repForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const txt = repInput.value.trim();
        if (!txt) return;
        this.replyDrafts.delete(note.id);
        repInput.value = '';
        this.cb.onReplyAnnotation(note.id, txt);
      });
      thread.append(repForm);
      card.append(thread);
    }

    return card;
  }

  private renderCliTab(): void {
    const wrap = el('div', 'wb-drawer-scroll');

    // Status card
    const statusCard = el('section', 'wb-card');
    const stHead = el('div', 'wb-card-head-row');
    stHead.append(el('span', 'wb-card-title', tr('cliStatusTitle')));
    const probeBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-xs');
    probeBtn.type = 'button';
    probeBtn.disabled = this.standalone || this.cliBusyAction !== null;
    const pIco = el('span', 'wb-btn-ico');
    setSvg(pIco, wbIcon('refresh', 12));
    probeBtn.append(pIco, document.createTextNode(tr('cliRefreshBtn')));
    probeBtn.addEventListener('click', () => this.cb.onRefreshCliStatus());
    stHead.append(probeBtn);
    statusCard.append(stHead);

    const grid = el('div', 'wb-kv-grid');
    if (this.standalone || !this.cli?.installed) {
      statusCard.append(
        el('div', 'wb-muted-sm', this.standalone ? tr('standaloneBadge') : tr('emptyCliMissing')),
      );
    } else {
      grid.append(
        el('span', 'wb-kv-k', tr('cliVersion')),
        el(
          'span',
          'wb-kv-v-static wb-mono',
          `${this.cli.distribution ?? 'lceda-pro'} ${this.cli.version ?? '?'}`,
        ),
        el('span', 'wb-kv-k', tr('cliBridge')),
        el(
          'span',
          `wb-kv-v-static ${this.cli.doctor?.connected ? 'wb-text-ok' : 'wb-text-warn'}`,
          this.cli.doctor?.connected ? tr('cliConnectedYes') : tr('cliConnectedNo'),
        ),
        el('span', 'wb-kv-k', tr('cliMode')),
        el('span', 'wb-kv-v-static', trCliMode(this.cli.mode)),
      );
      statusCard.append(grid);

      if (this.cli.mode !== 'ONLINE') {
        const nextMode: 'offline' | 'half_offline' =
          this.cli.mode === 'OFFLINE' ? 'half_offline' : 'offline';
        const switchBtn = el(
          'button',
          'wb-btn wb-btn-secondary wb-btn-sm wb-w-full wb-mt-8',
          nextMode === 'offline' ? tr('cliSwitchOffline') : tr('cliSwitchHalf'),
        );
        switchBtn.type = 'button';
        switchBtn.disabled = this.cliBusyAction !== null;
        switchBtn.addEventListener('click', () =>
          this.cb.onRunCliAction({ action: 'switch_mode', targetMode: nextMode }),
        );
        statusCard.append(switchBtn);
      }
    }
    wrap.append(statusCard);

    const canRun =
      !this.standalone && Boolean(this.cli?.installed) && this.hasProject && this.cliBusyAction === null;

    const addGroup = (
      title: string,
      items: Array<{
        label: string;
        iconName: 'shieldCheck' | 'fileOutput' | 'camera' | 'externalLink' | 'cpu';
        args: CliActionArgs;
        key: string;
      }>,
    ) => {
      const card = el('section', 'wb-card');
      card.append(el('div', 'wb-card-title', title));
      const actionGrid = el('div', 'wb-action-grid');
      for (const item of items) {
        const btn = el('button', 'wb-action-btn');
        btn.type = 'button';
        btn.disabled = !canRun;
        const isBusy = this.cliBusyAction === item.key;
        if (isBusy) btn.classList.add('wb-busy');
        const ico = el('span', 'wb-action-ico');
        setSvg(ico, wbIcon(item.iconName, 14));
        const txt = el('span', '', isBusy ? `${tr('cliRunning')}…` : item.label);
        btn.append(ico, txt);
        btn.addEventListener('click', () => this.cb.onRunCliAction(item.args));
        actionGrid.append(btn);
      }
      card.append(actionGrid);
      wrap.append(card);
    };

    addGroup(tr('cliChecksGroup'), [
      { key: 'drc:SCH', label: tr('actSchDrc'), iconName: 'shieldCheck', args: { action: 'drc', docType: 'SCH' } },
      { key: 'drc:PCB', label: tr('actPcbDrc'), iconName: 'shieldCheck', args: { action: 'drc', docType: 'PCB' } },
    ]);

    addGroup(tr('cliExportsGroup'), [
      { key: 'export_bom', label: tr('actExportBom'), iconName: 'fileOutput', args: { action: 'export_bom' } },
      { key: 'export_gerber', label: tr('actExportGerber'), iconName: 'fileOutput', args: { action: 'export_gerber' } },
      { key: 'export_netlist', label: tr('actExportNetlist'), iconName: 'cpu', args: { action: 'export_netlist' } },
      { key: 'export_png', label: tr('actExportPng'), iconName: 'camera', args: { action: 'export_png', docType: 'SCH' } },
    ]);

    addGroup(tr('cliCollabGroup'), [
      { key: 'open_in_client', label: tr('actOpenClient'), iconName: 'externalLink', args: { action: 'open_in_client' } },
      { key: 'validate_file', label: tr('actValidateFile'), iconName: 'shieldCheck', args: { action: 'validate_file' } },
    ]);

    // Execution logs
    const logCard = el('section', 'wb-card');
    logCard.append(el('div', 'wb-card-title', tr('cliLogTitle')));
    if (!this.cliLogs.length) {
      logCard.append(el('div', 'wb-muted-sm', tr('cliLogEmpty')));
    } else {
      const logList = el('div', 'wb-log-list');
      for (const entry of this.cliLogs) {
        const row = el('div', `wb-log-item wb-log-${entry.ok ? 'ok' : 'err'}`);
        const top = el('div', 'wb-log-top');
        top.append(
          el('span', 'wb-log-act', trCliAction(entry.action)),
          el('span', 'wb-log-dur wb-mono', `${entry.durationMs} ms`),
        );
        row.append(top, el('div', 'wb-log-sum', entry.errorText || entry.summary));
        if (entry.artifacts.length) {
          const artList = el('div', 'wb-art-list');
          for (const art of entry.artifacts) {
            const artRow = el('div', 'wb-art-row');
            const name = el('span', 'wb-art-name wb-mono', `${art.name} (${formatBytes(art.bytes)})`);
            name.title = art.path;
            const copyBtn = el('button', 'wb-btn wb-btn-ghost wb-btn-xs', tr('cliCopyPath'));
            copyBtn.type = 'button';
            copyBtn.addEventListener('click', () => {
              void copyText(art.path).then((ok) => {
                if (ok) this.cb.onCopySuccess();
              });
            });
            artRow.append(name, copyBtn);
            artList.append(artRow);
          }
          row.append(artList);
        }
        logList.append(row);
      }
      logCard.append(logList);
    }
    wrap.append(logCard);

    this.bodyEl.append(wrap);
  }
}
