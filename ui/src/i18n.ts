import type { CliMode, EditableAttrKey, WorkbenchLang } from './types';

const ZH = {
  brand: 'LCEDA 工作台',
  selectProject: '选择工程',
  noProject: '未打开工程',
  searchProjects: '搜索工程名称或路径…',
  refreshProjects: '刷新工程列表',
  customPathPlaceholder: '输入 .eprj3 目录或 .epro2 路径…',
  openPath: '打开',
  openPathError: '请输入有效的工程路径',
  projectsEmpty: '未发现本地工程',
  projectUpdated: '工程已更新 · 点击刷新',
  autoRefresh: '自动',
  autoRefreshTip: '检测到磁盘变更时自动刷新画布',
  layersFilter: '图层与图元',
  layersTitle: '图层',
  primsTitle: '图元',
  layersEmpty: '当前图纸无图层控制项',
  primsEmpty: '当前图纸无图元分类',
  showAll: '全显',
  hideAll: '全隐',
  fitView: '适应窗口',
  exportImage: '导出',
  exportPng: '导出 PNG (高分辨率)',
  exportSvg: '导出 SVG 矢量',
  exportSaved: '已导出图像：',
  exportDownloaded: '已触发浏览器下载',
  exportNoDoc: '请先打开一张图纸',
  toggleTheme: '切换浅色 / 深色主题',
  toggleLang: 'Switch to English',
  toggleDrawer: '检查与修改面板',
  cliNotInstalled: 'CLI 未检测',
  cliConnected: 'CLI 已连接',
  cliReady: 'CLI 就绪',
  cliModeOnline: '在线',
  cliModeHalf: '半离线',
  cliModeOffline: '离线',
  cliModeUnknown: '未知',
  standaloneBadge: '本地预览',

  // Empty state & standalone local pickers
  emptyTitle: 'LCEDA Pro 交互式硬件工作台',
  emptySubtitle: '实时查看原理图与 PCB、框选批注协同 AI 修改，并一键驱动本地 lceda-pro CLI 检查与导出。',
  standaloneSubtitle: '独立浏览器预览模式：直接选择本地 .eprj3 工程目录或 .epro2 / .esch2 / .epcb2 文件浏览与批注。',
  btnOpenFolder: '打开 .eprj3 文件夹',
  btnOpenFiles: '打开工程文件',
  emptyOpenCustom: '打开指定路径工程',
  emptyRecentTitle: '发现的本地工程',
  emptyNoProjects: '暂未在默认目录发现工程。请使用上方输入框指定路径，或直接拖入 .eprj3 文件夹 / .epro2 文件。',
  emptyDropHint: '提示：也可以直接将 .eprj3 目录、.epro2、.esch2 或 .epcb2 文件拖入此窗口。',
  emptyCliLabel: 'CLI 环境',
  emptyCliMissing: '未检测到本地 lceda-pro / easyeda-pro，仍可正常浏览与批注图纸。',
  filesUnit: '个文件',
  rootActive: '当前工程',
  rootLocal: '本地预览',
  defaultAuthor: '工程师',
  defaultUser: '用户',

  // Loading
  loadingMeta: '正在读取工程元数据…',
  loadingChunks: '正在传输工程数据',
  loadingUnpack: '正在解压并构建图纸…',
  loadingCancel: '取消加载',
  loadFailed: '打开工程失败：',
  loadTooLarge: '工程解压体积超过安全上限 (128 MiB)',

  // Drawer tabs
  tabInspect: '选中与速改',
  tabAnnotations: '批注协同',
  tabCli: 'CLI 自动化',

  // Inspect tab
  jumpPlaceholder: '输入位号定位，如 U1, R12',
  jumpBtn: '定位',
  jumpNotFound: '未在当前工程找到位号：',
  jumpHit: '已定位元件数：',
  selEmptyTitle: '未选中对象',
  selEmptyHint: '在画布中点击任意元件、焊盘、过孔或走线，查看属性并快捷修改或发送给 AI。',
  selLabelDes: '位号',
  selLabelName: '名称 / 值',
  selLabelFootprint: '封装',
  selLabelNet: '网络',
  selLabelLayer: '图层',
  selLabelBBox: '尺寸 / 坐标',
  selCopyVal: '复制值',
  selCopied: '已复制到剪贴板',
  selAttrsTitle: '全部属性',
  selNoAttrs: '无附加属性记录',
  quickEditTitle: '属性速改（经 CLI 写回）',
  quickEditKey: '属性字段',
  quickEditValue: '新值',
  quickEditApply: '写入工程',
  quickEditNeedDes: '请先选中带位号的元件，或手动填写位号',
  quickEditNeedCli: '需要本地 CLI 支持写入操作',
  quickEditOk: '属性已写回，正在刷新视图…',
  quickEditPcbHint: '已写回原理图属性；如需同步至 PCB，请在嘉立创 EDA 中执行更新 PCB。',
  aiSectionTitle: '发送给 AI',
  aiPromptPlaceholder: '补充修改要求（可选），例如：改为 0402 封装 10kΩ 1%…',
  aiAttachContext: '引用选中元件发给 AI',
  aiAskModify: '让 AI 修改此元件',
  aiContextSent: '已将选中元件写入对话上下文',
  aiMessageSent: '已发送修改请求给 AI',
  aiUnavailable: '当前视图不支持直接写入对话上下文。',
  aiModifyPromptFooter: '请根据以上选中元件信息协助检查或修改工程。',

  // Editable attr key labels
  attrValue: '数值 (Value)',
  attrName: '名称 (Name)',
  attrDesignator: '位号 (Designator)',
  attrComment: '备注 (Comment)',
  attrMfrPart: '制造商型号 (Manufacturer Part)',
  attrSupplierPart: '供应商编号 (Supplier Part)',

  // Annotations tab
  annSaveIdle: '未变更',
  annSaveSaving: '保存中…',
  annSaveSaved: '已保存',
  annSaveError: '保存失败 · 点击重试',
  annFilterAll: '全部',
  annFilterPending: '待处理',
  annFilterResolved: '已解决',
  annEmpty: '暂无批注。使用画布上方批注工具框选位置，或在下方快速记录文字批注。',
  annQuickAddPlaceholder: '在当前视图中心添加一条文字批注…',
  annQuickAddBtn: '添加批注',
  annQuickAddNeedDoc: '请先打开原理图或 PCB 图纸',
  annResolve: '标为已解决',
  annReopen: '重新打开',
  annDelete: '删除',
  annReplyPlaceholder: '回复批注…',
  annReplySend: '发送',
  annRepliesSuffix: '条回复',
  annSendAllBtn: '打包所有待处理批注发给 AI 修改',
  annAttachBtn: '附加批注为上下文',
  annNoPending: '当前没有待处理的批注',
  annPackSent: '已打包待处理批注发送给 AI',
  annContextAttached: '已附加批注清单到对话上下文',
  annShapeText: '文字',
  annShapeRect: '矩形',
  annShapeCircle: '圆圈',
  annDrawTip: '提示：画布工具栏的批注图标支持直接在图纸上精确落点或框选。',
  annPendingPromptFooter: '请基于上述待处理批注检查对应原理图/PCB 并给出或执行修改方案。',
  annDraftDefer: '正在编辑批注，暂缓自动刷新',
  annCtxSuffix: '条批注',

  // CLI tab
  cliStatusTitle: '本地桥接状态',
  cliVersion: '版本',
  cliBridge: '桥接',
  cliMode: '模式',
  cliConnectedYes: '已连接',
  cliConnectedNo: '未连接（将按无头会话执行）',
  cliRefreshBtn: '检测',
  cliSwitchOffline: '切为离线',
  cliSwitchHalf: '切为半离线',
  cliSwitchOk: '已切换运行模式：',
  cliChecksGroup: '规则检查 (DRC)',
  cliExportsGroup: '制造与设计导出',
  cliCollabGroup: '桌面端协作',
  actSchDrc: '原理图 DRC',
  actPcbDrc: 'PCB DRC',
  actExportBom: '导出 BOM',
  actExportGerber: '导出 Gerber',
  actExportNetlist: '导出网表',
  actExportPng: '导出原理图 PNG',
  actOpenClient: '在桌面端打开工程',
  actValidateFile: '校验工程文件',
  actSwitchMode: '切换运行模式',
  actUpdateAttr: '修改元件属性',
  cliRunning: '正在执行',
  cliNeedProject: '请先打开一个本地工程',
  cliLogTitle: '执行记录',
  cliLogEmpty: '尚未执行 CLI 操作',
  cliArtifacts: '生成产物',
  cliCopyPath: '复制路径',

  // Misc
  close: '关闭',
  dismiss: '忽略',
  reloadedNotice: '工程视图已同步磁盘最新内容',
  focusHighlight: '已高亮元件：',
  focusNotFound: '未在当前图纸匹配到指定位号：',
  errorGeneric: '操作失败：',
  unknownAction: '未知操作',
};

