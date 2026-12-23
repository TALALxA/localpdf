import { getInkBounds, makeId } from './geometry';
import type {
  AddedImageItem,
  AddedTextItem,
  AnnotationItem,
  EditorSnapshot,
} from './types';

export interface NormBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface OverlayClipboardPayload {
  addedTexts: AddedTextItem[];
  addedImages: AddedImageItem[];
  annotations: AnnotationItem[];
}

export function getFontCss(fontFamily: string): string {
  switch (fontFamily) {
    case 'serif':
      return 'Georgia, "Times New Roman", serif';
    case 'mono':
      return 'Consolas, "Courier New", monospace';
    case 'calibri':
      return 'Calibri, "Segoe UI", system-ui, sans-serif';
    default:
      return 'Arial, Helvetica, sans-serif';
  }
}

export function getAnnotationBounds(ann: AnnotationItem): NormBounds {
  if (ann.kind === 'textMarkup') {
    return {
      left: ann.left,
      top: ann.top,
      right: ann.left + ann.width,
      bottom: ann.top + ann.height,
    };
  }
  if (ann.kind === 'shape') {
    return {
      left: Math.min(ann.startX, ann.endX),
      top: Math.min(ann.startY, ann.endY),
      right: Math.max(ann.startX, ann.endX),
      bottom: Math.max(ann.startY, ann.endY),
    };
  }
  const b = getInkBounds(ann.points);
  return { left: b.minX, top: b.minY, right: b.maxX, bottom: b.maxY };
}

export function rectsIntersect(a: NormBounds, b: NormBounds): boolean {
  return (
    a.left <= b.right &&
    a.right >= b.left &&
    a.top <= b.bottom &&
    a.bottom >= b.top
  );
}

/**
 * Returns IDs of all overlays on `pageIndex` whose bounds intersect `marquee`.
 */
export function findOverlaysInMarquee(
  snapshot: EditorSnapshot,
  pageIndex: number,
  marquee: NormBounds
): Set<string> {
  const hits = new Set<string>();
  for (const t of snapshot.addedTexts) {
    if (
      t.pageIndex === pageIndex &&
      rectsIntersect(marquee, {
        left: t.left,
        top: t.top,
        right: t.left + t.width,
        bottom: t.top + t.height,
      })
    ) {
      hits.add(t.id);
    }
  }
  for (const img of snapshot.addedImages) {
    if (
      img.pageIndex === pageIndex &&
      rectsIntersect(marquee, {
        left: img.left,
        top: img.top,
        right: img.left + img.width,
        bottom: img.top + img.height,
      })
    ) {
      hits.add(img.id);
    }
  }
  for (const ann of snapshot.annotations) {
    if (
      ann.pageIndex === pageIndex &&
      rectsIntersect(marquee, getAnnotationBounds(ann))
    ) {
      hits.add(ann.id);
    }
  }
  return hits;
}

/**
 * Translates all items in `selectedIds` from `baseSnapshot` by `(dx, dy)` in normalized page coordinates,
 * clamping the combined group bounding box inside `[0, 1]`.
 */
export function translateSnapshotSelection(
  baseSnapshot: EditorSnapshot,
  selectedIds: Set<string>,
  dx: number,
  dy: number
): EditorSnapshot {
  if (selectedIds.size === 0) return baseSnapshot;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const include = (b: NormBounds) => {
    if (b.left < minX) minX = b.left;
    if (b.top < minY) minY = b.top;
    if (b.right > maxX) maxX = b.right;
    if (b.bottom > maxY) maxY = b.bottom;
  };

  for (const t of baseSnapshot.addedTexts) {
    if (selectedIds.has(t.id)) {
      include({
        left: t.left,
        top: t.top,
        right: t.left + t.width,
        bottom: t.top + t.height,
      });
    }
  }
  for (const img of baseSnapshot.addedImages) {
    if (selectedIds.has(img.id)) {
      include({
        left: img.left,
        top: img.top,
        right: img.left + img.width,
        bottom: img.top + img.height,
      });
    }
  }
  for (const ann of baseSnapshot.annotations) {
    if (selectedIds.has(ann.id)) {
      include(getAnnotationBounds(ann));
    }
  }

  if (!Number.isFinite(minX)) return baseSnapshot;

  const cdx = Math.max(-minX, Math.min(1 - maxX, dx));
  const cdy = Math.max(-minY, Math.min(1 - maxY, dy));

  return {
    ...baseSnapshot,
    addedTexts: baseSnapshot.addedTexts.map((t) =>
      selectedIds.has(t.id)
        ? { ...t, left: t.left + cdx, top: t.top + cdy }
        : t
    ),
    addedImages: baseSnapshot.addedImages.map((img) =>
      selectedIds.has(img.id)
        ? { ...img, left: img.left + cdx, top: img.top + cdy }
        : img
    ),
    annotations: baseSnapshot.annotations.map((ann) => {
      if (!selectedIds.has(ann.id)) return ann;
      if (ann.kind === 'textMarkup') {
        return { ...ann, left: ann.left + cdx, top: ann.top + cdy };
      }
      if (ann.kind === 'shape') {
        return {
          ...ann,
          startX: ann.startX + cdx,
          startY: ann.startY + cdy,
          endX: ann.endX + cdx,
          endY: ann.endY + cdy,
        };
      }
      return {
        ...ann,
        points: ann.points.map(([px, py]) => [px + cdx, py + cdy] as [number, number]),
      };
    }),
  };
}

