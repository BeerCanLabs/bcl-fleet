// Archie revises an epic map from the team's comments. Deterministic: no model in the loop.
// Never marks a map approved.

import { validateMap } from '../../../packages/map-design-system/src/validate.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import type { MapComment } from './comments.ts';

export class ReviseError extends Error {
  readonly code: 'revision_invalid' | 'map_invalid';
  readonly errors: string[];
  constructor(code: ReviseError['code'], errors: string[]) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
  }
}

interface EpicMapData {
  kind?: string;
  version?: number;
  epic?: { id?: string; title?: string; outcome?: string };
  approval?: { required?: boolean; state?: string };
  lanes?: Array<{ id?: string; name?: string }>;
  phases?: Array<{ phase?: number; working?: string }>;
  demos?: Array<{
    id?: string;
    demo?: number;
    name?: string;
    lane_id?: string;
    phase?: number;
    demo_line?: string;
    observable?: string;
    value_statement?: string;
  }>;
  edges?: Array<{ from?: string; to?: string; label?: string; intent?: string }>;
}

function clip(text: string, max = 240): string {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function reviseEpicMapFromComments(current: unknown, comments: MapComment[]): {
  data: unknown;
  summary: string[];
} {
  if (!comments.length) throw new ReviseError('revision_invalid', ['send at least one comment to Archie']);
  if (!isObj(current) || current.kind !== 'epic-map') {
    throw new ReviseError('revision_invalid', ['Archie revises epic maps']);
  }
  assertNoSecrets({ comments: comments.map((c) => c.text) });
  const next = structuredClone(current) as EpicMapData;
  next.version = (typeof next.version === 'number' ? next.version : 1) + 1;
  if (next.approval) next.approval.state = 'proposed';
  const summary: string[] = [];

  for (const comment of comments) {
    const asked = clip(comment.text);
    if (comment.target.kind === 'demo') {
      const demo = (next.demos ?? []).find((d) => d.id === comment.target.id);
      if (!demo) continue;
      demo.observable = `Team asked: ${asked}`;
      summary.push(`Demo ${demo.demo ?? ''} (${demo.name ?? demo.id}): updated the observable from ${comment.author}'s comment.`);
      continue;
    }
    if (comment.target.kind === 'slice') {
      const lane = (next.lanes ?? []).find((l) => l.id === comment.target.id);
      if (!lane) continue;
      const demo = (next.demos ?? []).find((d) => d.lane_id === lane.id);
      if (demo) demo.value_statement = `Team asked: ${asked}`;
      const phase = (next.phases ?? []).find((p) => p.phase === demo?.phase);
      if (phase) phase.working = `Phase ${phase.phase} delivers: ${asked}`;
      summary.push(`Slice ${lane.name ?? lane.id}: updated the slice from ${comment.author}'s comment.`);
      continue;
    }
    if (comment.target.kind === 'epic') {
      if (!next.epic) continue;
      next.epic.outcome = `Team asked: ${asked}`;
      summary.push(`Epic ${next.epic.title ?? next.epic.id}: updated the outcome from ${comment.author}'s comment.`);
      continue;
    }
    if (comment.target.kind === 'dependency') {
      const [from, to] = comment.target.id.split('->');
      const edge = (next.edges ?? []).find((e) => e.from === from && e.to === to);
      if (!edge) continue;
      edge.intent = `Team asked: ${asked}`;
      summary.push(`Dependency ${from} → ${to}: updated the intent from ${comment.author}'s comment.`);
    }
  }

  if (!summary.length) throw new ReviseError('revision_invalid', ['none of the comments match this epic map']);
  const check = validateMap(next);
  if (!check.ok) throw new ReviseError('map_invalid', check.errors);
  return { data: next, summary };
}
