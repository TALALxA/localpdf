import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Eye,
  EyeOff,
  FileText,
  KeyRound,
  Lock,
  LockOpen,
  Shield,
} from 'lucide-react';
import { formatFileSize } from '../../lib/format';
import {
  getPdfDocumentInfo,
  normalizeSaveError,
  pickPdfFiles,
  pickSavePdfDestination,
  protectPdf,
  suggestOutputCopyPath,
  unlockPdf,
} from '../../lib/ipc';
import type {
  PdfDocumentInfo,
  SafeSaveError,
  SafeSaveOutcome,
} from '../../lib/types';
import { useAppStore } from '../../stores/appStore';
import {
  ReplaceOriginalConfirmModal,
  SaveErrorBanner,
  SaveSuccessBanner,
} from './ToolCommon';

export function ProtectTool() {
  const navigate = useAppStore((s) => s.navigate);
  const queuedToolPaths = useAppStore((s) => s.queuedToolPaths);
  const queuedToolPassword = useAppStore((s) => s.queuedToolPassword);
  const queuedToolSeq = useAppStore((s) => s.queuedToolSeq);
  const clearQueuedToolPaths = useAppStore((s) => s.clearQueuedToolPaths);
  const loadSeqRef = useRef(0);

  const [mode, setMode] = useState<'protect' | 'unlock'>('protect');
  const [doc, setDoc] = useState<PdfDocumentInfo | null>(null);
  const [existingPassword, setExistingPassword] = useState('');
  const [userPassword, setUserPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);

  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SafeSaveOutcome | null>(null);
  const [error, setError] = useState<SafeSaveError | null>(null);
  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);

  const loadSource = useCallback(
    async (path: string, initialPwd?: string, preserveOutcome = false) => {
      const seq = ++loadSeqRef.current;
      if (!preserveOutcome) {
        setOutcome(null);
      }
      setError(null);
      try {
        const info = await getPdfDocumentInfo(path, initialPwd, false);
        if (seq !== loadSeqRef.current) return;
        setDoc(info);
        setExistingPassword(initialPwd ?? '');
        setUserPassword('');
        setConfirmPassword('');
        if (info.errorMessage && !info.needsPassword) {
          setError(normalizeSaveError(info.errorMessage));
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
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

  const canProtect =
    doc !== null &&
    !doc.errorMessage &&
    !doc.isEncrypted &&
    userPassword.length > 0 &&
    userPassword === confirmPassword;

  const canUnlock =
    doc !== null &&
    !doc.errorMessage &&
    doc.isEncrypted &&
    (!doc.needsPassword || existingPassword.length > 0);

  const runSave = async (replaceOriginal: boolean) => {
    if (!doc || busy) return;
    setError(null);
    setOutcome(null);

    let destPath: string | null = null;
    if (!replaceOriginal) {
      const suffix = mode === 'protect' ? '_protected' : '_unlocked';
      const suggested = await suggestOutputCopyPath(doc.path, suffix);
      destPath = await pickSavePdfDestination(
        suggested,
        mode === 'protect'
          ? 'Save Password-Protected PDF Copy'
          : 'Save Unlocked PDF Copy'
      );
      if (!destPath) return;
    }

    setBusy(true);
    try {
      const res =
        mode === 'protect'
          ? await protectPdf({
              sourcePath: doc.path,
              existingPassword: existingPassword || null,
              userPassword,
              replaceOriginal,
              destinationPath: destPath,
            })
          : await unlockPdf({
              sourcePath: doc.path,
              password: existingPassword,
              replaceOriginal,
              destinationPath: destPath,
            });
      setOutcome(res);
      setUserPassword('');
      setConfirmPassword('');
      if (replaceOriginal) {
        await loadSource(doc.path, undefined, true);
      }
    } catch (err) {
      setError(normalizeSaveError(err));
    } finally {
      setBusy(false);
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

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-teal-500/10 text-teal-600 dark:text-teal-400 border border-teal-500/20 flex items-center justify-center">
              <Lock className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-zinc-100">
                Protect & Unlock PDF
              </h1>
              <p className="text-xs text-slate-500 dark:text-zinc-400">
                Lock a PDF with a password or remove an existing password.
              </p>
            </div>
          </div>

          <div
            role="tablist"
            aria-label="Password mode"
            className="inline-flex p-1 rounded-xl bg-slate-200/70 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-xs font-medium"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'protect'}
              onClick={() => {
                setMode('protect');
                setError(null);
              }}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg transition-colors ${
                mode === 'protect'
                  ? 'bg-teal-600 text-white shadow-2xs'
                  : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-100'
              }`}
            >
              <Lock className="w-3.5 h-3.5" />
              <span>Protect PDF</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'unlock'}
              onClick={() => {
                setMode('unlock');
                setError(null);
              }}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg transition-colors ${
                mode === 'unlock'
                  ? 'bg-teal-600 text-white shadow-2xs'
                  : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-100'
              }`}
            >
              <LockOpen className="w-3.5 h-3.5" />
              <span>Unlock PDF</span>
            </button>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 max-w-4xl w-full mx-auto px-6 pb-8 space-y-5">
        {outcome && (
          <SaveSuccessBanner
            outcome={outcome}
            currentTool="protect"
            onDismiss={() => setOutcome(null)}
          />
        )}
        {error && (
          <SaveErrorBanner
            error={error}
            onRetryReplace={
              doc && (mode === 'protect' ? canProtect : canUnlock)
                ? () => void runSave(true)
                : undefined
            }
            onFallbackSaveCopy={
              doc && (mode === 'protect' ? canProtect : canUnlock)
                ? () => void runSave(false)
                : undefined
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
            className="p-12 rounded-2xl border-2 border-dashed border-slate-300 dark:border-zinc-700 hover:border-teal-500 bg-white dark:bg-zinc-900/60 flex flex-col items-center justify-center text-center cursor-pointer transition-colors"
          >
            <div className="w-12 h-12 rounded-xl bg-teal-500/10 text-teal-600 dark:text-teal-400 flex items-center justify-center mb-3">
              <Shield className="w-6 h-6" />
            </div>
            <p className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
              Select or drop a PDF file
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">
              Add a password to lock a PDF, or remove a password from a locked file.
            </p>
          </div>
        ) : (
          <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 space-y-5">
            {/* File Header */}
            <div className="flex items-center justify-between gap-3 pb-4 border-b border-slate-100 dark:border-zinc-800">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-9 h-9 rounded-lg bg-teal-500/10 text-teal-600 dark:text-teal-400 flex items-center justify-center shrink-0">
                  {doc.isEncrypted ? (
                    <Lock className="w-4 h-4" />
                  ) : (
                    <FileText className="w-4 h-4" />
                  )}
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-slate-900 dark:text-zinc-100 truncate">
                    {doc.fileName}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-zinc-400">
                    {formatFileSize(doc.fileSizeBytes)}
                    {doc.pages.length > 0 ? ` • ${doc.pages.length} pages` : ''} •{' '}
                    {doc.isEncrypted ? 'Password-protected' : 'Not password-protected'}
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

            {mode === 'protect' ? (
              doc.isEncrypted ? (
                <div className="p-4 rounded-xl bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 text-xs text-slate-600 dark:text-zinc-400">
                  This PDF is already password-protected. Switch to{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setMode('unlock');
                      setError(null);
                    }}
                    className="font-semibold text-teal-600 dark:text-teal-400 hover:underline"
                  >
                    Unlock PDF
                  </button>{' '}
                  to remove the password.
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold text-slate-700 dark:text-zinc-200 block">
                      Password
                    </label>
                    <div className="relative">
                      <KeyRound className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                      <input
                        type={showPasswords ? 'text' : 'password'}
                        value={userPassword}
                        onChange={(e) => setUserPassword(e.target.value)}
                        placeholder="Enter new password"
                        className="w-full pl-8 pr-9 py-2 rounded-lg text-xs bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 focus:outline-none focus:border-teal-500"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPasswords((v) => !v)}
                        aria-label={
                          showPasswords ? 'Hide passwords' : 'Show passwords'
                        }
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"
                      >
                        {showPasswords ? (
                          <EyeOff className="w-3.5 h-3.5" />
                        ) : (
                          <Eye className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold text-slate-700 dark:text-zinc-200 block">
                      Confirm Password
                    </label>
                    <input
                      type={showPasswords ? 'text' : 'password'}
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="Re-enter password"
                      className="w-full px-3 py-2 rounded-lg text-xs bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 focus:outline-none focus:border-teal-500"
                    />
                    {confirmPassword.length > 0 &&
                      userPassword !== confirmPassword && (
                        <p className="text-[11px] text-rose-600 dark:text-rose-400">
                          Passwords do not match.
                        </p>
                      )}
                  </div>
                </div>
              )
            ) : !doc.isEncrypted ? (
              <div className="p-4 rounded-xl bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 text-xs text-slate-600 dark:text-zinc-400">
                This PDF is not password-protected. Switch to{' '}
                <button
                  type="button"
                  onClick={() => {
                    setMode('protect');
                    setError(null);
                  }}
                  className="font-semibold text-teal-600 dark:text-teal-400 hover:underline"
                >
                  Protect PDF
                </button>{' '}
                to add a password.
              </div>
            ) : (
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700 dark:text-zinc-200 block">
                  Document Password
                </label>
                <div className="relative max-w-md">
                  <KeyRound className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type={showPasswords ? 'text' : 'password'}
                    value={existingPassword}
                    onChange={(e) => setExistingPassword(e.target.value)}
                    placeholder="Enter password"
                    className="w-full pl-8 pr-9 py-2 rounded-lg text-xs bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 focus:outline-none focus:border-teal-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPasswords((v) => !v)}
                    aria-label={
                      showPasswords ? 'Hide password' : 'Show password'
                    }
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200"
                  >
                    {showPasswords ? (
                      <EyeOff className="w-3.5 h-3.5" />
                    ) : (
                      <Eye className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Pinned Footer */}
      {doc && (
        <div className="sticky bottom-0 z-20 border-t border-slate-200 dark:border-zinc-800 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-xs">
          <div className="max-w-4xl mx-auto px-6 py-3 flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={busy || (mode === 'protect' ? !canProtect : !canUnlock)}
              onClick={() => setConfirmReplaceOpen(true)}
              className="px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 disabled:opacity-45 text-slate-700 dark:text-zinc-200 transition-colors"
            >
              Replace Original
            </button>
            <button
              type="button"
              disabled={busy || (mode === 'protect' ? !canProtect : !canUnlock)}
              onClick={() => void runSave(false)}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold bg-teal-600 hover:bg-teal-700 disabled:opacity-45 text-white shadow-xs transition-colors"
            >
              {mode === 'protect' ? (
                <Lock className="w-3.5 h-3.5" />
              ) : (
                <LockOpen className="w-3.5 h-3.5" />
              )}
              <span>
                {busy
                  ? 'Saving...'
                  : mode === 'protect'
                    ? 'Save Protected Copy...'
                    : 'Save Unlocked Copy...'}
              </span>
            </button>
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