const EN: typeof ZH = {
  brand: 'LCEDA Studio',
  selectProject: 'Select project',
  noProject: 'No project',
  searchProjects: 'Search project name or path…',
  refreshProjects: 'Refresh projects',
  customPathPlaceholder: 'Enter .eprj3 folder or .epro2 path…',
  openPath: 'Open',
  openPathError: 'Enter a valid project path',
  projectsEmpty: 'No local projects found',
  projectUpdated: 'Updated on disk · Reload',
  autoRefresh: 'Auto',
  autoRefreshTip: 'Automatically reload when files change on disk',
  layersFilter: 'Layers & Primitives',
  layersTitle: 'Layers',
  primsTitle: 'Primitives',
  layersEmpty: 'No layers for current sheet',
  primsEmpty: 'No primitive groups for current sheet',
  showAll: 'Show all',
  hideAll: 'Hide all',
  fitView: 'Fit view',
  exportImage: 'Export',
  exportPng: 'Export PNG (Hi-Res)',
  exportSvg: 'Export SVG vector',
  exportSaved: 'Exported image: ',
  exportDownloaded: 'Browser download triggered',
  exportNoDoc: 'Open a document first',
  toggleTheme: 'Toggle light / dark theme',
  toggleLang: '切换为中文',
  toggleDrawer: 'Inspect & Edit drawer',
  cliNotInstalled: 'CLI missing',
  cliConnected: 'CLI linked',
  cliReady: 'CLI ready',
  cliModeOnline: 'Online',
  cliModeHalf: 'Half-offline',
  cliModeOffline: 'Offline',
  cliModeUnknown: 'Unknown',
  standaloneBadge: 'Preview',

  emptyTitle: 'LCEDA Pro Visual Workbench',
  emptySubtitle: 'Inspect schematics and PCBs in real time, leave pinpoint annotations for AI edits, and run local lceda-pro CLI checks and exports.',
  standaloneSubtitle: 'Standalone browser preview: pick a local .eprj3 folder or .epro2 / .esch2 / .epcb2 file to inspect and annotate.',
  btnOpenFolder: 'Open .eprj3 Folder',
  btnOpenFiles: 'Open Project Files',
  emptyOpenCustom: 'Open project path',
  emptyRecentTitle: 'Discovered Local Projects',
  emptyNoProjects: 'No projects found in default roots. Paste a path above or drop an .eprj3 folder / .epro2 file.',
  emptyDropHint: 'Tip: you can also drag & drop an .eprj3 folder, .epro2, .esch2, or .epcb2 file here.',
  emptyCliLabel: 'CLI Status',
  emptyCliMissing: 'Local lceda-pro / easyeda-pro not found; viewing and annotating still work normally.',
  filesUnit: 'files',
  rootActive: 'Active',
  rootLocal: 'Local',
  defaultAuthor: 'Engineer',
  defaultUser: 'User',

  loadingMeta: 'Reading project metadata…',
  loadingChunks: 'Streaming project bundle',
  loadingUnpack: 'Decompressing & building canvas…',
  loadingCancel: 'Cancel',
  loadFailed: 'Failed to load project: ',
  loadTooLarge: 'Decompressed project exceeds 128 MiB safety limit',

  tabInspect: 'Inspect',
  tabAnnotations: 'Annotations',
  tabCli: 'CLI Tools',

  jumpPlaceholder: 'Jump to designator, e.g. U1, R12',
  jumpBtn: 'Find',
  jumpNotFound: 'Designator not found: ',
  jumpHit: 'Matched components: ',
  selEmptyTitle: 'Nothing selected',
  selEmptyHint: 'Click any component, pad, via, or track on the canvas to inspect attributes, quick-edit, or hand off to AI.',
  selLabelDes: 'Designator',
  selLabelName: 'Name / Value',
  selLabelFootprint: 'Footprint',
  selLabelNet: 'Net',
  selLabelLayer: 'Layer',
  selLabelBBox: 'Bounds / Pos',
  selCopyVal: 'Copy value',
  selCopied: 'Copied to clipboard',
  selAttrsTitle: 'All Attributes',
  selNoAttrs: 'No extra attribute records',
  quickEditTitle: 'Quick Edit (via CLI)',
  quickEditKey: 'Attribute',
  quickEditValue: 'New value',
  quickEditApply: 'Apply edit',
  quickEditNeedDes: 'Select a component with a designator or enter one first',
  quickEditNeedCli: 'Local CLI is required to write edits',
  quickEditOk: 'Attribute updated, refreshing canvas…',
  quickEditPcbHint: 'Schematic attribute updated. Sync schematic to PCB in JLCEDA Pro if needed.',
  aiSectionTitle: 'Hand Off to AI',
  aiPromptPlaceholder: 'Optional instruction, e.g. change to 0402 10kΩ 1%…',
  aiAttachContext: 'Attach selection to context',
  aiAskModify: 'Ask AI to modify this',
  aiContextSent: 'Selection attached to model context',
  aiMessageSent: 'Sent edit request to AI',
  aiUnavailable: 'Direct chat actions are unavailable in this view.',
  aiModifyPromptFooter: 'Please inspect or modify the project based on the selected object details above.',

  attrValue: 'Value',
  attrName: 'Name',
  attrDesignator: 'Designator',
  attrComment: 'Comment',
  attrMfrPart: 'Manufacturer Part',
  attrSupplierPart: 'Supplier Part',

  annSaveIdle: 'Idle',
  annSaveSaving: 'Saving…',
  annSaveSaved: 'Saved',
  annSaveError: 'Save failed · Retry',
  annFilterAll: 'All',
  annFilterPending: 'Pending',
  annFilterResolved: 'Resolved',
  annEmpty: 'No annotations yet. Use the canvas toolbar to pin a marker, or add a quick note below.',
  annQuickAddPlaceholder: 'Add a text annotation at current view center…',
  annQuickAddBtn: 'Add note',
  annQuickAddNeedDoc: 'Open a schematic or PCB sheet first',
  annResolve: 'Resolve',
  annReopen: 'Reopen',
  annDelete: 'Delete',
  annReplyPlaceholder: 'Reply to note…',
  annReplySend: 'Send',
  annRepliesSuffix: 'replies',
  annSendAllBtn: 'Bundle pending notes & send to AI',
  annAttachBtn: 'Attach notes to context',
  annNoPending: 'No pending annotations',
  annPackSent: 'Pending annotations sent to AI',
  annContextAttached: 'Annotations attached to model context',
  annShapeText: 'Pin',
  annShapeRect: 'Rect',
  annShapeCircle: 'Circle',
  annDrawTip: 'Tip: use the annotation icon on the canvas sub-bar to drop pins or draw boxes precisely.',
  annPendingPromptFooter: 'Please review the schematic/PCB against the pending annotations above and propose or apply the requested changes.',
  annDraftDefer: 'Auto-reload deferred while editing an annotation',
  annCtxSuffix: 'notes',

  cliStatusTitle: 'Local Bridge Status',
  cliVersion: 'Version',
  cliBridge: 'Bridge',
  cliMode: 'Mode',
  cliConnectedYes: 'Connected',
  cliConnectedNo: 'Detached (headless session mode)',
  cliRefreshBtn: 'Probe',
  cliSwitchOffline: 'Use offline',
  cliSwitchHalf: 'Use half-offline',
  cliSwitchOk: 'Switched mode to: ',
  cliChecksGroup: 'Design Rule Checks (DRC)',
  cliExportsGroup: 'Manufacturing & Exports',
  cliCollabGroup: 'Desktop Client',
  actSchDrc: 'Schematic DRC',
  actPcbDrc: 'PCB DRC',
  actExportBom: 'Export BOM',
  actExportGerber: 'Export Gerber',
  actExportNetlist: 'Export Netlist',
  actExportPng: 'Schematic PNG',
  actOpenClient: 'Open in JLCEDA Pro',
  actValidateFile: 'Validate Files',
  actSwitchMode: 'Switch Mode',
  actUpdateAttr: 'Update Attribute',
  cliRunning: 'Running',
  cliNeedProject: 'Open a local project first',
  cliLogTitle: 'Execution Log',
  cliLogEmpty: 'No CLI runs yet',
  cliArtifacts: 'Artifacts',
  cliCopyPath: 'Copy path',

  close: 'Close',
  dismiss: 'Dismiss',
  reloadedNotice: 'Reloaded latest changes from disk',
  focusHighlight: 'Highlighted: ',
  focusNotFound: 'No matching designator on active sheet: ',
  errorGeneric: 'Action failed: ',
  unknownAction: 'Unknown action',
};

