import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import type { AnnotationSnapshot } from '../../vendor/easyeda-viewer/src/embed';
import type {
  CheckChangedResult,
  CliActionArgs,
  CliActionResult,
  CliStatusResult,
  ExportCanvasImageResult,
  HostCapabilitiesSummary,
  ListProjectsResult,
  OpenWorkbenchPayload,
  ProjectChunkResult,
  ProjectMetaResult,
  SaveAnnotationsResult,
  SaveSelectionResult,
  SelectionInfo,
  WorkbenchTheme,
} from './types';

export interface BridgeCallbacks {
  onWorkbenchEvent(payload: OpenWorkbenchPayload, eventName: string): void;
  onToolInput(args: Record<string, unknown>): void;
  onToolCancelled(reason?: string): void;
  onHostTheme(theme: WorkbenchTheme): void;
  onHostLocale(locale: string): void;
  onCapabilities(caps: HostCapabilitiesSummary): void;
  onTeardown(): Promise<void> | void;
}

function hasTextModality(modality: unknown): boolean {
  if (!modality || typeof modality !== 'object') return false;
  const obj = modality as Record<string, unknown>;
  if ('text' in obj) return obj.text !== false && obj.text !== null;
  return Object.keys(obj).length === 0;
}

function parseToolError(result: {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}): string | null {
  const sc = result.structuredContent;
  if (sc && sc.ok === false) {
    const code = typeof sc.code === 'string' ? sc.code : 'ERROR';
    const msg = typeof sc.error === 'string' ? sc.error : 'Unknown tool error';
    return `[${code}] ${msg}`;
  }
  if (result.isError) {
    const textPart = result.content?.find((c) => c.type === 'text' && typeof c.text === 'string');
    return textPart?.text ?? 'Tool call failed';
  }
  return null;
}

export class McpBridge {
  private app: App | null = null;
  private connected = false;
  private queuedEvents: Array<{ payload: OpenWorkbenchPayload; eventName: string }> = [];
  private caps: HostCapabilitiesSummary = {
    connected: false,
    canSendMessage: false,
    canUpdateContext: false,
    canCallTools: false,
  };

  constructor(private readonly callbacks: BridgeCallbacks) {}

  getCapabilities(): HostCapabilitiesSummary {
    return { ...this.caps };
  }

  isConnected(): boolean {
    return this.connected;
  }

  async connect(): Promise<HostCapabilitiesSummary> {
    // Direct browser open (standalone preview): skip handshake cleanly with 0 errors.
    if (window.parent === window) {
      this.emitStandalone();
      return this.getCapabilities();
    }

    const app = new App(
      { name: 'lceda-workbench', version: '1.0.1' },
      {},
      { autoResize: false },
    );
    this.app = app;

    // Register ALL handlers BEFORE app.connect() so initial notifications are never missed.
    app.ontoolinput = (params) => {
      if (params.arguments && typeof params.arguments === 'object') {
        this.callbacks.onToolInput(params.arguments as Record<string, unknown>);
      }
    };

    app.ontoolresult = (params) => {
      const sc = params.structuredContent as Record<string, unknown> | undefined;
      if (!sc || sc.ok !== true) return;
      const evt = typeof sc.event === 'string' ? sc.event : '';
      if (evt === 'open_workbench' || evt === 'focus_components' || Array.isArray(sc.projects)) {
        const payload = sc as unknown as OpenWorkbenchPayload;
        const eventName = evt || 'open_workbench';
        if (!this.connected) {
          this.queuedEvents.push({ payload, eventName });
        } else {
          this.callbacks.onWorkbenchEvent(payload, eventName);
        }
      }
    };

    app.ontoolcancelled = (params) => {
      this.callbacks.onToolCancelled(params.reason);
    };

    app.onhostcontextchanged = (ctx) => {
      this.applyHostContext(ctx);
    };

    app.onteardown = async () => {
      await this.callbacks.onTeardown();
      return {};
    };

    let timerId: number | null = null;
    try {
      await Promise.race([
        app.connect(),
        new Promise<never>((_, reject) => {
          timerId = window.setTimeout(() => reject(new Error('MCP host handshake timed out')), 4500);
        }),
      ]);
    } catch {
      this.queuedEvents = [];
      void app.close().catch(() => {});
      this.app = null;
      this.emitStandalone();
      return this.getCapabilities();
    } finally {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    }

    this.connected = true;
    const hostCaps = app.getHostCapabilities();
    this.caps = {
      connected: true,
      canSendMessage: hasTextModality(hostCaps?.message),
      canUpdateContext: hasTextModality(hostCaps?.updateModelContext),
      canCallTools: Boolean(hostCaps?.serverTools ?? true),
    };
    this.callbacks.onCapabilities(this.getCapabilities());

    const initialCtx = app.getHostContext();
    if (initialCtx) {
      this.applyHostContext(initialCtx);
    }

    // Flush any toolresult notifications that arrived before connect() resolved.
    if (this.queuedEvents.length) {
      const pending = this.queuedEvents;
      this.queuedEvents = [];
      for (const item of pending) {
        this.callbacks.onWorkbenchEvent(item.payload, item.eventName);
      }
    }

    return this.getCapabilities();
  }

