// The fingerprint of what an approval covers. Two documents have the same fingerprint when they say the same thing: the
// version number and the signatures are left out, because raising a version or signing does not change the content, and
// so is the order of keys. Anything else that changes, changes the fingerprint.

import { createHash } from 'node:crypto';
import { parseFrontMatter } from '../dor/validate.ts';
import { parseEpicMap } from '../epicmap/validate.ts';

/** The fingerprints of one grooming item. */
export interface ContentHashes {
  /** Everything the approval covers. */
  contentHash: string;
  /** The document alone, when the approval covers more than the document (an epic's story details). */
  documentHash?: string;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, canonical(v)]));
  }
  return value;
}

export function hashContent(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value)), 'utf8').digest('hex');
}

/** The markdown under the header, without the signature table and trailing spaces. */
function bodyOf(markdown: string): string {
  const body = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  const out: string[] = [];
  let signatures = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^## /.test(line)) signatures = /^## Signatures\b/i.test(line);
    if (!signatures) out.push(line.trimEnd());
  }
  return out.join('\n').trim();
}

/** A story or an epic: its header and its text. */
export function hashMarkdown(markdown: string, header: Record<string, unknown> = parseFrontMatter(markdown)): string {
  const { version: _version, signatures: _signatures, ...rest } = header;
  return hashContent({ header: rest, body: bodyOf(markdown) });
}

export function hashEpicMap(map: unknown): string {
  const { version: _version, ...rest } = map as Record<string, unknown>;
  return hashContent(rest);
}

/** A story or epic in markdown, or an epic map in YAML. Throws when it is neither. */
export function hashDocument(text: string): string {
  return text.trimStart().startsWith('---') ? hashMarkdown(text.trimStart()) : hashEpicMap(parseEpicMap(text));
}
