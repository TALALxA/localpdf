import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  Check,
  ImagePlus,
  Pencil,
  PenTool,
  RotateCcw,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import {
  deleteSavedSignature,
  importAndCleanSignatureImage,
  listSavedSignatures,
  pickImageFile,
  renameSavedSignature,
  saveSignatureDataUrl,
} from '../../lib/ipc';
import type { SavedSignatureItem } from '../../lib/types';
import { Modal } from '../common/Modal';

type SigTab = 'saved' | 'draw' | 'image';

const DEFAULT_INK_COLOR = '#0F172A';
const MAX_STROKE_UNDO = 25;

export function SignatureModal({
  onSelectSignature,
  onClose,
}: {
  onSelectSignature: (pngDataUrl: string) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const [saved, setSaved] = useState<SavedSignatureItem[]>([]);
  const [tab, setTab] = useState<SigTab>('draw');
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [canUndoStroke, setCanUndoStroke] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const hasDrawnRef = useRef(false);
  const undoStackRef = useRef<ImageData[]>([]);
  const pointsRef = useRef<{ x: number; y: number; t: number }[]>([]);
  const lastWidthRef = useRef<number>(3.8);

  const stopDrawing = useCallback(() => {
    drawingRef.current = false;
    pointsRef.current = [];
  }, []);

  useEffect(() => {
    let cancelled = false;
    listSavedSignatures()
      .then((items) => {
        if (cancelled) return;
        setSaved(items);
        if (items.length > 0) {
          setTab('saved');
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Ensure releasing the pointer outside the canvas or losing window focus always ends the stroke
  useEffect(() => {
    window.addEventListener('pointerup', stopDrawing);
    window.addEventListener('pointercancel', stopDrawing);
    window.addEventListener('blur', stopDrawing);
    return () => {
      window.removeEventListener('pointerup', stopDrawing);
      window.removeEventListener('pointercancel', stopDrawing);
      window.removeEventListener('blur', stopDrawing);
    };
  }, [stopDrawing]);

  const pushUndoSnapshot = () => {
    const c = canvasRef.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return;
    const snap = ctx.getImageData(0, 0, c.width, c.height);
    undoStackRef.current = [
      ...undoStackRef.current.slice(-(MAX_STROKE_UNDO - 1)),
      snap,
    ];
    setCanUndoStroke(true);
  };

  const handleUndoStroke = () => {
    const c = canvasRef.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx || undoStackRef.current.length === 0) return;
    const prev = undoStackRef.current[undoStackRef.current.length - 1];
    undoStackRef.current = undoStackRef.current.slice(0, -1);
    ctx.putImageData(prev, 0, 0);
    setCanUndoStroke(undoStackRef.current.length > 0);
    hasDrawnRef.current = canvasHasInk(prev);
  };

  const clearDrawCanvas = () => {
    const c = canvasRef.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return;
    if (hasDrawnRef.current) {
      pushUndoSnapshot();
    }
    ctx.clearRect(0, 0, c.width, c.height);
    hasDrawnRef.current = false;
  };

  const getCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current!;
    const rect = c.getBoundingClientRect();
    const rawX = ((e.clientX - rect.left) / rect.width) * c.width;
    const rawY = ((e.clientY - rect.top) / rect.height) * c.height;
    return {
      x: Math.max(0, Math.min(c.width, rawX)),
      y: Math.max(0, Math.min(c.height, rawY)),
      t: performance.now(),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    pushUndoSnapshot();
    drawingRef.current = true;
    hasDrawnRef.current = true;
    setErrMsg(null);
    const pt = getCanvasPoint(e);
    pointsRef.current = [pt];
    lastWidthRef.current = 3.8;

    const ctx = canvasRef.current?.getContext('2d');
    if (ctx) {
      ctx.fillStyle = DEFAULT_INK_COLOR;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 1.9, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || !canvasRef.current) return;
    if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
      stopDrawing();
      return;
    }
    const ctx = canvasRef.current.getContext('2d');
    if (!ctx) return;

    const pt = getCanvasPoint(e);
    const pts = pointsRef.current;
    const prev = pts[pts.length - 1];
    if (!prev) {
      pts.push(pt);
      return;
    }

    const dx = pt.x - prev.x;
    const dy = pt.y - prev.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1.5) return;

    const dt = Math.max(1, pt.t - prev.t);
    const velocity = dist / dt;
    const hasStylusPressure =
      e.pointerType === 'pen' && e.pressure > 0 && e.pressure <= 1;
    const targetWidth = hasStylusPressure
      ? 1.8 + e.pressure * 4.4
      : Math.max(2.1, Math.min(5.2, 5.1 - velocity * 1.45));
    const smoothWidth = lastWidthRef.current * 0.65 + targetWidth * 0.35;
    lastWidthRef.current = smoothWidth;

    pts.push(pt);

    ctx.strokeStyle = DEFAULT_INK_COLOR;
    ctx.lineWidth = smoothWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();

    if (pts.length === 2) {
      ctx.moveTo(pts[0].x, pts[0].y);
      ctx.lineTo(pts[1].x, pts[1].y);
    } else {
      const p0 = pts[pts.length - 3];
      const p1 = pts[pts.length - 2];
      const p2 = pts[pts.length - 1];
      const mid1x = (p0.x + p1.x) / 2;
      const mid1y = (p0.y + p1.y) / 2;
      const mid2x = (p1.x + p2.x) / 2;
      const mid2y = (p1.y + p2.y) / 2;
      ctx.moveTo(mid1x, mid1y);
      ctx.quadraticCurveTo(p1.x, p1.y, mid2x, mid2y);
    }
    ctx.stroke();
  };

  const handleSaveDrawn = async () => {
    if (!canvasRef.current || !hasDrawnRef.current) {
      setErrMsg('Draw your signature on the pad first.');
      return;
    }
    setBusy(true);
    setErrMsg(null);
    try {
      const dataUrl = canvasRef.current.toDataURL('image/png');
      const item = await saveSignatureDataUrl('Drawn Signature', dataUrl);
      onSelectSignature(item.pngDataUrl);
    } catch (err) {
      setErrMsg(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleUploadImage = async () => {
    const picked = await pickImageFile('Select Signature Image');
    if (!picked) return;
    setBusy(true);
    setErrMsg(null);
    try {
      const item = await importAndCleanSignatureImage('Image Signature', picked);
      onSelectSignature(item.pngDataUrl);
    } catch (err) {
      setErrMsg(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDeleteSaved = async (id: string) => {
    setErrMsg(null);
    try {
      await deleteSavedSignature(id);
      setConfirmDeleteId(null);
      setSaved((prev) => {
        const next = prev.filter((s) => s.id !== id);
        if (next.length === 0 && tab === 'saved') {
          setTab('draw');
        }
        return next;
      });
    } catch (err) {
      setErrMsg(`Could not delete signature: ${String(err)}`);
    }
  };

  const handleCommitRename = async (id: string) => {
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      setRenamingId(null);
      return;
    }
    setErrMsg(null);
    try {
      const updatedLabel = await renameSavedSignature(id, trimmed);
      setSaved((prev) =>
        prev.map((s) => (s.id === id ? { ...s, label: updatedLabel } : s))
      );
      setRenamingId(null);
    } catch (err) {
      setErrMsg(`Could not rename signature: ${String(err)}`);
    }
  };

  return (
    <Modal
      onClose={onClose}
      labelledBy={titleId}
      backdropClassName="bg-black/50 backdrop-blur-[2px] p-4 select-none"
      containerClassName="w-full max-w-lg rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden"
    >
      {/* Header */}
      <div className="px-5 py-3.5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
        <h3
          id={titleId}
          className="text-sm font-bold text-slate-900 dark:text-zinc-100"
        >
          Add Signature
        </h3>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close signature dialog"
          className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Mode Tabs */}
      <div className="px-5 pt-3 flex items-center gap-1.5 text-xs" role="tablist">
        {saved.length > 0 && (
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'saved'}
            onClick={() => setTab('saved')}
            className={`px-3 py-1.5 rounded-lg font-medium ${
              tab === 'saved'
                ? 'bg-rose-600 text-white'
                : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300'
            }`}
          >
            Saved ({saved.length})
          </button>
        )}
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'draw'}
          onClick={() => setTab('draw')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium ${
            tab === 'draw'
              ? 'bg-rose-600 text-white'
              : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300'
          }`}
        >
          <PenTool className="w-3.5 h-3.5" />
          <span>Draw</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'image'}
          onClick={() => setTab('image')}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium ${
            tab === 'image'
              ? 'bg-rose-600 text-white'
              : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300'
          }`}
        >
          <ImagePlus className="w-3.5 h-3.5" />
          <span>Upload Image</span>
        </button>
      </div>

      {/* Body */}
      <div className="p-5 space-y-4">
        {errMsg && (
          <p className="text-xs text-rose-600 dark:text-rose-400">{errMsg}</p>
        )}

        {tab === 'saved' && (
          <div className="space-y-2 max-h-64 overflow-y-auto">
            {saved.map((item) => {
              const isRenaming = renamingId === item.id;
              const isConfirmingDelete = confirmDeleteId === item.id;
              return (
                <div
                  key={item.id}
                  onClick={() => {
                    if (!isRenaming && !isConfirmingDelete) {
                      onSelectSignature(item.pngDataUrl);
                    }
                  }}
                  className="p-3 rounded-xl border border-slate-200 dark:border-zinc-800 hover:border-rose-500 bg-slate-50/70 dark:bg-zinc-950/60 space-y-2 cursor-pointer"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="h-12 flex-1 bg-white rounded-lg p-1.5 flex items-center justify-center border border-slate-200/70">
                      <img
                        src={item.pngDataUrl}
                        alt={item.label}
                        draggable={false}
                        className="max-h-full max-w-full object-contain"
                      />
                    </div>

                    {isConfirmingDelete ? (
                      <div
                        className="flex items-center gap-1 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => void handleConfirmDeleteSaved(item.id)}
                          className="px-2 py-1 rounded-md text-[11px] font-semibold bg-rose-600 hover:bg-rose-700 text-white"
                        >
                          Delete
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="px-2 py-1 rounded-md text-[11px] bg-slate-200 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div
                        className="flex items-center gap-0.5 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmDeleteId(null);
                            setRenamingId(item.id);
                            setRenameDraft(item.label);
                          }}
                          aria-label={`Rename ${item.label}`}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"
                          title="Rename signature"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRenamingId(null);
                            setConfirmDeleteId(item.id);
                          }}
                          aria-label={`Delete ${item.label}`}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600"
                          title="Delete saved signature"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    )}
                  </div>

                  {isRenaming ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleCommitRename(item.id);
                      }}
                      onClick={(e) => e.stopPropagation()}
                      className="flex items-center gap-1.5"
                    >
                      <input
                        type="text"
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.stopPropagation();
                            setRenamingId(null);
                          }
                        }}
                        autoFocus
                        aria-label="Signature label"
                        className="flex-1 px-2 py-1 rounded-md text-xs bg-white dark:bg-zinc-900 border border-slate-300 dark:border-zinc-700 focus:outline-none focus:border-rose-500"
                      />
                      <button
                        type="submit"
                        aria-label="Save signature label"
                        className="p-1 rounded-md bg-rose-600 text-white hover:bg-rose-700"
                      >
                        <Check className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setRenamingId(null)}
                        aria-label="Cancel rename"
                        className="p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </form>
                  ) : (
                    <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-zinc-400 px-0.5">
                      <span className="truncate font-medium">{item.label}</span>
                      <span className="shrink-0 text-[10px]">
                        Click to place
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Keep Draw canvas mounted across tab switches so unfinished strokes are preserved */}
        <div className={tab === 'draw' ? 'space-y-3' : 'hidden'}>
          <div className="relative rounded-xl border-2 border-dashed border-slate-300 dark:border-zinc-700 bg-white overflow-hidden">
            <canvas
              ref={canvasRef}
              width={760}
              height={240}
              draggable={false}
              onDragStart={(e) => e.preventDefault()}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={stopDrawing}
              onPointerCancel={stopDrawing}
              onPointerLeave={stopDrawing}
              className="w-full h-40 touch-none select-none cursor-crosshair block"
            />
            <div className="absolute top-2 right-2 flex items-center gap-1">
              <button
                type="button"
                disabled={!canUndoStroke}
                onClick={handleUndoStroke}
                aria-label="Undo last stroke"
                title="Undo last stroke"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 disabled:opacity-40 text-slate-600 text-[11px]"
              >
                <Undo2 className="w-3 h-3" />
                <span>Undo</span>
              </button>
              <button
                type="button"
                onClick={clearDrawCanvas}
                aria-label="Clear drawing pad"
                title="Clear drawing pad"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-600 text-[11px]"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Clear</span>
              </button>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={handleSaveDrawn}
            className="w-full py-2.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white"
          >
            {busy ? 'Saving...' : 'Save & Place Signature'}
          </button>
        </div>

        {tab === 'image' && (
          <div className="p-6 rounded-xl border border-dashed border-slate-300 dark:border-zinc-700 text-center space-y-3">
            <ImagePlus className="w-8 h-8 text-rose-500 mx-auto" />
            <p className="text-xs text-slate-600 dark:text-zinc-300">
              Upload a photo or scan of your handwritten signature on white
              paper. The background will be removed automatically.
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={handleUploadImage}
              className="px-4 py-2 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white"
            >
              {busy ? 'Cleaning Background...' : 'Choose Signature Image...'}
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}

function canvasHasInk(imageData: ImageData): boolean {
  const data = imageData.data;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] > 10) return true;
  }
  return false;
}
