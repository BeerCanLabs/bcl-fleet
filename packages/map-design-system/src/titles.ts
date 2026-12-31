/**
 * The part of the intent map skill's title convention that can refuse a map (skills/intent-map/core/titles.py): how long
 * the title is, and that it holds no version, ticket, ID or date. What the skill only advises (a verb first, sentence case,
 * no list, not too few words) is left to it. The patterns are the skill's own; `W` and `D` are Python's \w and \d.
 */

import { textLength } from './schema.ts';

const MAX_CHARS = 50;
const MAX_WORDS = 7;
const W = '[\\p{L}\\p{N}_]';
const D = '\\p{Nd}';
const START = `(?<!${W})`;
const END = `(?!${W})`;
const any = (source: string): RegExp => new RegExp(source, 'giu');
const exact = (source: string): RegExp => new RegExp(source, 'gu');

const VERSIONS = [
  any(`(?<![\\p{L}\\p{N}_.])v${D}+(?:\\.${D}+)*${END}`),
  any(`${START}(?:version|ver\\.?|revision|rev\\.?|release)\\s*#?${D}+(?:\\.${D}+)*${END}`),
  exact(`(?<![\\p{L}\\p{N}_.])${D}+\\.${D}+(?:\\.${D}+)*(?!${W}|\\.${D})`),
];
const TICKETS = [
  exact(`${START}#\\s*${D}+${END}`),
  exact(`${START}[A-Z][A-Z0-9]{1,9}[-_]${D}+${END}`),
  any(`${START}(?:gh|jira|issue|ticket|epic|task|bug|pr)[-_]${D}+${END}`),
  any(`${START}(?:epic|initiative|issue|ticket|story|task|bug|pr|id|sprint|phase|milestone|workstream)\\s*(?:no\\.?\\s*)?[:#-]?\\s*${D}+${END}`),
  any(`${START}[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}${END}`),
];
/** Technical standards that look like ticket numbers. */
const STANDARD = /^(?:SHA|ISO|UTF|TLS|AES|RSA|RFC|COVID|IEC|IEEE|PCI|SOC|HTTP|IPV|X)-/iu;
const FULL_MONTHS = 'January|February|April|June|July|August|September|October|November|December';
const MONTHS = `${FULL_MONTHS}|March|May|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec`;
const DATES = [
  exact(`${START}${D}{4}[-/.]${D}{1,2}(?:[-/.]${D}{1,2})?${END}`),
  exact(`${START}${D}{1,2}[-/]${D}{1,2}[-/](?:${D}{4}|${D}{2})${END}`),
  any(`${START}(?:${MONTHS})\\.?\\s+${D}{1,4}(?:st|nd|rd|th)?${END}`),
  any(`${START}${D}{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTHS})(?:\\.?\\s+${D}{4})?${END}`),
  any(`${START}(?:${FULL_MONTHS})${END}`),
  exact(`${START}Q[1-4](?:[\\s'\\-]?(?:${D}{4}|${D}{2}))?${END}`),
  any(`${START}FY\\s?'?${D}{2,4}${END}`),
  exact(`${START}H[12]\\s*${D}{4}${END}`),
];
const YEAR = exact(`(?<![\\p{L}\\p{N}_$#.,/\\-])(?:19|20)${D}{2}(?![\\p{L}\\p{N}_.,/\\-])`);
/** A number before one of these counts something, so it is not a year. */
const COUNTED = new Set(('users members customers orders items records people requests products files events accounts messages '
  + 'devices books rows entries pages characters words bytes kb mb gb tb ms seconds minutes hours days miles kilometers km '
  + 'locations stores branches teams projects').split(' '));

function found(patterns: RegExp[], title: string): string[] {
  return [...new Set(patterns.flatMap((p) => [...title.matchAll(p)].map((m) => m[0].trim())).filter(Boolean))];
}

/** What the skill's validator refuses in the title of a map marked for handoff, and only warns of in any other map. */
export function titleProblems(value: string, field: string): string[] {
  const title = value.trim();
  if (textLength(title) < 3) return []; // too short: the title check of its own says so
  const out: string[] = [];
  const chars = textLength(title);
  const words = title.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  if (chars > MAX_CHARS) out.push(`${field} is ${chars} characters; keep it to ${MAX_CHARS} or fewer`);
  if (words > MAX_WORDS) out.push(`${field} has ${words} words; use at most ${MAX_WORDS}`);

  const dates = found(DATES, title);
  for (const m of title.matchAll(YEAR)) {
    const next = (title.slice(m.index + m[0].length).trim().split(/\s+/)[0] ?? '').replace(/^[.,;:!?()]+|[.,;:!?()]+$/g, '').toLowerCase();
    if (!COUNTED.has(next) && !dates.some((d) => d.includes(m[0]))) dates.push(m[0]);
  }
  let rest = title;
  for (const d of [...dates].sort((a, b) => textLength(b) - textLength(a))) rest = rest.replaceAll(d, ' ');
  const tickets = found(TICKETS, rest).filter((t) => !STANDARD.test(t));
  for (const [label, list] of [
    ['version number', found(VERSIONS, rest)],
    ['ticket number or ID', tickets.filter((t) => !tickets.some((o) => o !== t && o.includes(t)))],
    ['date', dates],
  ] as const) {
    if (list.length) out.push(`${field} contains a ${label} (${list.join(', ')}); remove versions, tickets, IDs, and dates from titles`);
  }
  return out;
}
