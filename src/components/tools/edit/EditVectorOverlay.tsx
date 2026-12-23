import { CornerResizeHandles, getInkBounds } from './geometry';
import type { AnnotationItem, ResizeCorner } from './types';

interface EditVectorOverlayProps {
  activePage: number;
  currentPageAnnotations: AnnotationItem[];
  selectedIds: Set<string>;
  selectedAnnotationItem: AnnotationItem | undefined;
  draftInkPoints: [number, number][] | null;
  markupColor: string;
  strokeWidthPts: number;
  beginInkGesture: (
    e: React.PointerEvent,
    itemId: string,
    points: [number, number][]
  ) => void;
  beginShapeGesture: (
    e: React.PointerEvent,
    kind: 'move' | 'resize' | 'shapeStart' | 'shapeEnd',
    itemId: string,
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    corner?: ResizeCorner
  ) => void;
  beginItemGesture: (
    e: React.PointerEvent,
    kind: 'move' | 'resize',
    targetType: 'text' | 'image' | 'textMarkup',
    itemId: string,
    left: number,
    top: number,
    width: number,
    height: number,
    corner?: ResizeCorner
  ) => void;
}

/**
 * Renders vector SVG annotations (freehand ink, boxes, circles, lines, arrows),
 * selection/endpoint handles, and text markup overlays (highlight, underline, strikeout).
 */
