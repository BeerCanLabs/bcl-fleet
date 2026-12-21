// Fleet status without --verify: each of the six fleet agents' state as the factory's agent list reports it,
// and whether each has an approved catalog model. Reads only; never wakes, resumes or changes an agent.
// See docs/it/install-path.md, "Fleet status: each agent's state and model, without waking anyone".

import type { FactoryTransport } from './factory.ts';
import { readCatalog, readLive } from './factory.ts';
import { agentId } from './plan.ts';
import { approvedModels } from './setup-checks.ts';
import type { FleetDefinition } from './types.ts';

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

/** The agent list: a JSON array (what the factory returns), or an object whose `items` or `agents` is an array. Anything else is not a list. */
function agentListOf(body: unknown): unknown[] | undefined {
  if (Array.isArray(body)) return body;
  const o = rec(body);
  if (Array.isArray(o.items)) return o.items;
  if (Array.isArray(o.agents)) return o.agents;
  return undefined;
}

/** States in which a registered agent can run when woken. */
export const RUNNABLE_STATES = ['SLEEPING', 'IDLE', 'RUNNING', 'WORKING', 'TRAINING'] as const;

export type AgentRunningResult = 'ok' | 'attention' | 'missing' | 'unknown';

export interface AgentRunning {
  id: string;
  name: string;
  state?: string;
  model?: string;
  modelApproved?: boolean;
  result: AgentRunningResult;
  reason: string;
}

export interface AgentsRunningReport {
  agents: AgentRunning[];
  allOk: boolean;
  listRead: boolean;
}

export async function checkAgentsRunning(t: FactoryTransport, company: string, definition: FleetDefinition): Promise<AgentsRunningReport> {
  const roles = definition.roles;
  const ids = roles.map((r) => agentId(company, r.role));

  let rows: Array<Record<string, unknown>> | undefined;
  let listProblem = '';
  try {
    const r = await t.request('GET', '/api/v1/registry/agents');
    if (r.status === 200) {
      const list = agentListOf(r.body);
      if (list) rows = list.map(rec);
      else listProblem = 'the factory agent list answered in a shape that is not an agent list, so the state is not known';
    } else {
      const denied = r.status === 401 || r.status === 403 ? '; the signed-in person may not be allowed to read agents' : '';
      listProblem = `could not read the factory agent list (HTTP ${r.status})${denied}`;
    }
  } catch (e) {
    listProblem = `could not read the factory agent list (${e instanceof Error ? e.message : String(e)})`;
  }

  const { live } = await readLive(t, ids);
  let approved: Array<{ id: string }> | undefined;
  let catalogProblem = '';
  try {
    approved = approvedModels((await readCatalog(t)).models);
  } catch (e) {
    catalogProblem = e instanceof Error ? e.message : String(e);
  }

  const agents = roles.map((role): AgentRunning => {
    const id = agentId(company, role.role);
    const a = live.agents[id];
    const model = a?.models?.currentModel ?? (typeof a?.policy.currentModel === 'string' ? a.policy.currentModel : undefined);
    const modelApproved = model && approved ? approved.some((m) => m.id === model) : undefined;
    const base = { id, name: role.name, ...(model ? { model } : {}), ...(modelApproved !== undefined ? { modelApproved } : {}) };

    if (!rows) return { ...base, result: 'unknown', reason: listProblem };
    const row = rows.find((x) => String(x.id ?? '') === id);
    if (!row) return { ...base, result: 'missing', reason: 'not in the factory agent list' };

    const state = typeof row.state === 'string' && row.state ? row.state : undefined;
    const problems: string[] = [];
    const retired = (row.retiredAt !== undefined && row.retiredAt !== null)
      || (state !== undefined && (state.startsWith('RETIRED') || state === 'PURGED'));
    if (retired) problems.push(`retired${state ? ` (state ${state})` : ''}`);
    else if (!state) problems.push('the factory agent list reports no state for it');
    else if (!(RUNNABLE_STATES as readonly string[]).includes(state)) problems.push(`state ${state} stops it from running`);

    if (!model) problems.push('no model');
    else if (!approved) problems.push(`model ${model}, but ${catalogProblem || 'the factory model catalog could not be read'}`);
    else if (!modelApproved) problems.push(`model ${model} is not an approved model in the factory catalog`);

    const withState = { ...base, ...(state ? { state } : {}) };
    if (problems.length) return { ...withState, result: 'attention', reason: problems.join('; ') };
    return { ...withState, result: 'ok', reason: `state ${state}, model ${model}` };
  });

  return { agents, allOk: agents.every((a) => a.result === 'ok'), listRead: Boolean(rows) };
}

export function renderAgentsRunning(report: AgentsRunningReport, opts: { verify?: boolean } = {}): string {
  const wakeNote = opts.verify ? 'this section wakes no agent' : 'no agent is woken';
  const lines = [`Fleet agents running, with a model (states as the factory's agent list reports them; ${wakeNote}):`];
  for (const a of report.agents) {
    const label = a.result === 'ok' ? 'ok       ' : a.result.padEnd(9);
    lines.push(`  ${label}  ${a.name}  ${a.id}  state ${a.state ?? (a.result === 'missing' ? '(not listed)' : '(unknown)')}  model ${a.model ?? '(none)'}${a.result === 'ok' ? '' : `  - ${a.reason}`}`);
  }
  if (report.allOk) lines.push(`All ${report.agents.length} fleet agents are set up to run, each with an approved model.`);
  else {
    const bad = report.agents.filter((a) => a.result !== 'ok').map((a) => `${a.name} (${a.result}: ${a.reason})`);
    lines.push(`Not confirmed: ${bad.join('; ')}.`);
  }
  return `${lines.join('\n')}\n`;
}
