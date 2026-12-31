// What an agent may do at a connected system, as a factory with approved actions reports it
// (GET /api/v1/agents/:id/action-grants, agent-factory TSK-722). There every call is refused unless a skill of the agent
// declares it and a policy owner approved it. Shared by the installer and the portal's setup page. Reads only.

export interface ActionGap {
  system: string;
  /** Declared by a skill and not approved yet, as "METHOD /path". */
  waiting: string[];
  /** No skill the agent has declares anything for this system, so it can do nothing there. */
  nothingDeclared?: true;
}

export const actionGrantsPath = (agentId: string) => `/api/v1/agents/${encodeURIComponent(agentId)}/action-grants`;

/** The systems the fleet's skills declare actions for. */
const DECLARED_BY_SKILLS = ['github'];

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** What still stops the agent, for each system its policy allows; undefined when the answer cannot be understood. */
export function actionGaps(body: unknown): ActionGap[] | undefined {
  const view = rec(body);
  if (view.applies === false) return [];
  if (!Array.isArray(view.systems)) return undefined;
  return view.systems.map(rec).filter((s) => s.allowed === true).flatMap((s) => {
    const system = String(s.system);
    const actions = Array.isArray(s.actions) ? s.actions.map(rec) : [];
    const waiting = actions.filter((a) => a.approved !== true).map((a) => `${String(a.method)} ${String(a.path)}`);
    if (waiting.length) return [{ system, waiting }];
    return !actions.length && DECLARED_BY_SKILLS.includes(system) ? [{ system, waiting, nothingDeclared: true as const }] : [];
  });
}

/** One gap in plain words, for a person who can close it. */
export function actionGapText(gap: ActionGap): string {
  if (gap.nothingDeclared) return `the factory refuses everything it does on ${gap.system}, reading included, because no skill it has declares anything there; approve the skill adoptions of this fleet release`;
  const some = gap.waiting.slice(0, 3).join(', ');
  const n = gap.waiting.length;
  return `${n} ${n === 1 ? 'action' : 'actions'} on ${gap.system} ${n === 1 ? 'waits' : 'wait'} for approval, and the factory refuses ${n === 1 ? 'it' : 'them'} until then (${some}${n > 3 ? ` and ${n - 3} more` : ''})`;
}

/** Said where a factory was upgraded before the fleet: what gets the agents going again. */
export const FACTORY_CAME_FIRST = 'This factory refuses what no skill declares and nobody approved, and some agents have no skill yet that declares anything, or only versions older than that rule. Approve the skill adoptions of this fleet release, as someone who may set policy. '
  + 'Until then, FACTORY_ENFORCE_DECLARED_ACTIONS=false on the factory only records what it would refuse, so the agents keep working';

/** Said where the factory has no such rule yet and skill adoptions are open. */
export const FLEET_FIRST = 'Approve the skill adoptions of this fleet release before the factory is upgraded. A newer factory refuses what no skill declares, reading GitHub included; on its first start it approves what the skills declare by then';

/** The one statement on who approves the agents' skills and what they may do; every page, plan and guide says this. */
export const WHO_APPROVES_ACTIONS = 'a factory admin who may set policy (policy.set) and decide on skills';

/** Said with open approvals: who can close them, and when a waiting action is not refused. */
export const ACTIONS_NOTE = `Who can approve actions: ${WHO_APPROVES_ACTIONS}. fleet approve lists exactly what waits, and approves that list when that person says yes to it. A factory with FACTORY_ENFORCE_DECLARED_ACTIONS=false only records and refuses nothing`;