  private emitStandalone(): void {
    this.connected = false;
    this.caps = {
      connected: false,
      canSendMessage: false,
      canUpdateContext: false,
      canCallTools: false,
    };
    this.callbacks.onCapabilities(this.getCapabilities());
  }

  private applyHostContext(ctx: Partial<McpUiHostContext>): void {
    try {
      if (ctx.theme === 'dark' || ctx.theme === 'light') {
        applyDocumentTheme(ctx.theme);
        this.callbacks.onHostTheme(ctx.theme);
      }
      if (typeof ctx.locale === 'string' && ctx.locale.trim()) {
        this.callbacks.onHostLocale(ctx.locale.trim());
      }
      if (ctx.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
      if (ctx.styles?.css?.fonts) {
        applyHostFonts(ctx.styles.css.fonts);
      }
      // Inline conversation frames start at 150px height when autoResize is false;
      // report a comfortable studio height when maxHeight is provided.
      if (ctx.containerDimensions && 'maxHeight' in ctx.containerDimensions) {
        const rawMax = ctx.containerDimensions.maxHeight;
        const targetHeight =
          typeof rawMax === 'number' && Number.isFinite(rawMax)
            ? Math.max(360, Math.min(640, Math.floor(rawMax)))
            : 640;
        void this.app?.sendSizeChanged({ height: targetHeight });
      }
    } catch {
      // Ignore malformed host style payloads gracefully.
    }
  }

  private async callTool<T>(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    if (!this.app || !this.connected) {
      throw new Error('Standalone preview mode: MCP server unavailable');
    }
    const raw = await this.app.callServerTool(
      { name, arguments: args },
      { timeout: timeoutMs },
    );
    const err = parseToolError(raw as {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
    });
    if (err) throw new Error(err);
    const sc = raw.structuredContent as T | undefined;
    if (!sc) {
      throw new Error(`Empty structuredContent from ${name}`);
    }
    return sc;
  }

  listProjects(extraDir?: string, refreshCli = false): Promise<ListProjectsResult> {
    const args: Record<string, unknown> = { refreshCli };
    if (extraDir) args.extraDir = extraDir;
    return this.callTool<ListProjectsResult>('app_list_projects', args, 25_000);
  }

  loadProjectMeta(projectPath: string): Promise<ProjectMetaResult> {
    return this.callTool<ProjectMetaResult>('app_load_project_meta', { projectPath }, 90_000);
  }

  loadProjectChunk(loadId: string, chunkIndex: number): Promise<ProjectChunkResult> {
    return this.callTool<ProjectChunkResult>(
      'app_load_project_chunk',
      { loadId, chunkIndex },
      45_000,
    );
  }

  checkProjectChanged(projectPath: string, fingerprint: string): Promise<CheckChangedResult> {
    return this.callTool<CheckChangedResult>(
      'app_check_project_changed',
      { projectPath, fingerprint },
      12_000,
    );
  }

  saveAnnotations(
    projectId: string,
    projectPath: string,
    snapshot: AnnotationSnapshot,
  ): Promise<SaveAnnotationsResult> {
    return this.callTool<SaveAnnotationsResult>(
      'app_save_annotations',
      { projectId, projectPath, snapshot },
      20_000,
    );
  }

  saveSelection(
    projectId: string,
    projectPath: string,
    selection: SelectionInfo | null,
  ): Promise<SaveSelectionResult> {
    return this.callTool<SaveSelectionResult>(
      'app_save_selection',
      { projectId, projectPath, selection },
      10_000,
    );
  }

  cliStatus(): Promise<CliStatusResult> {
    return this.callTool<CliStatusResult>('app_cli_status', {}, 15_000);
  }

  cliAction(args: CliActionArgs): Promise<CliActionResult> {
    return this.callTool<CliActionResult>(
      'app_cli_action',
      args as unknown as Record<string, unknown>,
      180_000,
    );
  }

  exportCanvasImage(
    projectPath: string,
    fileName: string,
    format: 'png' | 'svg',
    dataBase64: string,
  ): Promise<ExportCanvasImageResult> {
    return this.callTool<ExportCanvasImageResult>(
      'app_export_canvas_image',
      { projectPath, fileName, format, dataBase64 },
      30_000,
    );
  }

  async sendMessage(text: string): Promise<boolean> {
    if (!this.app || !this.connected || !this.caps.canSendMessage) return false;
    const res = await this.app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text }],
    });
    return !res.isError;
  }

  async updateModelContext(text: string, label?: string): Promise<boolean> {
    if (!this.app || !this.connected || !this.caps.canUpdateContext) return false;
    const block = label
      ? { type: 'text' as const, text, _meta: { 'com.google.antigravity/ui': { label } } }
      : { type: 'text' as const, text };
    await this.app.updateModelContext({
      content: [block],
    });
    return true;
  }
}