export type I18nKey = keyof typeof ZH;

let currentLang: WorkbenchLang = 'zh';

export function detectInitialLang(localeHint?: string): WorkbenchLang {
  const raw = (localeHint || (typeof navigator !== 'undefined' ? navigator.language : '') || '').trim();
  if (!raw) return 'zh';
  return /^zh\b/i.test(raw) ? 'zh' : 'en';
}

export function getLang(): WorkbenchLang {
  return currentLang;
}

export function setLang(lang: WorkbenchLang): void {
  currentLang = lang === 'en' ? 'en' : 'zh';
  if (typeof document !== 'undefined') {
    document.documentElement.lang = currentLang === 'en' ? 'en' : 'zh-CN';
  }
}

export function tr(key: I18nKey): string {
  return (currentLang === 'en' ? EN : ZH)[key];
}

export function trCliMode(mode: CliMode | string): string {
  switch (mode) {
    case 'ONLINE':
      return tr('cliModeOnline');
    case 'HALF_OFFLINE':
      return tr('cliModeHalf');
    case 'OFFLINE':
      return tr('cliModeOffline');
    default:
      return tr('cliModeUnknown');
  }
}

export function trAttrKey(key: EditableAttrKey): string {
  switch (key) {
    case 'Value':
      return tr('attrValue');
    case 'Name':
      return tr('attrName');
    case 'Designator':
      return tr('attrDesignator');
    case 'Comment':
      return tr('attrComment');
    case 'Manufacturer Part':
      return tr('attrMfrPart');
    case 'Supplier Part':
      return tr('attrSupplierPart');
  }
}

export function trCliAction(actionKey: string): string {
  switch (actionKey) {
    case 'drc:SCH':
      return tr('actSchDrc');
    case 'drc:PCB':
      return tr('actPcbDrc');
    case 'export_bom':
      return tr('actExportBom');
    case 'export_gerber':
      return tr('actExportGerber');
    case 'export_netlist':
      return tr('actExportNetlist');
    case 'export_png':
      return tr('actExportPng');
    case 'open_in_client':
      return tr('actOpenClient');
    case 'validate_file':
      return tr('actValidateFile');
    case 'switch_mode':
      return tr('actSwitchMode');
    case 'update_component_attr':
      return tr('actUpdateAttr');
    default:
      return actionKey;
  }
}
