import type { ReactNode } from 'react';
import { createLucideIcon, FileText, Globe, StickyNote, type LucideIcon } from 'lucide-react';
import type { SourceKind } from '../sourceMeta';

const GithubIcon = createLucideIcon('Github', [
  [
    'path',
    {
      d: 'M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4',
      key: 'tonef',
    },
  ],
  ['path', { d: 'M9 18c-4.51 2-5-2-7-2', key: '9comsn' }],
]);

const YoutubeIcon = createLucideIcon('Youtube', [
  [
    'path',
    {
      d: 'M2.5 17a24.12 24.12 0 0 1 0-10 2 2 0 0 1 1.4-1.4 49.56 49.56 0 0 1 16.2 0A2 2 0 0 1 21.5 7a24.12 24.12 0 0 1 0 10 2 2 0 0 1-1.4 1.4 49.55 49.55 0 0 1-16.2 0A2 2 0 0 1 2.5 17',
      key: '1q2vi4',
    },
  ],
  ['path', { d: 'm10 15 5-3-5-3z', key: '1jp15x' }],
]);

export type LinkKind = 'youtube' | 'github' | 'web';

export const KIND_ICON: Record<SourceKind, LucideIcon> = {
  pdf: FileText,
  youtube: YoutubeIcon,
  github: GithubIcon,
  web: Globe,
  notes: StickyNote,
};

/** What a drop added: links, PDF, Word and text files go in; other files (an image, a .doc) are skipped. */
export interface DropResult {
  added: number;
  skipped: number;
}

/** The distinct http(s) links in some text: a uri-list, a pasted URL, or several separated by whitespace. */
export function linksIn(text: string): string[] {
  return [...new Set(text.split(/\s+/).filter((t) => /^https?:\/\/\S+$/i.test(t)))];
}

export interface AddSourceApi {
  openLink: (kind: LinkKind) => void;
  pickFile: () => void;
  /** Adds whatever was dragged in: links (one per line), or PDF, Word, text and Markdown files. Anything else is skipped. */
  dropSources: (data: DataTransfer, options?: { forceNewSession?: boolean }) => DropResult;
  /** Adds one or more pasted http(s) links directly. */
  pasteLinks?: (links: string[], options?: { forceNewSession?: boolean }) => void;
  disabled: boolean;
  cooldownSec: number;
  element: ReactNode;
}

export const ADD_SOURCE_OPTIONS: Array<{ kind: SourceKind; label: string; action: 'youtube' | 'github' | 'web' | 'file' }> = [
  { kind: 'youtube', label: 'YouTube video', action: 'youtube' },
  { kind: 'github', label: 'GitHub repository', action: 'github' },
  { kind: 'web', label: 'Web page', action: 'web' },
  // PDF, Word (.docx), text and Markdown; the picker and the server refuse anything else
  { kind: 'pdf', label: 'File upload', action: 'file' },
];

export function runAddSourceOption(api: AddSourceApi, action: (typeof ADD_SOURCE_OPTIONS)[number]['action']) {
  if (action === 'file') api.pickFile();
  else api.openLink(action);
}
