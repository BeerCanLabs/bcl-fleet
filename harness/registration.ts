// Core fleet registration. Required agents are named here. Optional agents such as FinOps arrive
// only as contributions from listed modules; this file never imports a module package.

import type { ContributedAgent } from './modules.ts';
import type { StartedFleet } from './fleet.ts';

export interface CoreAgent {
  role: string;
  id: string;
  name: string;
}

/** Agents every fleet registers. FinOps is not among them: the cost module contributes it. */
export const CORE_AGENTS: readonly CoreAgent[] = Object.freeze([
  { role: 'flow', id: 'flow', name: 'Flow' },
  { role: 'cody', id: 'cody', name: 'Cody' },
  { role: 'rev', id: 'rev', name: 'Rev' },
]);

/** Core agents plus whatever listed modules contributed. */
export function fleetAgents(fleet: StartedFleet): Array<CoreAgent | ContributedAgent> {
  return [...CORE_AGENTS, ...fleet.contributedAgents];
}
