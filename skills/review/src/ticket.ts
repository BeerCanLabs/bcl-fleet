import { createHash } from 'node:crypto';

const LABELED = ['Outcome', 'Success measure'] as const;

/** sha256 of the reviewed ticket text. An edit makes a previous review stale. */
export function hashTicketText(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/** Header, labeled Outcome / Success measure lines, and Markdown `##` headings. */
export function ticketSections(markdown: string): string[] {
  const text = markdown.replace(/\r\n/g, '\n');
  const sections = ['Header'];
  for (const label of LABELED) {
    if (text.includes(`**${label}:**`) || new RegExp(`^${label === 'Outcome' ? 'outcome' : 'success_measure'}:`, 'm').test(text)) {
      sections.push(label);
    }
  }
  for (const line of text.split('\n')) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m?.[1] && !sections.includes(m[1])) sections.push(m[1]);
  }
  return sections;
}

export function sectionBodies(markdown: string): Map<string, string> {
  const text = markdown.replace(/\r\n/g, '\n');
  const bodies = new Map<string, string>();
  const headerEnd = text.startsWith('---\n') ? text.indexOf('\n---\n', 4) : -1;
  bodies.set('Header', headerEnd >= 0 ? text.slice(0, headerEnd + 5) : '');
  for (const label of LABELED) {
    const line = text.split('\n').find((l) => l.startsWith(`**${label}:**`));
    if (line) bodies.set(label, line);
  }
  const heading = /^##\s+(.+?)\s*$/gm;
  const matches = [...text.matchAll(heading)];
  for (let i = 0; i < matches.length; i++) {
    const name = matches[i]![1]!;
    const start = (matches[i]!.index ?? 0) + matches[i]![0].length;
    const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? text.length) : text.length;
    bodies.set(name, text.slice(start, end).trim());
  }
  return bodies;
}

export function changedSections(previous: string, current: string): string[] {
  const before = sectionBodies(previous);
  const after = sectionBodies(current);
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((name) => (before.get(name) ?? '') !== (after.get(name) ?? ''));
}
