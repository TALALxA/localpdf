import type { ResizeCorner } from './types';

export function getInkBounds(points: [number, number][]): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

export function computeCornerResize(
  corner: ResizeCorner,
  origLeft: number,
  origTop: number,
  origWidth: number,
  origHeight: number,
  dx: number,
  dy: number,
  minW: number,
  minH: number,
  lockAspect: boolean
): { left: number; top: number; width: number; height: number } {
  const origRight = origLeft + origWidth;
  const origBottom = origTop + origHeight;
  const moveLeft = corner === 'nw' || corner === 'sw';
  const moveTop = corner === 'nw' || corner === 'ne';

  let left = moveLeft
    ? Math.max(0, Math.min(origRight - minW, origLeft + dx))
    : origLeft;
  const right = moveLeft
    ? origRight
    : Math.max(origLeft + minW, Math.min(1, origRight + dx));
  let top = moveTop
    ? Math.max(0, Math.min(origBottom - minH, origTop + dy))
    : origTop;
  const bottom = moveTop
    ? origBottom
    : Math.max(origTop + minH, Math.min(1, origBottom + dy));

  let width = right - left;
  let height = bottom - top;

  if (lockAspect && origWidth > 0.0001 && origHeight > 0.0001) {
    const ratio = origHeight / origWidth;
    const maxAvailHeight = moveTop ? origBottom : 1 - origTop;
    const maxAvailWidth = moveLeft ? origRight : 1 - origLeft;

    let targetH = width * ratio;
    if (targetH > maxAvailHeight) {
      targetH = maxAvailHeight;
      width = Math.max(minW, Math.min(maxAvailWidth, targetH / ratio));
    }
    if (targetH < minH) {
      targetH = minH;
      width = Math.max(minW, Math.min(maxAvailWidth, targetH / ratio));
    }
    height = targetH;

    if (moveLeft) {
      left = origRight - width;
    }
    if (moveTop) {
      top = origBottom - height;
    }
  }

  return { left, top, width, height };
}

const RESIZE_CORNERS: { id: ResizeCorner; pos: string; cursor: string }[] = [
  { id: 'nw', pos: '-top-1.5 -left-1.5', cursor: 'cursor-nwse-resize' },
  { id: 'ne', pos: '-top-1.5 -right-1.5', cursor: 'cursor-nesw-resize' },
  { id: 'sw', pos: '-bottom-1.5 -left-1.5', cursor: 'cursor-nesw-resize' },
  { id: 'se', pos: '-bottom-1.5 -right-1.5', cursor: 'cursor-nwse-resize' },
];

export function CornerResizeHandles({
  onStartResize,
  small = false,
}: {
  onStartResize: (e: React.PointerEvent, corner: ResizeCorner) => void;
  small?: boolean;
}) {
  const sizeClass = small ? 'w-3 h-3' : 'w-3.5 h-3.5';
  return (
    <>
      {RESIZE_CORNERS.map((c) => (
        <div
          key={c.id}
          onPointerDown={(e) => onStartResize(e, c.id)}
          title="Drag to resize"
          className={`pointer-events-auto absolute ${c.pos} ${sizeClass} rounded-full bg-rose-600 border-2 border-white shadow ${c.cursor}`}
        />
      ))}
    </>
  );
}

export function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function measureImageDimensions(
  dataUrl: string
): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const img = new window.Image();
    img.onload = () => {
      resolve({
        width: Math.max(1, img.naturalWidth),
        height: Math.max(1, img.naturalHeight),
      });
    };
    img.onerror = () => resolve({ width: 300, height: 120 });
    img.src = dataUrl;
  });
}

export function rotateDataUrl90Cw(dataUrl: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new window.Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = Math.max(1, img.naturalHeight);
      c.height = Math.max(1, img.naturalWidth);
      const ctx = c.getContext('2d');
      if (!ctx) {
        resolve(dataUrl);
        return;
      }
      ctx.translate(c.width, 0);
      ctx.rotate(Math.PI / 2);
      ctx.drawImage(img, 0, 0);
      resolve(c.toDataURL('image/png'));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}