export function extractClipboardPayload(
  snapshot: EditorSnapshot,
  selectedIds: Set<string>
): OverlayClipboardPayload | null {
  if (selectedIds.size === 0) return null;
  const addedTexts = snapshot.addedTexts.filter((t) => selectedIds.has(t.id));
  const addedImages = snapshot.addedImages.filter((i) => selectedIds.has(i.id));
  const annotations = snapshot.annotations.filter((a) => selectedIds.has(a.id));
  if (
    addedTexts.length === 0 &&
    addedImages.length === 0 &&
    annotations.length === 0
  ) {
    return null;
  }
  return { addedTexts, addedImages, annotations };
}

export function cloneClipboardOntoPage(
  payload: OverlayClipboardPayload,
  targetPage: number,
  offsetX: number,
  offsetY: number
): {
  addedTexts: AddedTextItem[];
  addedImages: AddedImageItem[];
  annotations: AnnotationItem[];
  newIds: Set<string>;
} {
  const newIds = new Set<string>();

  const addedTexts = payload.addedTexts.map((t) => {
    const id = makeId(t.coverBackgroundHex ? 'cover' : 'txt');
    newIds.add(id);
    return {
      ...t,
      id,
      pageIndex: targetPage,
      left: Math.max(0, Math.min(1 - t.width, t.left + offsetX)),
      top: Math.max(0, Math.min(1 - t.height, t.top + offsetY)),
    };
  });

  const addedImages = payload.addedImages.map((img) => {
    const id = makeId(img.isSignature ? 'sig' : 'img');
    newIds.add(id);
    return {
      ...img,
      id,
      pageIndex: targetPage,
      left: Math.max(0, Math.min(1 - img.width, img.left + offsetX)),
      top: Math.max(0, Math.min(1 - img.height, img.top + offsetY)),
    };
  });

  const annotations: AnnotationItem[] = payload.annotations.map((ann) => {
    const id = makeId(ann.kind === 'freehandInk' ? 'ink' : ann.kind === 'shape' ? 'shp' : 'mk');
    newIds.add(id);
    if (ann.kind === 'textMarkup') {
      return {
        ...ann,
        id,
        pageIndex: targetPage,
        left: Math.max(0, Math.min(1 - ann.width, ann.left + offsetX)),
        top: Math.max(0, Math.min(1 - ann.height, ann.top + offsetY)),
      };
    }
    if (ann.kind === 'shape') {
      const b = getAnnotationBounds(ann);
      const cdx = Math.max(-b.left, Math.min(1 - b.right, offsetX));
      const cdy = Math.max(-b.top, Math.min(1 - b.bottom, offsetY));
      return {
        ...ann,
        id,
        pageIndex: targetPage,
        startX: ann.startX + cdx,
        startY: ann.startY + cdy,
        endX: ann.endX + cdx,
        endY: ann.endY + cdy,
      };
    }
    const b = getAnnotationBounds(ann);
    const cdx = Math.max(-b.left, Math.min(1 - b.right, offsetX));
    const cdy = Math.max(-b.top, Math.min(1 - b.bottom, offsetY));
    return {
      ...ann,
      id,
      pageIndex: targetPage,
      points: ann.points.map(([px, py]) => [px + cdx, py + cdy] as [number, number]),
    };
  });

  return { addedTexts, addedImages, annotations, newIds };
}
