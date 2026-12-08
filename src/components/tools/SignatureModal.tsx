import { useEffect, useRef, useState } from 'react';
import {
  ImagePlus,
  PenTool,
  RotateCcw,
  Trash2,
  Type,
  X,
} from 'lucide-react';
import {
  deleteSavedSignature,
  importAndCleanSignatureImage,
  listSavedSignatures,
  pickImageFile,
  saveSignatureDataUrl,
} from '../../lib/ipc';
import type { SavedSignatureItem } from '../../lib/types';

type SigTab = 'saved' | 'draw' | 'type' | 'image';

const SIGNATURE_FONTS = [
  { name: 'Dancing Script', label: 'Classic Cursive' },
  { name: 'Great Vibes', label: 'Formal Script' },
  { name: 'Caveat', label: 'Casual Handwritten' },
];

const INK_COLORS = [
  { hex: '#0F172A', label: 'Black Ink' },
  { hex: '#1D4ED8', label: 'Blue Ink' },
  { hex: '#334155', label: 'Charcoal' },
];

export function SignatureModal({
  onSelectSignature,
  onClose,
}: {
  onSelectSignature: (pngDataUrl: string) => void;
  onClose: () => void;
}) {
  const [saved, setSaved] = useState<SavedSignatureItem[]>([]);
  const [tab, setTab] = useState<SigTab>('draw');
  const [inkColor, setInkColor] = useState('#0F172A');
  const [typedText, setTypedText] = useState('');
  const [selectedFont, setSelectedFont] = useState(SIGNATURE_FONTS[0].name);
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const hasDrawnRef = useRef(false);
  const pointsRef = useRef<{ x: number; y: number; t: number }[]>([]);
  const lastWidthRef = useRef<number>(3.8);

  useEffect(() => {
    listSavedSignatures()
      .then((items) => {
        setSaved(items);
        if (items.length > 0) {
          setTab('saved');
        }
      })
      .catch(() => {});
  }, []);

  const clearDrawCanvas = () => {
    const c = canvasRef.current;
    if (!c) return;
    const ctx = c.getContext('2d');
    ctx?.clearRect(0, 0, c.width, c.height);
    hasDrawnRef.current = false;
  };

  const getCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current!;
    const rect = c.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * c.width,
      y: ((e.clientY - rect.top) / rect.height) * c.height,
      t: performance.now(),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    drawingRef.current = true;
    hasDrawnRef.current = true;
    const pt = getCanvasPoint(e);
    pointsRef.current = [pt];
    lastWidthRef.current = 3.8;

    const ctx = canvasRef.current?.getContext('2d');
    if (ctx) {
      ctx.fillStyle = inkColor;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 1.9, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || !canvasRef.current) return;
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
    const velocity = dist / dt; // px per ms
    // Stylus pressure if available (>0 && !== 0.5 mouse default), otherwise smooth velocity curve
    const hasStylusPressure =
      e.pointerType === 'pen' && e.pressure > 0 && e.pressure <= 1;
    const targetWidth = hasStylusPressure
      ? 1.8 + e.pressure * 4.4
      : Math.max(2.1, Math.min(5.2, 5.1 - velocity * 1.45));
    const smoothWidth = lastWidthRef.current * 0.65 + targetWidth * 0.35;
    lastWidthRef.current = smoothWidth;

    pts.push(pt);

    ctx.strokeStyle = inkColor;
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

  const handlePointerUp = () => {
    drawingRef.current = false;
    pointsRef.current = [];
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

  const handleSaveTyped = async () => {
    const trimmed = typedText.trim();
    if (!trimmed) {
      setErrMsg('Type your name or initials first.');
      return;
    }
    setBusy(true);
    setErrMsg(null);
    try {
      if (typeof document !== 'undefined' && 'fonts' in document) {
        try {
          await document.fonts.load(`108px "${selectedFont}"`);
        } catch {
          // Proceed with fallback if font face API reports warning
        }
      }
      const offscreen = document.createElement('canvas');
      offscreen.width = 900;
      offscreen.height = 260;
      const ctx = offscreen.getContext('2d')!;
      ctx.clearRect(0, 0, offscreen.width, offscreen.height);
      ctx.fillStyle = inkColor;
      ctx.font = `108px "${selectedFont}", cursive`;
      ctx.textBaseline = 'middle';
      ctx.fillText(trimmed, 36, 132);

      const dataUrl = offscreen.toDataURL('image/png');
      const item = await saveSignatureDataUrl(trimmed, dataUrl);
      onSelectSignature(item.pngDataUrl);
    } catch (err) {
      setErrMsg(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleUploadImage = async () => {
    const picked = await pickImageFile('Upload Signature Image (Paper Background Auto-Removed)');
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

  const handleDeleteSaved = async (id: string) => {
    await deleteSavedSignature(id);
    setSaved((prev) => prev.filter((s) => s.id !== id));
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center p-4">
      <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-900 dark:text-zinc-100">
            Visual E-Signature (100% Local)
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mode Tabs */}
        <div className="px-5 pt-3 flex items-center gap-1.5 text-xs">
          {saved.length > 0 && (
            <button
              type="button"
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
            onClick={() => setTab('type')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium ${
              tab === 'type'
                ? 'bg-rose-600 text-white'
                : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300'
            }`}
          >
            <Type className="w-3.5 h-3.5" />
            <span>Type</span>
          </button>
          <button
            type="button"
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
              {saved.map((item) => (
                <div
                  key={item.id}
                  onClick={() => onSelectSignature(item.pngDataUrl)}
                  className="p-3 rounded-xl border border-slate-200 dark:border-zinc-800 hover:border-rose-500 bg-slate-50/70 dark:bg-zinc-950/60 flex items-center justify-between gap-3 cursor-pointer"
                >
                  <div className="h-12 flex-1 bg-white rounded-lg p-1.5 flex items-center justify-center border border-slate-200/70">
                    <img
                      src={item.pngDataUrl}
                      alt={item.label}
                      className="max-h-full max-w-full object-contain"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDeleteSaved(item.id);
                    }}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600"
                    title="Delete saved signature"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {(tab === 'draw' || tab === 'type') && (
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-500">Ink color:</span>
              <div className="flex items-center gap-2">
                {INK_COLORS.map((c) => (
                  <button
                    key={c.hex}
                    type="button"
                    onClick={() => setInkColor(c.hex)}
                    title={c.label}
                    style={{ backgroundColor: c.hex }}
                    className={`w-5 h-5 rounded-full ${
                      inkColor === c.hex
                        ? 'ring-2 ring-offset-2 ring-rose-500 dark:ring-offset-zinc-900'
                        : ''
                    }`}
                  />
                ))}
              </div>
            </div>
          )}

          {tab === 'draw' && (
            <div className="space-y-3">
              <div className="relative rounded-xl border-2 border-dashed border-slate-300 dark:border-zinc-700 bg-white overflow-hidden">
                <canvas
                  ref={canvasRef}
                  width={760}
                  height={240}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerUp}
                  className="w-full h-40 touch-none cursor-crosshair block"
                />
                <button
                  type="button"
                  onClick={clearDrawCanvas}
                  className="absolute top-2 right-2 inline-flex items-center gap-1 px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-600 text-[11px]"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Clear</span>
                </button>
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
          )}

          {tab === 'type' && (
            <div className="space-y-3">
              <input
                type="text"
                value={typedText}
                onChange={(e) => setTypedText(e.target.value)}
                placeholder="Type your full name or initials"
                autoFocus
                className="w-full px-3 py-2 rounded-lg text-sm bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 focus:outline-none focus:border-rose-500"
              />
              <div className="grid grid-cols-1 gap-2">
                {SIGNATURE_FONTS.map((f) => (
                  <button
                    key={f.name}
                    type="button"
                    onClick={() => setSelectedFont(f.name)}
                    className={`p-3 rounded-xl border text-left bg-white flex items-center justify-between ${
                      selectedFont === f.name
                        ? 'border-rose-500 ring-1 ring-rose-500'
                        : 'border-slate-200'
                    }`}
                  >
                    <span
                      style={{
                        fontFamily: `"${f.name}", cursive`,
                        color: inkColor,
                      }}
                      className="text-2xl truncate pr-2"
                    >
                      {typedText.trim() || 'Your Signature'}
                    </span>
                    <span className="text-[10px] text-slate-400 shrink-0">
                      {f.label}
                    </span>
                  </button>
                ))}
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={handleSaveTyped}
                className="w-full py-2.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white"
              >
                {busy ? 'Saving...' : 'Save & Place Signature'}
              </button>
            </div>
          )}

          {tab === 'image' && (
            <div className="p-6 rounded-xl border border-dashed border-slate-300 dark:border-zinc-700 text-center space-y-3">
              <ImagePlus className="w-8 h-8 text-rose-500 mx-auto" />
              <p className="text-xs text-slate-600 dark:text-zinc-300">
                Upload a photo or scan of your handwritten signature on white
                paper. LocalPDF automatically removes the paper background into
                a crisp transparent signature.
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
      </div>
    </div>
  );
}
