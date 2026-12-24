import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { renderPdfPageBlobUrl } from '../../lib/ipc';

interface LazyPdfThumbnailProps {
  docPath: string;
  pageIndex: number;
  targetWidthPx?: number;
  password?: string;
  stripOverlay?: boolean;
  reloadKey?: string | number;
  eager?: boolean;
  alt: string;
  className?: string;
  imgClassName?: string;
  imgStyle?: CSSProperties;
  placeholder?: ReactNode;
}

/**
 * Shared IntersectionObserver-backed PDF page thumbnail renderer.
 * Defers IPC rendering until the element nears the viewport and cleans up
 * created Object URLs via a ref (avoiding state mutations inside unmount cleanups).
 */
export function LazyPdfThumbnail({
  docPath,
  pageIndex,
  targetWidthPx = 180,
  password,
  stripOverlay = false,
  reloadKey,
  eager = false,
  alt,
  className = '',
  imgClassName = 'max-w-full max-h-full object-contain bg-white',
  imgStyle,
  placeholder,
}: LazyPdfThumbnailProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const activeUrlRef = useRef<string | null>(null);
  const [nearViewport, setNearViewport] = useState(eager);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    if (nearViewport) return;
    const el = containerRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNearViewport(true);
          obs.disconnect();
        }
      },
      { rootMargin: '320px 0px' }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [nearViewport]);

  useEffect(() => {
    if (!nearViewport) return;
    let cancelled = false;
    if (activeUrlRef.current) {
      URL.revokeObjectURL(activeUrlRef.current);
      activeUrlRef.current = null;
    }
    setBlobUrl(null);

    renderPdfPageBlobUrl(
      docPath,
      pageIndex,
      targetWidthPx,
      password,
      stripOverlay
    )
      .then((u) => {
        if (cancelled) {
          URL.revokeObjectURL(u);
          return;
        }
        const prev = activeUrlRef.current;
        activeUrlRef.current = u;
        setBlobUrl(u);
        if (prev && prev !== u) URL.revokeObjectURL(prev);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [nearViewport, docPath, pageIndex, targetWidthPx, password, stripOverlay, reloadKey]);

  useEffect(() => {
    return () => {
      if (activeUrlRef.current) {
        URL.revokeObjectURL(activeUrlRef.current);
        activeUrlRef.current = null;
      }
    };
  }, []);

  return (
    <div ref={containerRef} className={className}>
      {blobUrl ? (
        <img
          src={blobUrl}
          alt={alt}
          draggable={false}
          style={imgStyle}
          className={imgClassName}
        />
      ) : (
        placeholder ?? (
          <span className="text-[11px] text-slate-400">p.{pageIndex + 1}</span>
        )
      )}
    </div>
  );
}
