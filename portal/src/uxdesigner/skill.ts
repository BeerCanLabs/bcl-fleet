// Load the UX Designer skill from skills/ux-designer/. The live agent reads these files on start.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import type { GitHubPermissions } from '../../../access/interface.ts';

export const UX_DESIGNER_SKILL_ID = 'ux-designer';

export interface LoadedUxDesignerSkill {
  id: string;
  version: string;
  summary: string;
  markdown: string;
  permissions: GitHubPermissions;
  neverMerge: boolean;
  neverDeploy: boolean;
}

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function loadUxDesignerSkill(root = DEFAULT_ROOT): LoadedUxDesignerSkill {
  const dir = join(root, 'skills', 'ux-designer');
  const markdown = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  const raw = parse(readFileSync(join(dir, 'skill.yaml'), 'utf8')) as unknown;
  const doc = asRecord(raw);
  if (!doc) throw new Error('ux-designer skill.yaml is not an object');
  const id = String(doc.id ?? '');
  if (id !== UX_DESIGNER_SKILL_ID) throw new Error(`expected skill id ${UX_DESIGNER_SKILL_ID}, got ${id || '(missing)'}`);
  const needs = asRecord(doc.needs);
  const access = asRecord(needs?.access);
  const github = asRecord(access?.github);
  const permissions = (asRecord(github?.permissions) ?? {}) as GitHubPermissions;
  const rules = Array.isArray(doc.rules) ? doc.rules.map(String) : [];
  const neverMerge = rules.some((r) => /never merge/i.test(r)) && /\*\*Merge\*\*|never merge/i.test(markdown);
  const neverDeploy = rules.some((r) => /never deploy/i.test(r)) && /\*\*Deploy\*\*|never deploy/i.test(markdown);
  if (!neverMerge || !neverDeploy) throw new Error('ux-designer skill must forbid merge and deploy');
  return {
    id,
    version: String(doc.version ?? ''),
    summary: String(doc.summary ?? ''),
    markdown,
    permissions,
    neverMerge,
    neverDeploy,
  };
}
