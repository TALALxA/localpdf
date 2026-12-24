import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  CheckSquare,
  Copy,
  Italic,
  RotateCw,
  Trash2,
  X,
} from 'lucide-react';
import { rotateDataUrl90Cw } from './geometry';
import {
  COLOR_PRESETS,
  FONT_FAMILIES,
  type AddedImageItem,
  type AddedTextItem,
  type AnnotationItem,
  type EditorPrimaryMode,
  type EditorSnapshot,
  type MarkupSubTool,
} from './types';

interface EditInspectorBarProps {
  selectedCount: number;
  selectedTextItem: AddedTextItem | null;
  selectedImageItem: AddedImageItem | null;
  selectedAnnotationItem: AnnotationItem | null;
  activePageWidthPts: number;
  activePageHeightPts: number;
  mode: EditorPrimaryMode;
  formFieldCount: number;
  selectedFontSizeInput: string;
  onSelectedFontSizeInputChange: (val: string) => void;
  defaultFontFamily: string;
  onDefaultFontFamilyChange: (val: string) => void;
  defaultFontSize: number;
  defaultFontSizeInput: string;
  onDefaultFontSizeChange: (size: number) => void;
  onDefaultFontSizeInputChange: (raw: string) => void;
  activeColor: string;
  onActiveColorChange: (hex: string) => void;
  markupTool: MarkupSubTool;
  markupColor: string;
  onMarkupColorChange: (hex: string) => void;
  strokeWidthPts: number;
  onStrokeWidthPtsChange: (width: number) => void;
  flattenForms: boolean;
  onFlattenFormsChange: (flatten: boolean) => void;
  commitSnapshot: (updater: (prev: EditorSnapshot) => EditorSnapshot) => void;
  commitCoalescedSnapshot: (
    key: string,
    updater: (prev: EditorSnapshot) => EditorSnapshot
  ) => void;
  onDuplicateSelected: () => void;
  onDeleteSelected: () => void;
}

