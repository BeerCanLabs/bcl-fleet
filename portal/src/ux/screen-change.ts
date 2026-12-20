// A pull request changes a screen when at least one path is a user-interface file.
// Docs, epic-map SVGs, and server-only TypeScript do not qualify.

const UI_EXTENSIONS = new Set(['.html', '.htm', '.css', '.scss', '.sass', '.less', '.tsx', '.jsx', '.vue', '.svelte']);
const UI_SEGMENTS = new Set(['ui', 'web', 'frontend', 'screens']);

function normalize(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '');
}

function extension(path: string): string {
  const base = path.split('/').pop() ?? path;
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot).toLowerCase() : '';
}

function segments(path: string): string[] {
  return normalize(path).split('/').filter(Boolean).map((s) => s.toLowerCase());
}

/** True when this path is a user-interface surface a person would see. */
export function isScreenPath(path: string): boolean {
  const n = normalize(path);
  if (!n || n.endsWith('/')) return false;
  const parts = segments(n);
  // Docs-only diffs do not qualify, even when a docs file has a UI extension.
  if (parts.some((p) => p === 'docs')) return false;
  if (UI_EXTENSIONS.has(extension(n))) return true;
  // A file under a UI directory counts even when the extension is .ts/.js (client behavior).
  if (parts.some((p) => UI_SEGMENTS.has(p))) {
    const ext = extension(n);
    return ext === '.ts' || ext === '.js' || ext === '.mjs' || ext === '.svg' || UI_EXTENSIONS.has(ext);
  }
  return false;
}

/** True when the pull request diff changes at least one screen. */
export function changesScreen(files: readonly string[]): boolean {
  return files.some(isScreenPath);
}
