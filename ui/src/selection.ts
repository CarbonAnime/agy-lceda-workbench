import type { RenderObject } from '../../vendor/easyeda-viewer/src/embed';
import { collectAttrs, resolveAttrRef } from '../../vendor/easyeda-viewer/src/core/model';
import type { OpenedDoc, Rec } from '../../vendor/easyeda-viewer/src/core/types';
import type { SelectionInfo } from './types';

function readStringAttr(map: Record<string, string>, keys: string[]): string | null {
  for (const k of keys) {
    const raw = map[k];
    if (raw !== undefined && raw !== '') {
      const resolved = resolveAttrRef(map, raw);
      if (resolved && resolved.trim()) return resolved.trim();
    }
  }
  return null;
}

function readInlineAttrs(rec: Rec): Record<string, string> {
  const out: Record<string, string> = {};
  const data = rec.data ?? {};
  const maps = [data.attrsMap, data.attrs];
  for (const src of maps) {
    if (!src) continue;
    if (Array.isArray(src)) {
      for (const item of src) {
        if (item && typeof item === 'object' && typeof item.key === 'string' && item.value != null) {
          const val = String(item.value).trim();
          if (val && !(item.key in out)) out[item.key] = val;
        }
      }
    } else if (typeof src === 'object') {
      for (const [k, v] of Object.entries(src)) {
        if (v != null && typeof v !== 'object' && !(k in out)) {
          const val = String(v).trim();
          if (val) out[k] = val;
        }
      }
    }
  }
  return out;
}

function getActiveOpenedDoc(): OpenedDoc | null {
  const win = window as unknown as { __ev?: { shell?: { currentOpened?: OpenedDoc | null } } };
  return win.__ev?.shell?.currentOpened ?? null;
}

export function extractSelectionInfo(
  obj: RenderObject | null,
  docCtx: { documentId: string | null; documentTitle: string | null; docType: string | null },
): SelectionInfo | null {
  if (!obj) return null;
  const rec = obj.rec;
  const data = rec?.data ?? {};
  const attrs: Record<string, string> = {};

  // Prefer viewer's authoritative attribute resolver when the opened doc is available.
  const opened = getActiveOpenedDoc();
  if (opened && rec) {
    try {
      for (const entry of collectAttrs(rec, opened, { libAttrs: true })) {
        if (entry.key && entry.value !== undefined && entry.value !== '') {
          const resolved = resolveAttrRef(
            Object.fromEntries([...Object.entries(attrs), [entry.key, entry.value]]),
            entry.value,
          );
          attrs[entry.key] = String(resolved ?? entry.value).slice(0, 500);
        }
      }
    } catch {
      // Fallback gracefully to inline attrs below.
    }
  }

  for (const [k, v] of Object.entries(readInlineAttrs(rec))) {
    if (!(k in attrs)) attrs[k] = v.slice(0, 500);
  }

  // Also capture common direct record fields if missing from attrs.
  const scalarFields: Array<[string, unknown]> = [
    ['Type', rec?.type],
    ['Designator', data.designator],
    ['Net', data.netName ?? data.net],
    ['Layer', obj.layerKey ?? data.layerId ?? data.layer],
    ['Pad Number', data.num],
    ['Width', data.width ?? data.strokeWidth],
    ['Hole Diameter', data.holeDiameter],
    ['Via Diameter', data.viaDiameter],
    ['Rotation', data.rotation ?? data.angle],
  ];
  for (const [k, v] of scalarFields) {
    if (v !== undefined && v !== null && v !== '' && typeof v !== 'object' && !(k in attrs)) {
      attrs[k] = String(v).slice(0, 500);
    }
  }

  // Resolve any remaining ={Key} placeholders.
  for (const [k, v] of Object.entries(attrs)) {
    if (v.includes('{')) {
      const resolved = resolveAttrRef(attrs, v);
      if (resolved !== undefined) attrs[k] = resolved.slice(0, 500);
    }
  }

  const designator =
    readStringAttr(attrs, ['Designator', 'designator']) ??
    (typeof data.designator === 'string' && data.designator.trim() ? data.designator.trim() : null);
  const name = readStringAttr(attrs, ['Name', 'DeviceName', 'Component Name']) ?? (obj.title?.trim() || null);
  const value = readStringAttr(attrs, ['Value', 'Comment', 'Name']);
  const footprint = readStringAttr(attrs, ['Footprint', 'FootprintName', 'PCB Footprint']);
  const net =
    readStringAttr(attrs, ['Net', 'NetName', 'netName']) ??
    (typeof data.netName === 'string' && data.netName.trim()
      ? data.netName.trim()
      : typeof data.net === 'string' && data.net.trim()
        ? data.net.trim()
        : null);
  const layer =
    obj.layerKey ??
    (data.layerId !== undefined && data.layerId !== null ? String(data.layerId) : null) ??
    readStringAttr(attrs, ['Layer']);

  const bbox = obj.bbox
    ? {
        x: Math.round(obj.bbox.minX * 100) / 100,
        y: Math.round(obj.bbox.minY * 100) / 100,
        width: Math.round(Math.max(0, obj.bbox.maxX - obj.bbox.minX) * 100) / 100,
        height: Math.round(Math.max(0, obj.bbox.maxY - obj.bbox.minY) * 100) / 100,
      }
    : null;

  return {
    documentId: docCtx.documentId,
    documentTitle: docCtx.documentTitle,
    docType: docCtx.docType,
    kind: obj.kind || rec?.type || null,
    designator,
    name,
    net,
    layer,
    footprint,
    value,
    id: obj.id || rec?.id || null,
    bbox,
    attrs,
    updatedAt: new Date().toISOString(),
  };
}
