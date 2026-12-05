/**
 * Lightweight pub/sub bridge so CommandPalette can detect whether a searchable text/Markdown
 * file is currently open in FilePreviewPanel and trigger Find-in-File without tight coupling.
 */

export interface SearchableFileFindTarget {
  readonly open: () => void;
  readonly focus: () => void;
}

type Listener = () => void;

const targets = new Set<SearchableFileFindTarget>();
const listeners = new Set<Listener>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function activeTarget(): SearchableFileFindTarget | null {
  let latest: SearchableFileFindTarget | null = null;
  for (const target of targets) {
    latest = target;
  }
  return latest;
}

export function registerSearchableFileFind(
  target: SearchableFileFindTarget | (() => void),
): () => void {
  const normalized: SearchableFileFindTarget =
    typeof target === "function" ? { open: target, focus: target } : target;
  targets.add(normalized);
  notify();
  return () => {
    targets.delete(normalized);
    notify();
  };
}

export function hasOpenSearchableFile(): boolean {
  return targets.size > 0;
}

export function subscribeSearchableFileFind(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function requestOpenFilesFind(): boolean {
  const target = activeTarget();
  if (!target) return false;
  target.open();
  return true;
}

export function focusFilesFindInput(): boolean {
  const target = activeTarget();
  if (!target) return false;
  target.focus();
  return true;
}
