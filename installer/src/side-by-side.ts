// Cody, Rev and Tessa do several jobs at the same time (docs/it/install-path.md, "Stories at the same time"). A step of
// its own after the install, like the deploy hook: an older factory, or a person who may not set it, never stops the install.

import { readSideBySide, setSideBySide, SIDE_BY_SIDE_ROLES, type SideBySide, type SideBySideState, type TeamRequest } from '../../access/side-by-side.ts';
import type { FactoryTransport } from './factory.ts';
import { agentId } from './plan.ts';
import { redact } from './secrets.ts';
import type { FleetDefinition } from './types.ts';

/** Sets (with `write`) and reports it. Never throws. */
export async function sideBySide(opts: { transport: FactoryTransport; definition: FleetDefinition; company: string; write: boolean }): Promise<SideBySide> {
  const { transport: t, company } = opts;
  const ids = opts.definition.roles.filter((r) => (SIDE_BY_SIDE_ROLES as readonly string[]).includes(r.role)).map((r) => agentId(company, r.role));
  const request: TeamRequest = async (method, path, body) => {
    // What was read before a write is old, and a policy is written back whole.
    t.forget?.();
    return t.request(method, path, body);
  };
  try {
    const got = opts.write ? await setSideBySide(request, company, ids) : await readSideBySide((path) => t.request('GET', path), ids);
    return { ...got, detail: redact(got.detail) };
  } catch {
    return { state: 'unknown', detail: 'the factory did not answer about jobs at the same time; run the command again' };
  }
}

const LABEL: Record<SideBySideState, string> = {
  ready: 'ready', 'not-set': 'not set', 'factory-too-old': 'not possible yet', 'not-allowed': 'open step', 'team-deleted': 'left as it is', 'chat-of-a-team': 'left as it is', unknown: 'could not confirm',
};

export const renderSideBySide = (s: SideBySide): string => `Stories at the same time (Cody, Rev and Tessa):\n  ${LABEL[s.state]}  ${s.detail}\n`;
