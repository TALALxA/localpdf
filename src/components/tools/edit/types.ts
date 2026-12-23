import {
  ArrowUpRight,
  Circle,
  Highlighter,
  Minus,
  PenLine,
  Square,
  Strikethrough,
  Underline,
} from 'lucide-react';
import type {
  AddedImageOp,
  AddedTextBoxOp,
  EditorAnnotationOp,
} from '../../../lib/types';

export type EditorPrimaryMode = 'select' | 'addText' | 'coverText' | 'markup';

export type MarkupSubTool =
  | 'highlight'
  | 'underline'
  | 'strikeout'
  | 'pen'
  | 'rectangle'
  | 'ellipse'
  | 'line'
  | 'arrow';

export type ResizeCorner = 'nw' | 'ne' | 'sw' | 'se';

export interface AddedTextItem extends AddedTextBoxOp {
  id: string;
}

export interface AddedImageItem extends AddedImageOp {
  id: string;
  isSignature: boolean;
}

export type AnnotationItem = EditorAnnotationOp & {
  id: string;
};

export interface EditorSnapshot {
  addedTexts: AddedTextItem[];
  addedImages: AddedImageItem[];
  annotations: AnnotationItem[];
  /** Keyed by `widgetId` (`p{page}_a{annot}`) */
  formValues: Record<string, { textValue: string; checked: boolean }>;
}

export const EMPTY_SNAPSHOT: EditorSnapshot = {
  addedTexts: [],
  addedImages: [],
  annotations: [],
  formValues: {},
};

export const MAX_HISTORY_STEPS = 60;

export const COLOR_PRESETS = [
  '#0F172A',
  '#1D4ED8',
  '#047857',
  '#DC2626',
  '#D97706',
  '#FACC15',
  '#7C3AED',
];

export const FONT_FAMILIES = [
  { value: 'sans', label: 'Sans-serif' },
  { value: 'calibri', label: 'Modern Sans' },
  { value: 'serif', label: 'Serif' },
  { value: 'mono', label: 'Monospace' },
];

export interface MarkupToolOption {
  id: MarkupSubTool;
  label: string;
  icon: typeof Highlighter;
}

export const MARKUP_GROUPS: { label: string; items: MarkupToolOption[] }[] = [
  {
    label: 'Text Markup',
    items: [
      { id: 'highlight', label: 'Highlight', icon: Highlighter },
      { id: 'underline', label: 'Underline', icon: Underline },
      { id: 'strikeout', label: 'Strikethrough', icon: Strikethrough },
    ],
  },
  {
    label: 'Draw & Shapes',
    items: [
      { id: 'pen', label: 'Pen', icon: PenLine },
      { id: 'rectangle', label: 'Box', icon: Square },
      { id: 'ellipse', label: 'Circle', icon: Circle },
      { id: 'line', label: 'Line', icon: Minus },
      { id: 'arrow', label: 'Arrow', icon: ArrowUpRight },
    ],
  },
];

export const ALL_MARKUP_TOOLS: MarkupToolOption[] = MARKUP_GROUPS.flatMap(
  (g) => g.items
);
