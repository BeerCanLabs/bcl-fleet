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

/**
 * Each section with its lines. Every line is in the section it stands in (Header before the first heading), and also under
 * each label it belongs to, because a juror may name either. Two headings with one name share their lines.
 */
export function sectionBodies(markdown: string): Map<string, string> {
  const lines = new Map<string, string[]>([['Header', []]]);
  const add = (name: string, line: string) => lines.set(name, [...(lines.get(name) ?? []), line]);
  let section = 'Header';
  let labels: string[] = [];
  let plain = false;
  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    const named = LABELED.filter((l) => line.includes(`**${l}:**`) || line.startsWith(`${l === 'Outcome' ? 'outcome' : 'success_measure'}:`));
    if (heading?.[1]) [section, labels] = [heading[1], []];
    else if (named.length) [labels, plain] = [named, !named.some((l) => line.includes(`**${l}:**`))];
    else if (labels.length && (plain ? !['', ' ', '\t'].includes(line.slice(0, 1)) : line.startsWith('**') && line.includes(':**'))) labels = [];
    for (const name of new Set([...labels, section])) add(name, line);
  }
  return new Map([...lines].map(([name, said]) => [name, said.join('\n').trim()]));
}

/** The sections an edit touched: more when in doubt, never fewer. */
export function changedSections(previous: string, current: string): string[] {
  const before = sectionBodies(previous);
  const after = sectionBodies(current);
  const names = new Set([...before.keys(), ...after.keys()]);
  const changed = [...names].filter((name) => (before.get(name) ?? '') !== (after.get(name) ?? ''));
  if (previous.replace(/\r\n/g, '\n') === current.replace(/\r\n/g, '\n')) return [];
  // A section that is gone cannot be named in a finding, and what is missing now may matter anywhere.
  const now = ticketSections(current);
  return changed.length && changed.every((name) => now.includes(name)) ? changed : now;
}