export function EditVectorOverlay({
  activePage,
  currentPageAnnotations,
  selectedIds,
  selectedAnnotationItem,
  draftInkPoints,
  markupColor,
  strokeWidthPts,
  beginInkGesture,
  beginShapeGesture,
  beginItemGesture,
}: EditVectorOverlayProps) {
  const isSingleSelected = selectedIds.size === 1;
  return (
    <>
      {/* 1. Vector SVG Layer for Freehand Ink & Shapes */}
      <svg
        viewBox="0 0 1000 1000"
        preserveAspectRatio="none"
        style={{ pointerEvents: 'none' }}
        className="absolute inset-0 z-10 w-full h-full"
      >
        {currentPageAnnotations.map((ann) => {
          const isSel = selectedIds.has(ann.id);
          if (ann.kind === 'freehandInk') {
            const d = ann.points
              .map(
                ([x, y], idx) =>
                  `${idx === 0 ? 'M' : 'L'} ${x * 1000} ${y * 1000}`
              )
              .join(' ');
            const sw = ann.strokeWidthPts * 1.6;
            return (
              <g
                key={ann.id}
                onPointerDown={(e) => beginInkGesture(e, ann.id, ann.points)}
                className="cursor-move"
              >
                <path
                  d={d}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={Math.max(18, sw + 14)}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ pointerEvents: 'stroke' }}
                />
                <path
                  d={d}
                  fill="none"
                  stroke={ann.colorHex}
                  strokeWidth={sw}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ pointerEvents: 'none' }}
                  className={isSel ? 'opacity-85' : ''}
                />
              </g>
            );
          }
          if (ann.kind === 'shape') {
            const x1 = ann.startX * 1000;
            const y1 = ann.startY * 1000;
            const x2 = ann.endX * 1000;
            const y2 = ann.endY * 1000;
            const sw = ann.strokeWidthPts * 1.6;
            const hitW = Math.max(18, sw + 14);

            if (ann.shapeType === 'rectangle') {
              const rx = Math.min(x1, x2);
              const ry = Math.min(y1, y2);
              const rw = Math.abs(x2 - x1);
              const rh = Math.abs(y2 - y1);
              return (
                <g
                  key={ann.id}
                  onPointerDown={(e) =>
                    beginShapeGesture(
                      e,
                      'move',
                      ann.id,
                      ann.startX,
                      ann.startY,
                      ann.endX,
                      ann.endY
                    )
                  }
                  className="cursor-move"
                >
                  <rect
                    x={rx}
                    y={ry}
                    width={rw}
                    height={rh}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={hitW}
                    style={{ pointerEvents: 'stroke' }}
                  />
                  <rect
                    x={rx}
                    y={ry}
                    width={rw}
                    height={rh}
                    fill={ann.fillColorHex ?? 'none'}
                    stroke={ann.strokeColorHex}
                    strokeWidth={sw}
                    style={{ pointerEvents: 'none' }}
                  />
                </g>
              );
            }
            if (ann.shapeType === 'ellipse') {
              const cx = (x1 + x2) / 2;
              const cy = (y1 + y2) / 2;
              const erx = Math.abs(x2 - x1) / 2;
              const ery = Math.abs(y2 - y1) / 2;
              return (
                <g
                  key={ann.id}
                  onPointerDown={(e) =>
                    beginShapeGesture(
                      e,
                      'move',
                      ann.id,
                      ann.startX,
                      ann.startY,
                      ann.endX,
                      ann.endY
                    )
                  }
                  className="cursor-move"
                >
                  <ellipse
                    cx={cx}
                    cy={cy}
                    rx={erx}
                    ry={ery}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={hitW}
                    style={{ pointerEvents: 'stroke' }}
                  />
                  <ellipse
                    cx={cx}
                    cy={cy}
                    rx={erx}
                    ry={ery}
                    fill={ann.fillColorHex ?? 'none'}
                    stroke={ann.strokeColorHex}
                    strokeWidth={sw}
                    style={{ pointerEvents: 'none' }}
                  />
                </g>
              );
            }
            return (
              <g
                key={ann.id}
                onPointerDown={(e) =>
                  beginShapeGesture(
                    e,
                    'move',
                    ann.id,
                    ann.startX,
                    ann.startY,
                    ann.endX,
                    ann.endY
                  )
                }
                className="cursor-move"
              >
                <line
                  x1={x1}
                  y1={y1}
                  x2={x2}
                  y2={y2}
                  stroke="transparent"
                  strokeWidth={hitW}
                  strokeLinecap="round"
                  style={{ pointerEvents: 'stroke' }}
                />
                <line
                  x1={x1}
                  y1={y1}
                  x2={x2}
                  y2={y2}
                  stroke={ann.strokeColorHex}
                  strokeWidth={sw}
                  strokeLinecap="round"
                  style={{ pointerEvents: 'none' }}
                />
                {ann.shapeType === 'arrow' &&
                  (() => {
                    const angle = Math.atan2(y2 - y1, x2 - x1);
                    const hLen = 18;
                    const wx1 = x2 + hLen * Math.cos(angle + Math.PI - 0.48);
                    const wy1 = y2 + hLen * Math.sin(angle + Math.PI - 0.48);
                    const wx2 = x2 + hLen * Math.cos(angle + Math.PI + 0.48);
                    const wy2 = y2 + hLen * Math.sin(angle + Math.PI + 0.48);
                    const pts = `${wx1},${wy1} ${x2},${y2} ${wx2},${wy2}`;
                    return (
                      <>
                        <polyline
                          points={pts}
                          fill="none"
                          stroke="transparent"
                          strokeWidth={hitW}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          style={{ pointerEvents: 'stroke' }}
                        />
                        <polyline
                          points={pts}
                          fill="none"
                          stroke={ann.strokeColorHex}
                          strokeWidth={sw}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          style={{ pointerEvents: 'none' }}
                        />
                      </>
                    );
                  })()}
              </g>
            );
          }
          return null;
        })}

        {/* Live Draft Ink Stroke while drawing */}
        {draftInkPoints && draftInkPoints.length >= 2 && (
          <path
            d={draftInkPoints
              .map(
                ([x, y], idx) =>
                  `${idx === 0 ? 'M' : 'L'} ${x * 1000} ${y * 1000}`
              )
              .join(' ')}
            fill="none"
            stroke={markupColor}
            strokeWidth={strokeWidthPts * 1.6}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
      </svg>

      {/* Multi-select outlines for selected shapes & ink when >1 item is selected */}
      {selectedIds.size > 1 &&
        currentPageAnnotations
          .filter((ann) => selectedIds.has(ann.id) && ann.kind !== 'textMarkup')
          .map((ann) => {
            if (ann.kind === 'freehandInk') {
              const { minX, minY, maxX, maxY } = getInkBounds(ann.points);
              const pad = 0.008;
              const left = Math.max(0, minX - pad);
              const top = Math.max(0, minY - pad);
              const width = Math.min(1 - left, maxX - minX + pad * 2);
              const height = Math.min(1 - top, maxY - minY + pad * 2);
              return (
                <div
                  key={`sel-${ann.id}`}
                  style={{
                    left: `${left * 100}%`,
                    top: `${top * 100}%`,
                    width: `${Math.max(0.02, width) * 100}%`,
                    height: `${Math.max(0.02, height) * 100}%`,
                  }}
                  className="absolute z-20 border border-dashed border-rose-500 rounded pointer-events-none"
                />
              );
            }
            if (ann.kind === 'shape') {
              const minX = Math.min(ann.startX, ann.endX);
              const minY = Math.min(ann.startY, ann.endY);
              const w = Math.max(0.015, Math.abs(ann.endX - ann.startX));
              const h = Math.max(0.015, Math.abs(ann.endY - ann.startY));
              return (
                <div
                  key={`sel-${ann.id}`}
                  style={{
                    left: `${minX * 100}%`,
                    top: `${minY * 100}%`,
                    width: `${w * 100}%`,
                    height: `${h * 100}%`,
                  }}
                  className="absolute z-20 border border-dashed border-rose-500 pointer-events-none"
                />
              );
            }
            return null;
          })}

      {/* Selection & Resize/Endpoint Handles for Single Selected Vector Shapes & Freehand Ink */}
      {isSingleSelected &&
        selectedAnnotationItem &&
        selectedAnnotationItem.pageIndex === activePage &&
        selectedAnnotationItem.kind === 'freehandInk' &&
        (() => {
          const { minX, minY, maxX, maxY } = getInkBounds(
            selectedAnnotationItem.points
          );
          const pad = 0.008;
          const left = Math.max(0, minX - pad);
          const top = Math.max(0, minY - pad);
          const width = Math.min(1 - left, maxX - minX + pad * 2);
          const height = Math.min(1 - top, maxY - minY + pad * 2);
          return (
            <div
              style={{
                left: `${left * 100}%`,
                top: `${top * 100}%`,
                width: `${Math.max(0.02, width) * 100}%`,
                height: `${Math.max(0.02, height) * 100}%`,
              }}
              onPointerDown={(e) =>
                beginInkGesture(
                  e,
                  selectedAnnotationItem.id,
                  selectedAnnotationItem.points
                )
              }
              className="absolute z-20 border border-dashed border-rose-500 rounded cursor-move"
            />
          );
        })()}

      {isSingleSelected &&
        selectedAnnotationItem &&
        selectedAnnotationItem.pageIndex === activePage &&
        selectedAnnotationItem.kind === 'shape' &&
        (selectedAnnotationItem.shapeType === 'line' ||
        selectedAnnotationItem.shapeType === 'arrow' ? (
          <>
            <div
              style={{
                left: `${selectedAnnotationItem.startX * 100}%`,
                top: `${selectedAnnotationItem.startY * 100}%`,
              }}
              onPointerDown={(e) =>
                beginShapeGesture(
                  e,
                  'shapeStart',
                  selectedAnnotationItem.id,
                  selectedAnnotationItem.startX,
                  selectedAnnotationItem.startY,
                  selectedAnnotationItem.endX,
                  selectedAnnotationItem.endY
                )
              }
              title="Drag start point"
              className="absolute z-30 -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-rose-600 border-2 border-white shadow cursor-grab active:cursor-grabbing"
            />
            <div
              style={{
                left: `${selectedAnnotationItem.endX * 100}%`,
                top: `${selectedAnnotationItem.endY * 100}%`,
              }}
              onPointerDown={(e) =>
                beginShapeGesture(
                  e,
                  'shapeEnd',
                  selectedAnnotationItem.id,
                  selectedAnnotationItem.startX,
                  selectedAnnotationItem.startY,
                  selectedAnnotationItem.endX,
                  selectedAnnotationItem.endY
                )
              }
              title="Drag end point"
              className="absolute z-30 -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-rose-600 border-2 border-white shadow cursor-grab active:cursor-grabbing"
            />
          </>
        ) : (
          (() => {
            const minX = Math.min(
              selectedAnnotationItem.startX,
              selectedAnnotationItem.endX
            );
            const minY = Math.min(
              selectedAnnotationItem.startY,
              selectedAnnotationItem.endY
            );
            const w = Math.abs(
              selectedAnnotationItem.endX - selectedAnnotationItem.startX
            );
            const h = Math.abs(
              selectedAnnotationItem.endY - selectedAnnotationItem.startY
            );
            return (
              <div
                style={{
                  left: `${minX * 100}%`,
                  top: `${minY * 100}%`,
                  width: `${w * 100}%`,
                  height: `${h * 100}%`,
                }}
                className="absolute z-20 border border-dashed border-rose-500 pointer-events-none"
              >
                <CornerResizeHandles
                  onStartResize={(e, corner) =>
                    beginShapeGesture(
                      e,
                      'resize',
                      selectedAnnotationItem.id,
                      selectedAnnotationItem.startX,
                      selectedAnnotationItem.startY,
                      selectedAnnotationItem.endX,
                      selectedAnnotationItem.endY,
                      corner
                    )
                  }
                />
              </div>
            );
          })()
        ))}

      {/* 2. Text Markup Annotations (Highlight, Underline, Strikethrough) */}
      {currentPageAnnotations.map((ann) => {
        const isSel = selectedIds.has(ann.id);
        if (ann.kind === 'textMarkup') {
          return (
            <div
              key={ann.id}
              style={{
                left: `${ann.left * 100}%`,
                top: `${ann.top * 100}%`,
                width: `${ann.width * 100}%`,
                height: `${ann.height * 100}%`,
                backgroundColor:
                  ann.markupType === 'highlight'
                    ? `${ann.colorHex}58`
                    : 'transparent',
                borderBottom:
                  ann.markupType === 'underline'
                    ? `2.5px solid ${ann.colorHex}`
                    : undefined,
              }}
              onPointerDown={(e) =>
                beginItemGesture(
                  e,
                  'move',
                  'textMarkup',
                  ann.id,
                  ann.left,
                  ann.top,
                  ann.width,
                  ann.height
                )
              }
              className={`absolute z-15 cursor-move ${
                isSel
                  ? 'ring-2 ring-rose-500'
                  : 'hover:ring-1 hover:ring-rose-400/70'
              }`}
            >
              {ann.markupType === 'strikeout' && (
                <div
                  style={{ backgroundColor: ann.colorHex }}
                  className="w-full h-[2.5px] absolute top-1/2 -translate-y-1/2 pointer-events-none"
                />
              )}
              {isSel && isSingleSelected && (
                <CornerResizeHandles
                  small
                  onStartResize={(e, corner) =>
                    beginItemGesture(
                      e,
                      'resize',
                      'textMarkup',
                      ann.id,
                      ann.left,
                      ann.top,
                      ann.width,
                      ann.height,
                      corner
                    )
                  }
                />
              )}
            </div>
          );
        }
        return null;
      })}
    </>
  );
}
