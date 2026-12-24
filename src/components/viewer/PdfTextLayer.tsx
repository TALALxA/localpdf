import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { getPdfPageTextLayer } from '../../lib/ipc';
import type { PdfPageTextSpan } from '../../lib/types';

interface PdfTextLayerProps {
  docPath: string;
  pageIndex: number;
  password?: string;
  innerWidthPx: number;
  innerHeightPx: number;
  inRenderWindow: boolean;
}

// Reusable hidden canvas for fast text width measurement so transparent spans align closely with glyphs
let measureCtx: CanvasRenderingContext2D | null = null;
function measureTextPx(text: string, fontSizePx: number): number {
  if (typeof document === 'undefined' || fontSizePx <= 0 || !text) return 0;
  if (!measureCtx) {
    const canvas = document.createElement('canvas');
    measureCtx = canvas.getContext('2d');
  }
  if (!measureCtx) return 0;
  measureCtx.font = `${fontSizePx}px sans-serif`;
  return measureCtx.measureText(text).width;
}

/**
 * Transparent selectable HTML text overlay aligned over the rendered PDF page image.
 * Mounted inside the rotated inner page container so zoom and temporary View Rotation
 * automatically apply without extra coordinate transforms.
 */
export const PdfTextLayer = memo(function PdfTextLayer({
  docPath,
  pageIndex,
  password,
  innerWidthPx,
  innerHeightPx,
  inRenderWindow,
}: PdfTextLayerProps) {
  const [spans, setSpans] = useState<PdfPageTextSpan[]>([]);
  const loadedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!inRenderWindow) {
      loadedKeyRef.current = null;
      setSpans([]);
      return;
    }

    const reqKey = `${docPath}|${pageIndex}|${password ?? ''}`;
    if (loadedKeyRef.current === reqKey) return;

    let cancelled = false;
    const timer = setTimeout(() => {
      getPdfPageTextLayer(docPath, pageIndex, password)
        .then((next) => {
          if (cancelled) return;
          loadedKeyRef.current = reqKey;
          setSpans(next);
        })
        .catch(() => {
          if (!cancelled) setSpans([]);
        });
    }, 110);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [inRenderWindow, docPath, pageIndex, password]);

  const positionedSpans = useMemo(() => {
    if (spans.length === 0 || innerWidthPx <= 0 || innerHeightPx <= 0) {
      return [];
    }
    return spans.map((span, idx) => {
      const boxW = Math.max(2, span.width * innerWidthPx);
      const boxH = Math.max(6, span.height * innerHeightPx);
      const fontSize = Math.max(5, boxH * 0.86);
      const measured = measureTextPx(span.text, fontSize);
      const scaleX =
        measured > 1 ? Math.min(2.2, Math.max(0.45, boxW / measured)) : 1;
      return {
        key: idx,
        span,
        fontSize,
        scaleX,
      };
    });
  }, [spans, innerWidthPx, innerHeightPx]);

  if (positionedSpans.length === 0) return null;

  return (
    <div
      className="absolute inset-0 overflow-hidden select-text cursor-text z-[5]"
      aria-hidden="false"
    >
      {positionedSpans.map(({ key, span, fontSize, scaleX }) => (
        <span
          key={key}
          dir={span.dir}
          style={{
            position: 'absolute',
            left: `${span.left * 100}%`,
            top: `${span.top * 100}%`,
            height: `${span.height * 100}%`,
            fontSize: `${fontSize}px`,
            lineHeight: 1,
            fontFamily: 'sans-serif',
            whiteSpace: 'pre',
            color: 'transparent',
            transformOrigin: span.dir === 'rtl' ? 'right top' : 'left top',
            transform: Math.abs(scaleX - 1) > 0.02 ? `scaleX(${scaleX})` : undefined,
          }}
          className="selection:bg-sky-500/35 selection:text-transparent"
        >
          {span.text}
          {'\n'}
        </span>
      ))}
    </div>
  );
});
