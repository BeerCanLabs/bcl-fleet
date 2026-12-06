// Definition of Ready checker (process/definition-of-ready.md, process/templates/README.md).
// 1) header matches the JSON Schema, 2) acceptance criteria are observable, 3) signers cover every lens per config.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { type ProductConfig, DEFAULTS, LENSES } from '../config/schema.ts';
import { type Schema, validateSchema } from './jsonschema.ts';

const TEMPLATES = new URL('../../../process/templates/', import.meta.url);
const loadSchema = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(name, TEMPLATES)), 'utf8')) as Schema;

export interface DorResult { ready: boolean; errors: string[]; warnings: string[] }

export function parseFrontMatter(markdown: string): Record<string, unknown> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown);
  if (!m) throw new Error('no YAML front matter header');
  const data = parse(m[1] ?? '') as unknown;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('front matter is not a mapping');
  return data as Record<string, unknown>;
}

const VAGUE = /\b(works?|properly|correctly|fast|quickly|user[- ]friendly|intuitive|robust|seamless(ly)?|etc\.?|as expected|appropriate(ly)?)\b/i;
const MEASURE = /\d|"[^"]+"|'[^']+'|\b(shows?|lists?|returns?|redirect(s|ed)?|displays?|rejects?|logs?|status|error|disabled|enabled|visible|hidden|created|deleted|sent)\b/i;
const PLACEHOLDER = /<[^>]+>/;

interface Signature { role: string; signer: string; lenses: string[]; version: number }

export function checkStory(header: Record<string, unknown>, config: ProductConfig = DEFAULTS): DorResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const kind = header.kind === 'epic' ? 'epic' : 'story';
  errors.push(...validateSchema(loadSchema(`${kind}.schema.json`), header));

  const placeholders = JSON.stringify(header).match(/<[^<>"]+>/g);
  if (placeholders) errors.push(`unfilled template placeholders: ${[...new Set(placeholders)].slice(0, 5).join(' ')}`);

  if (kind === 'story') {
    for (const ac of (header.acceptance_criteria as Array<Record<string, string>> | undefined) ?? []) {
      const then = String(ac.then ?? '');
      if (PLACEHOLDER.test(then)) continue;
      if (VAGUE.test(then) && !MEASURE.test(then.replace(VAGUE, ''))) errors.push(`${ac.id}: "then" is vague; state an observable, measurable result`);
      else if (!MEASURE.test(then)) warnings.push(`${ac.id}: "then" may not be observable; name what a person or test sees`);
    }
  }

  // Signers: every lens the config assigns must be signed by enough people in that role, on the current version.
  const version = header.version as number;
  const sigs = ((header.signatures as Signature[] | undefined) ?? []).filter((s) => s && s.version === version);
  const stale = ((header.signatures as Signature[] | undefined) ?? []).length - sigs.length;
  if (stale > 0) warnings.push(`${stale} signature(s) are for an older version and do not count`);
  const lensesNeeded = kind === 'epic' ? ['product'] : [...LENSES];
  for (const rule of config.dor.signers) {
    const needed = rule.lenses.filter((l) => lensesNeeded.includes(l));
    if (!needed.length) continue;
    for (const lens of needed) {
      const signers = new Set(sigs.filter((s) => s.role === rule.role && s.lenses?.includes(lens)).map((s) => s.signer));
      if (signers.size < rule.min) errors.push(`lens ${lens}: needs ${rule.min} signature(s) from ${rule.role} on version ${version}, has ${signers.size}`);
    }
  }
  if (!config.dor.allow_same_person_multiple_roles) {
    const roleBySigner = new Map<string, Set<string>>();
    for (const s of sigs) roleBySigner.set(s.signer, (roleBySigner.get(s.signer) ?? new Set()).add(s.role));
    for (const [signer, roles] of roleBySigner) if (roles.size > 1) errors.push(`${signer} signed as ${[...roles].join(' and ')}; product does not allow one person in two roles`);
  }
  return { ready: errors.length === 0, errors, warnings };
}

export function checkStoryMarkdown(markdown: string, config?: ProductConfig): DorResult {
  try { return checkStory(parseFrontMatter(markdown), config); }
  catch (err) { return { ready: false, errors: [(err as Error).message], warnings: [] }; }
}
