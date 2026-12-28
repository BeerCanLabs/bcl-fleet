// Parse a grooming item (epic, story, or epic map) and stamp its version (process/approval-comment.md).

import { createHash } from 'node:crypto';
import { parseLimitedYaml } from '../limited-yaml.ts';
import { parseFrontMatter } from '../dor/validate.ts';
import { parseEpicMap, type EpicMap } from '../epicmap/validate.ts';

export type ItemLevel = 'epic' | 'story' | 'epic_map';

export interface AcceptanceCriterion {
  id: string;
  given: string;
  when: string;
  then: string;
  verify?: string;
}

export interface GroomingItem {
  id: string;
  level: ItemLevel;
  title: string;
  body: string;
  document_version: number | null;
  outcome?: string;
  goal?: string;
  success_measure?: string;
  scope_in: string[];
  scope_out: string[];
  acceptance_criteria: AcceptanceCriterion[];
  lenses: Record<string, string>;
  dependencies: string[];
  size_hours: number | null;
  stories: string[];
  map?: EpicMap;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

function asStringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x)).filter((s) => s.trim().length > 0);
}

function asLenses(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string' && val.trim()) out[k] = val;
  }
  return out;
}

function asCriteria(v: unknown): AcceptanceCriterion[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((row, i) => {
    if (!row || typeof row !== 'object') return [];
    const r = row as Record<string, unknown>;
    return [{
      id: asString(r.id) ?? `AC${i + 1}`,
      given: asString(r.given) ?? '',
      when: asString(r.when) ?? '',
      then: asString(r.then) ?? '',
      verify: asString(r.verify),
    }];
  });
}

function markdownBody(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

/** First 12 hex characters of SHA-256(title + newline + body), trailing whitespace trimmed per line. */
export function versionStamp(title: string, body: string): string {
  const trimLines = (s: string) => s.split(/\r?\n/).map((line) => line.trimEnd()).join('\n');
  const payload = `${trimLines(title)}\n${trimLines(body)}`;
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 12);
}

function fromMarkdown(text: string): GroomingItem {
  const header = parseFrontMatter(text);
  const kind = header.kind === 'epic' ? 'epic' : 'story';
  const title = asString(header.title) ?? '';
  const body = markdownBody(text);
  const scope = header.scope && typeof header.scope === 'object' ? header.scope as Record<string, unknown> : {};
  const number = header.number;
  const ref = asString(header.ref);
  const id = ref ?? (typeof number === 'number' ? `#${number}` : asString(header.title) ?? 'item');
  return {
    id,
    level: kind,
    title,
    body,
    document_version: typeof header.version === 'number' ? header.version : null,
    outcome: asString(header.outcome),
    goal: asString(header.goal),
    success_measure: asString(header.success_measure),
    scope_in: asStringList(scope.in),
    scope_out: asStringList(scope.out),
    acceptance_criteria: asCriteria(header.acceptance_criteria),
    lenses: asLenses(header.lenses),
    dependencies: asStringList(header.dependencies),
    size_hours: typeof header.size_hours === 'number' ? header.size_hours : null,
    stories: asStringList(header.stories),
  };
}

function fromEpicMap(text: string): GroomingItem {
  const map = parseEpicMap(text);
  const title = map.epic?.title ?? `Epic ${map.epic?.number ?? ''}`.trim();
  return {
    id: `#${map.epic.number}`,
    level: 'epic_map',
    title,
    body: text,
    document_version: typeof map.version === 'number' ? map.version : null,
    outcome: undefined,
    scope_in: [],
    scope_out: [],
    acceptance_criteria: [],
    lenses: {},
    dependencies: [],
    size_hours: null,
    stories: map.stories ?? [],
    map,
  };
}

export function parseGroomingItem(text: string): GroomingItem {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('---')) return fromMarkdown(text);
  const data = parseLimitedYaml(text);
  if (data && typeof data === 'object' && !Array.isArray(data) && (data as { kind?: string }).kind === 'epic-map') {
    return fromEpicMap(text);
  }
  throw new Error('grooming item must be an epic, a story, or an epic map');
}

export function itemVersion(item: GroomingItem): string {
  return versionStamp(item.title, item.body);
}
