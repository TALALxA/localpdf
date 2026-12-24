import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Eraser,
  FileText,
  Save,
  ShieldCheck,
} from 'lucide-react';
import { formatFileSize } from '../../lib/format';
import {
  getPdfDocumentInfo,
  inspectPdfMetadata,
  normalizeSaveError,
  pickPdfFiles,
  pickSavePdfDestination,
  suggestOutputCopyPath,
  updatePdfMetadata,
} from '../../lib/ipc';
import type {
  PdfDocumentInfo,
  PdfMetadataInfo,
  SafeSaveError,
  SafeSaveOutcome,
} from '../../lib/types';
import { useAppStore } from '../../stores/appStore';
import {
  InlinePasswordCard,
  ReplaceOriginalConfirmModal,
  SaveErrorBanner,
  SaveSuccessBanner,
} from './ToolCommon';

export function MetadataTool() {
  const navigate = useAppStore((s) => s.navigate);
  const queuedToolPaths = useAppStore((s) => s.queuedToolPaths);
  const queuedToolPassword = useAppStore((s) => s.queuedToolPassword);
  const queuedToolSeq = useAppStore((s) => s.queuedToolSeq);
  const clearQueuedToolPaths = useAppStore((s) => s.clearQueuedToolPaths);
  const loadSeqRef = useRef(0);

  const [doc, setDoc] = useState<PdfDocumentInfo | null>(null);
  const [meta, setMeta] = useState<PdfMetadataInfo | null>(null);
  const [password, setPassword] = useState<string | undefined>(undefined);

  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [subject, setSubject] = useState('');
  const [keywords, setKeywords] = useState('');
  const [creator, setCreator] = useState('');
  const [producer, setProducer] = useState('');
  const [stripXmpAndHidden, setStripXmpAndHidden] = useState(true);

  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<SafeSaveOutcome | null>(null);
  const [error, setError] = useState<SafeSaveError | null>(null);
  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);

  const loadSource = useCallback(
    async (path: string, pwd?: string, preserveOutcome = false) => {
      const seq = ++loadSeqRef.current;
      if (!preserveOutcome) {
        setOutcome(null);
      }
      setError(null);
      setMeta(null);
      try {
        const info = await getPdfDocumentInfo(path, pwd, false);
        if (seq !== loadSeqRef.current) return;
        setDoc(info);
        if (info.needsPassword || info.errorMessage) {
          setMeta(null);
          setPassword(undefined);
          if (info.errorMessage && !info.needsPassword) {
            setError(normalizeSaveError(info.errorMessage));
          }
          return;
        }
        setPassword(pwd);
        const m = await inspectPdfMetadata(path, pwd);
        if (seq !== loadSeqRef.current) return;
        setMeta(m);
        setTitle(m.title);
        setAuthor(m.author);
        setSubject(m.subject);
        setKeywords(m.keywords);
        setCreator(m.creator);
        setProducer(m.producer);
        setStripXmpAndHidden(m.hasHiddenMetadata);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setMeta(null);
        setError(normalizeSaveError(err));
      }
    },
    []
  );

  useEffect(() => {
    if (
      queuedToolPaths.length > 0 &&
      queuedToolPaths[0].toLowerCase().endsWith('.pdf')
    ) {
      const target = queuedToolPaths[0];
      const pwd = queuedToolPassword;
      clearQueuedToolPaths();
      void loadSource(target, pwd);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedToolSeq]);

  const handlePickPdf = async () => {
    const picked = await pickPdfFiles(false);
    if (picked[0]) {
      await loadSource(picked[0]);
    }
  };

  const allFieldsEmpty =
    title.trim() === '' &&
    author.trim() === '' &&
    subject.trim() === '' &&
    keywords.trim() === '' &&
    creator.trim() === '' &&
    producer.trim() === '';

  const handleClearAll = () => {
    setTitle('');
    setAuthor('');
    setSubject('');
    setKeywords('');
    setCreator('');
    setProducer('');
    setStripXmpAndHidden(true);
  };

  const runSave = async (replaceOriginal: boolean) => {
    if (!doc || !meta || saving) return;
    setError(null);
    setOutcome(null);

    const sanitizeAll = allFieldsEmpty && stripXmpAndHidden;

    let destPath: string | null = null;
    if (!replaceOriginal) {
      const suffix = sanitizeAll ? '_clean' : '_metadata';
      const suggested = await suggestOutputCopyPath(doc.path, suffix);
      destPath = await pickSavePdfDestination(
        suggested,
        sanitizeAll ? 'Save Cleaned PDF Copy' : 'Save Updated Metadata Copy'
      );
      if (!destPath) return;
    }

    setSaving(true);
    try {
      const res = await updatePdfMetadata({
        sourcePath: doc.path,
        password: password ?? null,
        title,
        author,
        subject,
        keywords,
        creator,
        producer,
        sanitizeAll,
        stripXmpAndHidden,
        replaceOriginal,
        destinationPath: destPath,
      });
      setOutcome(res);
      if (replaceOriginal) {
        await loadSource(doc.path, password, true);
      }
    } catch (err) {
      setError(normalizeSaveError(err));
    } finally {
      setSaving(false);
      setConfirmReplaceOpen(false);
    }
  };

  return (
    <div className="min-h-full flex flex-col">
      {/* Scrolling Header */}
      <div className="max-w-4xl w-full mx-auto px-6 pt-6 pb-4">
        <button
          type="button"
          onClick={() => navigate('hub')}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-100 mb-3"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to Tools</span>
        </button>

        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 flex items-center justify-center">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-zinc-100">
              Metadata & Privacy
            </h1>
            <p className="text-xs text-slate-500 dark:text-zinc-400">
              View or edit PDF properties, or strip hidden author and app metadata before sharing.
            </p>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 max-w-4xl w-full mx-auto px-6 pb-8 space-y-5">
        {outcome && (
          <SaveSuccessBanner
            outcome={outcome}
            currentTool="metadata"
            onDismiss={() => setOutcome(null)}
          />
        )}
        {error && (
          <SaveErrorBanner
            error={error}
            onRetryReplace={
              doc && meta && !meta.isEncrypted
                ? () => void runSave(true)
                : undefined
            }
            onFallbackSaveCopy={
              doc && meta ? () => void runSave(false) : undefined
            }
            onDismiss={() => setError(null)}
          />
        )}

        {!doc ? (
          <div
            role="button"
            tabIndex={0}
            onClick={handlePickPdf}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                void handlePickPdf();
              }
            }}
            className="p-12 rounded-2xl border-2 border-dashed border-slate-300 dark:border-zinc-700 hover:border-amber-500 bg-white dark:bg-zinc-900/60 flex flex-col items-center justify-center text-center cursor-pointer transition-colors"
          >
            <div className="w-12 h-12 rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400 flex items-center justify-center mb-3">
              <ShieldCheck className="w-6 h-6" />
            </div>
            <p className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
              Select or drop a PDF file
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">
              Inspect Title, Author, Subject, Keywords, and hidden document details, or clear them in one click.
            </p>
          </div>
        ) : doc.needsPassword ? (
          <InlinePasswordCard
            fileName={doc.fileName}
            errorMessage={doc.errorMessage}
            onUnlock={(pwd) => void loadSource(doc.path, pwd)}
            onRemove={() => {
              setDoc(null);
              setMeta(null);
              setPassword(undefined);
              setError(null);
              setOutcome(null);
            }}
          />
        ) : (
          meta && (
            <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 space-y-5">
              {/* File Summary */}
              <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100 dark:border-zinc-800">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-9 h-9 rounded-lg bg-amber-500/10 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                    <FileText className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-900 dark:text-zinc-100 truncate">
                      {doc.fileName}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-zinc-400">
                      {meta.pageCount} page{meta.pageCount === 1 ? '' : 's'} •{' '}
                      {formatFileSize(doc.fileSizeBytes)}
                      {meta.hasHiddenMetadata && (
                        <span className="ml-2 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
                          Hidden details found
                        </span>
                      )}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handlePickPdf}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-slate-700 dark:text-zinc-200"
                >
                  Switch PDF...
                </button>
              </div>

              {/* Editable Metadata Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                {[
                  { label: 'Title', value: title, set: setTitle, placeholder: 'Document title' },
                  { label: 'Author', value: author, set: setAuthor, placeholder: 'Author name' },
                  { label: 'Subject', value: subject, set: setSubject, placeholder: 'Short description or topic' },
                  { label: 'Keywords', value: keywords, set: setKeywords, placeholder: 'Comma-separated keywords' },
                  { label: 'Creator App', value: creator, set: setCreator, placeholder: 'Originating application' },
                  { label: 'PDF Producer', value: producer, set: setProducer, placeholder: 'PDF generator' },
                ].map((field) => (
                  <label key={field.label} className="space-y-1.5 block">
                    <span className="font-semibold text-slate-700 dark:text-zinc-200">
                      {field.label}
                    </span>
                    <input
                      type="text"
                      value={field.value}
                      onChange={(e) => field.set(e.target.value)}
                      placeholder={field.placeholder}
                      className="w-full px-3 py-2 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 text-slate-900 dark:text-zinc-100 focus:outline-none focus:border-amber-500"
                    />
                  </label>
                ))}
              </div>

              {/* Privacy Options */}
              <div className="pt-3 border-t border-slate-100 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3">
                <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={stripXmpAndHidden}
                    onChange={(e) => setStripXmpAndHidden(e.target.checked)}
                    className="rounded accent-amber-600"
                  />
                  <span>
                    Remove hidden document details on save
                  </span>
                </label>

                <button
                  type="button"
                  disabled={saving || (allFieldsEmpty && stripXmpAndHidden)}
                  onClick={handleClearAll}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-45 text-amber-800 dark:text-amber-300 transition-colors"
                >
                  <Eraser className="w-3.5 h-3.5" />
                  <span>Clear All</span>
                </button>
              </div>
            </div>
          )
        )}
      </div>

      {/* Pinned Save Footer */}
      {doc && meta && !doc.needsPassword && (
        <div className="sticky bottom-0 z-20 border-t border-slate-200 dark:border-zinc-800 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-xs">
          <div className="max-w-4xl mx-auto px-6 py-3 flex items-center justify-between gap-3">
            <span className="text-xs text-amber-600 dark:text-amber-400">
              {meta.isEncrypted ? 'Saves an unlocked copy' : ''}
            </span>
            <div className="flex items-center gap-2">
              {!meta.isEncrypted && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setConfirmReplaceOpen(true)}
                  className="px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 disabled:opacity-45 text-slate-700 dark:text-zinc-200 transition-colors"
                >
                  Replace Original
                </button>
              )}
              <button
                type="button"
                disabled={saving}
                onClick={() => void runSave(false)}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold bg-amber-600 hover:bg-amber-700 disabled:opacity-45 text-white shadow-xs transition-colors"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{saving ? 'Saving...' : 'Save as Copy...'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmReplaceOpen && (
        <ReplaceOriginalConfirmModal
          fileName={doc?.fileName ?? ''}
          onCancel={() => setConfirmReplaceOpen(false)}
          onConfirm={() => void runSave(true)}
        />
      )}
    </div>
  );
}
