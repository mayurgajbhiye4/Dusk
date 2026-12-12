import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { useRateLimit } from '@/lib/rateLimitManager';
import { cn } from '@/lib/utils';
import { kindColor, type SourceKind } from '../sourceMeta';
import { KIND_ICON, linksIn, type AddSourceApi, type DropResult, type LinkKind } from './addSourceOptions';

// Every file is uploaded for the server to read: it detects text encodings, enforces the size limit and
// recognises a file added before. The picker accepts the same.
// Only PDF, Word (.docx), text and Markdown, matching what the upload endpoint accepts.
const UPLOAD_FILE = /\.(pdf|docx|txt|md|markdown)$/i;
const UPLOAD_TYPES = new Set(['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']);
const FILE_ACCEPT = '.pdf,.docx,.txt,.md,.markdown';

function isUploadable(file: File): boolean {
  return UPLOAD_FILE.test(file.name) || UPLOAD_TYPES.has(file.type);
}

function fileKind(file: File): SourceKind {
  return /\.pdf$/i.test(file.name) || file.type === 'application/pdf' ? 'pdf' : 'notes';
}

const LINK_COPY: Record<LinkKind, { title: string; placeholder: string; cta: string }> = {
  youtube: {
    title: 'Add a YouTube video',
    placeholder: 'https://www.youtube.com/watch?v=…',
    cta: 'Add video',
  },
  github: {
    title: 'Add a GitHub repository',
    placeholder: 'https://github.com/owner/repository',
    cta: 'Add repository',
  },
  web: {
    title: 'Add a web page',
    placeholder: 'https://docs.python.org/3/library/asyncio.html',
    cta: 'Add page',
  },
};

type LinkDialogState =
  | { status: 'closed' }
  | { status: 'open'; kind: LinkKind; value: string };

const CLOSED_LINK_DIALOG: LinkDialogState = { status: 'closed' };

/** One dialog + one hidden file input, shared by every "add source" affordance in the workspace. */
export function useAddSource(
  ingest: (kind: SourceKind, input: string, file?: File, options?: { forceNewSession?: boolean }) => void
): AddSourceApi {
  const { isScopeRateLimited, getScopeSecondsLeft } = useRateLimit();
  const disabled = isScopeRateLimited('sources:ingest');
  const cooldownSec = getScopeSecondsLeft('sources:ingest');
  const [dialog, setDialog] = useState<LinkDialogState>(CLOSED_LINK_DIALOG);
  const fileRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);

  const openKind = dialog.status === 'open' ? dialog.kind : null;
  useEffect(() => {
    if (openKind) urlInputRef.current?.focus();
  }, [openKind]);

  const guard = useCallback(() => {
    if (disabled) {
      return false;
    }
    return true;
  }, [disabled]);

  const openLink = useCallback((kind: LinkKind) => {
    if (!guard()) return;
    setDialog({ status: 'open', kind, value: '' });
  }, [guard]);

  const pickFile = useCallback(() => {
    if (!guard()) return;
    fileRef.current?.click();
  }, [guard]);

  const submit = () => {
    if (dialog.status !== 'open' || !dialog.value.trim()) return;
    ingest(dialog.kind, dialog.value.trim());
    setDialog(CLOSED_LINK_DIALOG);
  };

  /** Adds a PDF, Word, text or Markdown file; returns false for a file the library can't read. */
  const addFile = useCallback(
    (file: File, options?: { forceNewSession?: boolean }): boolean => {
      if (!isUploadable(file)) return false;
      if (options) ingest(fileKind(file), file.name, file, options);
      else ingest(fileKind(file), file.name, file);
      return true;
    },
    [ingest]
  );

  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    files.forEach((f) => addFile(f));
  };

  const pasteLinks = useCallback(
    (links: string[], options?: { forceNewSession?: boolean }) => {
      if (!guard()) return;
      links.forEach((link) => {
        if (options) ingest('web', link, undefined, options);
        else ingest('web', link);
      });
    },
    [guard, ingest]
  );

  const dropSources = useCallback(
    (data: DataTransfer, options?: { forceNewSession?: boolean }): DropResult => {
      if (!guard()) return { added: 0, skipped: 0 };
      const files = Array.from(data.files);
      if (files.length > 0) {
        const added = files.filter((f) => addFile(f, options)).length;
        return { added, skipped: files.length - added };
      }
      // Links come as a uri-list (lines starting with # are comments) or as plain text
      const uriList = data.getData('text/uri-list');
      const text = (uriList || data.getData('text/plain') || '').trim();
      if (!text) return { added: 0, skipped: 0 };
      const links = linksIn(text);
      if (links.length > 0) {
        links.forEach((link) => {
          if (options) ingest('web', link, undefined, options);
          else ingest('web', link);
        });
        return { added: links.length, skipped: 0 };
      }
      // Dragged text that isn't a link isn't a source; counting it as skipped shows what can be dropped
      return { added: 0, skipped: 1 };
    },
    [addFile, guard, ingest]
  );

  const copy = dialog.status === 'open' ? LINK_COPY[dialog.kind] : null;
  const Icon = dialog.status === 'open' ? KIND_ICON[dialog.kind] : null;

  const element = (
    <>
      <input ref={fileRef} type="file" multiple className="hidden" accept={FILE_ACCEPT} onChange={onFile} />
      <Dialog open={dialog.status === 'open'} onOpenChange={(o) => !o && setDialog(CLOSED_LINK_DIALOG)}>
        {dialog.status === 'open' && copy && Icon && (
          <DialogContent className="font-ui w-[92vw] max-w-md rounded-4xl glass-strong p-6 text-[var(--ws-ink)]">
            <DialogHeader className="p-0 pr-8">
              <DialogTitle className="flex items-center gap-2.5 text-[15px] font-semibold">
                <Icon size={18} style={{ color: kindColor(dialog.kind) }} />
                {copy.title}
              </DialogTitle>
            </DialogHeader>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
              className="flex flex-col gap-3 pt-1"
            >
              <input
                ref={urlInputRef}
                type="url"
                inputMode="url"
                value={dialog.value}
                onChange={(e) => setDialog((prev) => (prev.status === 'open' ? { ...prev, value: e.target.value } : prev))}
                placeholder={copy.placeholder}
                aria-label={copy.title}
                className="h-10 w-full rounded-lg border border-[var(--ws-line)] bg-[var(--ws-canvas)] px-3.5 text-base sm:text-[13px] text-[var(--ws-ink)] placeholder:text-[var(--ws-ink-faint)] outline-none focus:border-[var(--ws-accent)] focus:ring-2 focus:ring-[var(--ws-accent-wash)]"
              />
              <DialogFooter className="gap-2 p-0 pt-1 sm:gap-2">
                <button
                  type="button"
                  onClick={() => setDialog(CLOSED_LINK_DIALOG)}
                  className="ui-press h-9 rounded-lg px-4 text-[13px] font-medium text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!dialog.value.trim()}
                  className={cn(
                    'ui-press h-9 rounded-lg px-4 text-[13px] font-semibold cursor-pointer',
                    dialog.value.trim()
                      ? 'glass-accent bg-[var(--ws-accent)] text-[var(--ws-on-accent)] hover:brightness-110'
                      : 'bg-[var(--ws-card-hover)] text-[var(--ws-ink-faint)] cursor-not-allowed'
                  )}
                >
                  {copy.cta}
                </button>
              </DialogFooter>
            </form>
          </DialogContent>
        )}
      </Dialog>
    </>
  );

  return { openLink, pickFile, dropSources, pasteLinks, disabled, cooldownSec, element };
}
