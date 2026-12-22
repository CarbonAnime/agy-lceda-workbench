import type { AnnotationSnapshot } from '../../vendor/easyeda-viewer/src/embed';

export type WorkbenchLang = 'zh' | 'en';
export type WorkbenchTheme = 'light' | 'dark';
export type ProjectKind =
  | 'eprj3'
  | 'epro2'
  | 'zip'
  | 'esch2'
  | 'epcb2'
  | 'epan2'
  | 'esym2'
  | 'elibz2';

export type CliMode = 'ONLINE' | 'HALF_OFFLINE' | 'OFFLINE' | 'UNKNOWN';

export interface CliStatus {
  installed: boolean;
  distribution: 'lceda-pro' | 'easyeda-pro' | null;
  executable: string | null;
  version: string | null;
  onPath: boolean;
  mode: CliMode;
  doctor: {
    ok: boolean;
    connected: boolean;
    endpoint: string | null;
    bridgeVersion: string | null;
    versionMatch: boolean | null;
  } | null;
  checkedAt: string;
}

export interface ProjectEntry {
  id: string;
  name: string;
  path: string;
  kind: ProjectKind;
  updatedAt: string;
  fileCount: number;
  totalBytes: number;
  rootLabel: string;
}

export interface SelectionInfo {
  documentId: string | null;
  documentTitle: string | null;
  docType: string | null;
  kind: string | null;
  designator: string | null;
  name: string | null;
  net: string | null;
  layer: string | null;
  footprint: string | null;
  value: string | null;
  id: string | null;
  bbox: { x: number; y: number; width: number; height: number } | null;
  attrs: Record<string, string>;
  updatedAt: string;
}

export interface OpenWorkbenchPayload {
  ok: true;
  event?: 'open_workbench' | 'focus_components' | string;
  pluginVersion?: string;
  cli: CliStatus;
  projects: ProjectEntry[];
  projectRoots: string[];
  activeProjectPath: string | null;
  docType?: string | null;
  highlightDesignators?: string[];
  notice?: string | null;
  reload?: boolean;
}

export interface ListProjectsResult {
  ok: true;
  projects: ProjectEntry[];
  projectRoots: string[];
  recentPaths?: string[];
  cli: CliStatus;
}

export interface ProjectMetaResult {
  ok: true;
  loadId: string;
  projectId: string;
  projectName: string;
  projectPath: string;
  kind: ProjectKind;
  fingerprint: string;
  updatedAt: string;
  fileCount: number;
  totalRawBytes: number;
  totalCompressedBytes: number;
  totalChunks: number;
  annotations: AnnotationSnapshot | null;
  selection: SelectionInfo | null;
}

export interface ProjectChunkResult {
  ok: true;
  loadId: string;
  chunkIndex: number;
  totalChunks: number;
  dataBase64: string;
}

export interface CheckChangedResult {
  ok: true;
  changed: boolean;
  fingerprint: string;
  updatedAt: string;
  fileCount: number;
}

export interface SaveAnnotationsResult {
  ok: true;
  projectId: string;
  savedAt: string;
  count: number;
  pendingCount: number;
}

export interface SaveSelectionResult {
  ok: true;
  projectId: string;
  updatedAt: string;
}

export interface CliStatusResult {
  ok: true;
  cli: CliStatus;
}

export type CliActionName =
  | 'drc'
  | 'export_bom'
  | 'export_gerber'
  | 'export_netlist'
  | 'export_png'
  | 'open_in_client'
  | 'validate_file'
  | 'switch_mode'
  | 'update_component_attr';

export type EditableAttrKey =
  | 'Value'
  | 'Name'
  | 'Designator'
  | 'Comment'
  | 'Manufacturer Part'
  | 'Supplier Part';

export interface CliActionArgs {
  action: CliActionName;
  projectPath?: string;
  filePath?: string;
  docType?: 'SCH' | 'PCB';
  targetMode?: 'offline' | 'half_offline';
  designator?: string;
  attrKey?: EditableAttrKey;
  attrValue?: string;
}

export interface CliArtifact {
  name: string;
  path: string;
  bytes: number;
}

export interface CliActionResult {
  ok: true;
  action: string;
  summary: string;
  artifacts: CliArtifact[];
  details: Record<string, unknown>;
  fingerprint: string | null;
  durationMs: number;
}

export interface ExportCanvasImageResult {
  ok: true;
  path: string;
  bytes: number;
  format: 'png' | 'svg';
}

export interface ToolErrorPayload {
  ok: false;
  code: string;
  error: string;
}

export interface PackedProjectV1 {
  format: 'lceda-pack-v1';
  entries: Array<{ path: string; base64: string }>;
}

export interface HostCapabilitiesSummary {
  connected: boolean;
  canSendMessage: boolean;
  canUpdateContext: boolean;
  canCallTools: boolean;
}

export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

export type DrawerTab = 'inspect' | 'annotations' | 'cli';

export interface CliLogEntry {
  id: string;
  action: string;
  ok: boolean;
  summary: string;
  durationMs: number;
  artifacts: CliArtifact[];
  timestamp: string;
  errorText?: string;
}

export const EDITABLE_ATTR_KEYS: EditableAttrKey[] = [
  'Value',
  'Name',
  'Designator',
  'Comment',
  'Manufacturer Part',
  'Supplier Part',
];