export function EditInspectorBar({
  selectedCount,
  selectedTextItem,
  selectedImageItem,
  selectedAnnotationItem,
  activePageWidthPts,
  activePageHeightPts,
  mode,
  formFieldCount,
  selectedFontSizeInput,
  onSelectedFontSizeInputChange,
  defaultFontFamily,
  onDefaultFontFamilyChange,
  defaultFontSize,
  defaultFontSizeInput,
  onDefaultFontSizeChange,
  onDefaultFontSizeInputChange,
  activeColor,
  onActiveColorChange,
  markupTool,
  markupColor,
  onMarkupColorChange,
  strokeWidthPts,
  onStrokeWidthPtsChange,
  flattenForms,
  onFlattenFormsChange,
  commitSnapshot,
  commitCoalescedSnapshot,
  onDuplicateSelected,
  onDeleteSelected,
}: EditInspectorBarProps) {
  return (
    <div className="h-10 px-4 bg-slate-50 dark:bg-zinc-900/75 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-3 text-xs shrink-0 overflow-x-auto">
      <div className="flex items-center gap-2 whitespace-nowrap min-w-0">
        {selectedCount > 1 ? (
          <div className="flex items-center gap-2">
            <span className="font-semibold text-slate-800 dark:text-zinc-100">
              {selectedCount} items selected
            </span>
            <span className="text-[11px] text-slate-500 dark:text-zinc-400">
              Drag or use arrow keys to move together
            </span>
            <button
              type="button"
              onClick={onDuplicateSelected}
              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200"
              title="Duplicate selected items (Ctrl+D)"
            >
              <Copy className="w-3 h-3" />
              <span>Duplicate</span>
            </button>
            <button
              type="button"
              onClick={onDeleteSelected}
              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-500/10 text-rose-600 hover:bg-rose-500/20"
            >
              <Trash2 className="w-3 h-3" />
              <span>Delete ({selectedCount})</span>
            </button>
          </div>
        ) : selectedTextItem ? (
          <div className="flex items-center gap-1.5">
            <select
              aria-label="Font family"
              value={selectedTextItem.fontFamily}
              onChange={(e) => {
                const val = e.target.value;
                commitSnapshot((prev) => ({
                  ...prev,
                  addedTexts: prev.addedTexts.map((t) =>
                    t.id === selectedTextItem.id ? { ...t, fontFamily: val } : t
                  ),
                }));
              }}
              className="px-2 py-0.5 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
            >
              {FONT_FAMILIES.map((f) => (
                <option key={f.value} value={f.value}>
                  {f.label}
                </option>
              ))}
            </select>

            <input
              type="number"
              aria-label="Font size in points"
              min={6}
              max={96}
              value={selectedFontSizeInput}
              onChange={(e) => {
                const raw = e.target.value;
                onSelectedFontSizeInputChange(raw);
                const parsed = Number(raw);
                if (Number.isFinite(parsed) && parsed >= 6 && parsed <= 96) {
                  commitCoalescedSnapshot(`fs_${selectedTextItem.id}`, (prev) => ({
                    ...prev,
                    addedTexts: prev.addedTexts.map((t) =>
                      t.id === selectedTextItem.id
                        ? { ...t, fontSizePts: parsed }
                        : t
                    ),
                  }));
                }
              }}
              onBlur={() => {
                const parsed = Number(selectedFontSizeInput);
                const clamped =
                  Number.isFinite(parsed) && parsed > 0
                    ? Math.max(6, Math.min(96, Math.round(parsed)))
                    : Math.round(selectedTextItem.fontSizePts);
                onSelectedFontSizeInputChange(String(clamped));
                if (clamped !== selectedTextItem.fontSizePts) {
                  commitSnapshot((prev) => ({
                    ...prev,
                    addedTexts: prev.addedTexts.map((t) =>
                      t.id === selectedTextItem.id
                        ? { ...t, fontSizePts: clamped }
                        : t
                    ),
                  }));
                }
              }}
              className="w-14 px-1.5 py-0.5 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
            />

            <button
              type="button"
              aria-label="Bold"
              aria-pressed={selectedTextItem.bold}
              onClick={() =>
                commitSnapshot((prev) => ({
                  ...prev,
                  addedTexts: prev.addedTexts.map((t) =>
                    t.id === selectedTextItem.id ? { ...t, bold: !t.bold } : t
                  ),
                }))
              }
              className={`p-1 rounded border ${
                selectedTextItem.bold
                  ? 'bg-rose-600 text-white border-rose-600'
                  : 'bg-white dark:bg-zinc-800 border-slate-200 dark:border-zinc-700'
              }`}
              title="Bold"
            >
              <Bold className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              aria-label="Italic"
              aria-pressed={selectedTextItem.italic}
              onClick={() =>
                commitSnapshot((prev) => ({
                  ...prev,
                  addedTexts: prev.addedTexts.map((t) =>
                    t.id === selectedTextItem.id
                      ? { ...t, italic: !t.italic }
                      : t
                  ),
                }))
              }
              className={`p-1 rounded border ${
                selectedTextItem.italic
                  ? 'bg-rose-600 text-white border-rose-600'
                  : 'bg-white dark:bg-zinc-800 border-slate-200 dark:border-zinc-700'
              }`}
              title="Italic"
            >
              <Italic className="w-3.5 h-3.5" />
            </button>

            <div className="inline-flex items-center rounded border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 overflow-hidden">
              {(
                [
                  ['left', 'Align left', AlignLeft],
                  ['center', 'Align center', AlignCenter],
                  ['right', 'Align right', AlignRight],
                ] as const
              ).map(([alignVal, label, Icon]) => {
                const active = selectedTextItem.align === alignVal;
                return (
                  <button
                    key={alignVal}
                    type="button"
                    aria-label={label}
                    aria-pressed={active}
                    title={label}
                    onClick={() =>
                      commitSnapshot((prev) => ({
                        ...prev,
                        addedTexts: prev.addedTexts.map((t) =>
                          t.id === selectedTextItem.id
                            ? { ...t, align: active ? null : alignVal }
                            : t
                        ),
                      }))
                    }
                    className={`p-1 ${
                      active
                        ? 'bg-rose-600 text-white'
                        : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-700'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                  </button>
                );
              })}
            </div>

            <input
              type="color"
              aria-label="Text color"
              value={selectedTextItem.colorHex}
              onChange={(e) => {
                const hex = e.target.value;
                commitSnapshot((prev) => ({
                  ...prev,
                  addedTexts: prev.addedTexts.map((t) =>
                    t.id === selectedTextItem.id ? { ...t, colorHex: hex } : t
                  ),
                }));
              }}
              title="Text color"
              className="w-6 h-6 rounded cursor-pointer border-0 bg-transparent"
            />

            {selectedTextItem.coverBackgroundHex && (
              <label className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                <span>Cover:</span>
                <input
                  type="color"
                  aria-label="Cover background color"
                  value={selectedTextItem.coverBackgroundHex}
                  onChange={(e) => {
                    const hex = e.target.value;
                    commitSnapshot((prev) => ({
                      ...prev,
                      addedTexts: prev.addedTexts.map((t) =>
                        t.id === selectedTextItem.id
                          ? { ...t, coverBackgroundHex: hex }
                          : t
                      ),
                    }));
                  }}
                  title="Sampled cover mask color"
                  className="w-6 h-6 rounded cursor-pointer border-0 bg-transparent"
                />
              </label>
            )}

            <button
              type="button"
              onClick={onDuplicateSelected}
              aria-label="Duplicate text box"
              title="Duplicate (Ctrl+D)"
              className="p-1 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={onDeleteSelected}
              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-500/10 text-rose-600 hover:bg-rose-500/20"
            >
              <Trash2 className="w-3 h-3" />
              <span>Delete</span>
            </button>
          </div>
        ) : selectedImageItem ? (
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-medium text-slate-600 dark:text-zinc-300">
              {selectedImageItem.isSignature ? 'Signature' : 'Image'}
            </span>
            <button
              type="button"
              onClick={async () => {
                const targetId = selectedImageItem.id;
                const rotatedUrl = await rotateDataUrl90Cw(
                  selectedImageItem.imageSource
                );
                const pageW = Math.max(1, activePageWidthPts);
                const pageH = Math.max(1, activePageHeightPts);
                const oldWPts = selectedImageItem.width * pageW;
                const oldHPts = selectedImageItem.height * pageH;
                let newWNorm = oldHPts / pageW;
                let newHNorm = oldWPts / pageH;
                if (newWNorm > 0.92) {
                  const s = 0.92 / newWNorm;
                  newWNorm = 0.92;
                  newHNorm *= s;
                }
                if (newHNorm > 0.92) {
                  const s = 0.92 / newHNorm;
                  newHNorm = 0.92;
                  newWNorm *= s;
                }
                commitSnapshot((prev) => ({
                  ...prev,
                  addedImages: prev.addedImages.map((img) =>
                    img.id === targetId
                      ? {
                          ...img,
                          imageSource: rotatedUrl,
                          width: newWNorm,
                          height: newHNorm,
                          left: Math.min(img.left, 1 - newWNorm),
                          top: Math.min(img.top, 1 - newHNorm),
                          rotationDegrees: 0,
                        }
                      : img
                  ),
                }));
              }}
              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
            >
              <RotateCw className="w-3 h-3" />
              <span>Rotate 90°</span>
            </button>
            <button
              type="button"
              onClick={onDuplicateSelected}
              title="Duplicate (Ctrl+D)"
              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
            >
              <Copy className="w-3 h-3" />
              <span>Duplicate</span>
            </button>
            <button
              type="button"
              onClick={onDeleteSelected}
              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-500/10 text-rose-600 hover:bg-rose-500/20"
            >
              <Trash2 className="w-3 h-3" />
              <span>Delete</span>
            </button>
          </div>
        ) : selectedAnnotationItem ? (
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1">
              {COLOR_PRESETS.map((hex) => {
                const currentHex =
                  selectedAnnotationItem.kind === 'shape'
                    ? selectedAnnotationItem.strokeColorHex
                    : selectedAnnotationItem.colorHex;
                return (
                  <button
                    key={hex}
                    type="button"
                    aria-label={`Set color ${hex}`}
                    onClick={() => {
                      const id = selectedAnnotationItem.id;
                      commitSnapshot((prev) => ({
                        ...prev,
                        annotations: prev.annotations.map((a) => {
                          if (a.id !== id) return a;
                          if (a.kind === 'shape') {
                            return { ...a, strokeColorHex: hex };
                          }
                          return { ...a, colorHex: hex };
                        }),
                      }));
                    }}
                    style={{ backgroundColor: hex }}
                    className={`w-4 h-4 rounded-full ${
                      currentHex.toLowerCase() === hex.toLowerCase()
                        ? 'ring-2 ring-offset-1 ring-rose-500 dark:ring-offset-zinc-900'
                        : ''
                    }`}
                  />
                );
              })}
            </div>

            {selectedAnnotationItem.kind === 'shape' &&
              (selectedAnnotationItem.shapeType === 'rectangle' ||
                selectedAnnotationItem.shapeType === 'ellipse') && (
                <div className="inline-flex items-center gap-1 pl-2 border-l border-slate-200 dark:border-zinc-700 text-[11px] text-slate-600 dark:text-zinc-300">
                  <span>Fill:</span>
                  {selectedAnnotationItem.fillColorHex ? (
                    <>
                      <input
                        type="color"
                        aria-label="Shape fill color"
                        value={selectedAnnotationItem.fillColorHex}
                        onChange={(e) => {
                          const hex = e.target.value;
                          const id = selectedAnnotationItem.id;
                          commitSnapshot((prev) => ({
                            ...prev,
                            annotations: prev.annotations.map((a) =>
                              a.id === id && a.kind === 'shape'
                                ? { ...a, fillColorHex: hex }
                                : a
                            ),
                          }));
                        }}
                        className="w-5 h-5 rounded cursor-pointer border-0 bg-transparent"
                      />
                      <button
                        type="button"
                        aria-label="Clear shape fill"
                        title="Remove fill"
                        onClick={() => {
                          const id = selectedAnnotationItem.id;
                          commitSnapshot((prev) => ({
                            ...prev,
                            annotations: prev.annotations.map((a) =>
                              a.id === id && a.kind === 'shape'
                                ? { ...a, fillColorHex: null }
                                : a
                            ),
                          }));
                        }}
                        className="p-0.5 rounded text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        const id = selectedAnnotationItem.id;
                        commitSnapshot((prev) => ({
                          ...prev,
                          annotations: prev.annotations.map((a) =>
                            a.id === id && a.kind === 'shape'
                              ? { ...a, fillColorHex: '#FEF08A' }
                              : a
                          ),
                        }));
                      }}
                      className="px-1.5 py-0.5 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-[11px] hover:border-rose-500/60"
                    >
                      Add fill
                    </button>
                  )}
                </div>
              )}

            {(selectedAnnotationItem.kind === 'freehandInk' ||
              selectedAnnotationItem.kind === 'shape') && (
              <label className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                <span>Width:</span>
                <select
                  aria-label="Stroke width"
                  value={selectedAnnotationItem.strokeWidthPts}
                  onChange={(e) => {
                    const width = Number(e.target.value);
                    const id = selectedAnnotationItem.id;
                    commitSnapshot((prev) => ({
                      ...prev,
                      annotations: prev.annotations.map((a) =>
                        a.id === id &&
                        (a.kind === 'freehandInk' || a.kind === 'shape')
                          ? { ...a, strokeWidthPts: width }
                          : a
                      ),
                    }));
                  }}
                  className="px-1.5 py-0.5 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
                >
                  <option value={1.2}>Thin</option>
                  <option value={2.2}>Medium</option>
                  <option value={4.0}>Thick</option>
                </select>
              </label>
            )}

            <button
              type="button"
              onClick={onDuplicateSelected}
              aria-label="Duplicate item"
              title="Duplicate (Ctrl+D)"
              className="p-1 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={onDeleteSelected}
              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-500/10 text-rose-600 hover:bg-rose-500/20"
            >
              <Trash2 className="w-3 h-3" />
              <span>Delete</span>
            </button>
          </div>
        ) : mode === 'select' ? (
          <span className="text-[11px] text-slate-600 dark:text-zinc-300">
            {formFieldCount > 0
              ? 'Click or drag to select items, or click a form field to fill it.'
              : 'Click or drag to select inserted items. Shift+Click selects multiple.'}
          </span>
        ) : mode === 'addText' || mode === 'coverText' ? (
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-slate-500 hidden sm:inline">
              {mode === 'coverText'
                ? 'Drag over text to cover and replace:'
                : 'Click or drag on page to add text:'}
            </span>
            <select
              aria-label="Default font family"
              value={defaultFontFamily}
              onChange={(e) => onDefaultFontFamilyChange(e.target.value)}
              className="px-2 py-0.5 rounded-md bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-xs"
            >
              {FONT_FAMILIES.map((f) => (
                <option key={f.value} value={f.value}>
                  {f.label}
                </option>
              ))}
            </select>
            <input
              type="number"
              aria-label="Default font size in points"
              min={6}
              max={96}
              value={defaultFontSizeInput}
              onChange={(e) => {
                const raw = e.target.value;
                onDefaultFontSizeInputChange(raw);
                const parsed = Number(raw);
                if (Number.isFinite(parsed) && parsed >= 6 && parsed <= 96) {
                  onDefaultFontSizeChange(parsed);
                }
              }}
              onBlur={() => {
                const parsed = Number(defaultFontSizeInput);
                const clamped =
                  Number.isFinite(parsed) && parsed > 0
                    ? Math.max(6, Math.min(96, Math.round(parsed)))
                    : defaultFontSize;
                onDefaultFontSizeChange(clamped);
                onDefaultFontSizeInputChange(String(clamped));
              }}
              className="w-14 px-2 py-0.5 rounded-md bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-xs"
              title="Font size (pt)"
            />
            <div className="flex items-center gap-1">
              {COLOR_PRESETS.slice(0, 5).map((hex) => (
                <button
                  key={hex}
                  type="button"
                  aria-label={`Select text color ${hex}`}
                  onClick={() => onActiveColorChange(hex)}
                  style={{ backgroundColor: hex }}
                  className={`w-4 h-4 rounded-full ${
                    activeColor === hex
                      ? 'ring-2 ring-offset-1 ring-rose-500 dark:ring-offset-zinc-900'
                      : ''
                  }`}
                />
              ))}
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-slate-500">Color:</span>

            <div className="flex items-center gap-1">
              {COLOR_PRESETS.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  aria-label={`Select markup color ${hex}`}
                  onClick={() => onMarkupColorChange(hex)}
                  style={{ backgroundColor: hex }}
                  className={`w-4 h-4 rounded-full ${
                    markupColor === hex
                      ? 'ring-2 ring-offset-1 ring-rose-500 dark:ring-offset-zinc-900'
                      : ''
                  }`}
                />
              ))}
            </div>

            {(markupTool === 'pen' ||
              markupTool === 'rectangle' ||
              markupTool === 'ellipse' ||
              markupTool === 'line' ||
              markupTool === 'arrow') && (
              <label className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                <span>Width:</span>
                <select
                  aria-label="Default stroke width"
                  value={strokeWidthPts}
                  onChange={(e) =>
                    onStrokeWidthPtsChange(Number(e.target.value))
                  }
                  className="px-1.5 py-0.5 rounded bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700"
                >
                  <option value={1.2}>Thin</option>
                  <option value={2.2}>Medium</option>
                  <option value={4.0}>Thick</option>
                </select>
              </label>
            )}
          </div>
        )}
      </div>

      {formFieldCount > 0 && (
        <label className="inline-flex items-center gap-1.5 cursor-pointer select-none whitespace-nowrap shrink-0 text-[11px] font-medium text-slate-700 dark:text-zinc-200">
          <input
            type="checkbox"
            checked={flattenForms}
            onChange={(e) => onFlattenFormsChange(e.target.checked)}
            className="rounded accent-rose-600"
          />
          <CheckSquare className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
          <span>Flatten forms</span>
        </label>
      )}
    </div>
  );
}
