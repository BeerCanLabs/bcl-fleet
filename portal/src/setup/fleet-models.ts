// Fleet setup chooses the model of each fleet agent (docs/whats-left.md, "Choose the agents' models"). The names and prices
// come from the factory's own list. The choice is written with the fleet admin's own factory authorization
// (`PUT /api/v1/agents/:id/models`): the chosen model becomes the one the agent uses, and what it may use besides stays.

import type { PortalSession } from '../session.ts';
import { modelList, pricesOf } from './factory-prices.ts';
import type { FactoryReadiness } from './factory-readiness.ts';

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const words = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []);

export interface ModelAgent { role: string; name: string; id: string; /** Null: none yet, or not known; `problem` says so. */ model: string | null; mayUse: string[]; problem?: string }
export interface ModelChoice { name: string; inputPerMTok: number | null; outputPerMTok: number | null }
export interface ModelsView { agents: ModelAgent[]; choices: ModelChoice[]; message?: string }

export class FleetModels {
  private readonly factory: Pick<FactoryReadiness, 'fleetAgents' | 'request'>;
  constructor(factory: Pick<FactoryReadiness, 'fleetAgents' | 'request'>) { this.factory = factory; }

  async view(session: PortalSession): Promise<{ problem: string } | ModelsView> {
    const found = await this.factory.fleetAgents(session);
    if ('problem' in found) return found;
    const [list, agents] = await Promise.all([
      this.factory.request(session, 'GET', '/api/v1/models'),
      Promise.all(found.agents.map(async ({ role, name, id }): Promise<ModelAgent> => {
        const a = await this.factory.request(session, 'GET', `/api/v1/agents/${encodeURIComponent(id)}/models`);
        if (a?.status !== 200) return { role, name, id, model: null, mayUse: [], problem: `The factory did not show ${name}'s model${a ? ` (HTTP ${a.status})` : ''}.` };
        const b = rec(a.body);
        return { role, name, id, model: typeof b.currentModel === 'string' && b.currentModel ? b.currentModel : null, mayUse: words(b.approvedModels) };
      })),
    ]);
    return { agents, ...this.choicesOf(list) };
  }

  /** Why no model can be chosen now. Undefined when the factory offers one. */
  async noChoice(session: PortalSession): Promise<string | undefined> {
    return this.choicesOf(await this.factory.request(session, 'GET', '/api/v1/models')).message;
  }

  private choicesOf(list: { status: number; body: unknown } | null): Pick<ModelsView, 'choices' | 'message'> {
    const offered = modelList(list);
    if (!offered) return { choices: [], message: `The factory's model list could not be read${list ? ` (HTTP ${list.status})` : ''}, so there is nothing to choose from now. Try again in a moment.` };
    // A person's own subscription is not for the fleet, and a blocked model cannot run.
    const choices = offered.filter((m) => typeof m.name === 'string' && m.name && m.approved !== false && !m.blocked && !(m.credentialMode === 'subscription' && m.scope === 'personal'))
      .map((m) => { const { inputPerMTok, outputPerMTok } = pricesOf(m); return { name: String(m.name), inputPerMTok, outputPerMTok }; });
    return { choices, ...(choices.length ? {} : { message: 'The factory offers no model yet. A factory admin adds one first.' }) };
  }

  /** `models`: a model for each role, or for `all`; a role that is not named keeps its own. */
  async set(session: PortalSession, input: unknown): Promise<{ status: number; message: string; results?: Array<{ role: string; name: string; model: string; set: boolean; detail: string }> }> {
    const view = await this.view(session);
    if ('problem' in view) return { status: 409, message: view.problem };
    if (!view.choices.length) return { status: 409, message: view.message! };
    const wanted = rec(input);
    const roles = view.agents.map((a) => a.role);
    const offered = view.choices.map((c) => c.name);
    const strange = Object.keys(wanted).filter((k) => k !== 'all' && !roles.includes(k));
    if (!Object.keys(wanted).length || strange.length) return { status: 400, message: `models names a model for ${roles.join(', ')}, or for all.${strange.length ? ' At least one name is not one of these.' : ''}` };
    if (Object.values(wanted).some((m) => typeof m !== 'string' || !offered.includes(m))) return { status: 400, message: `Pick a model the factory offers: ${offered.join(', ')}.` };
    const results: Array<{ role: string; name: string; model: string; set: boolean; detail: string }> = [];
    for (const a of view.agents) {
      const model = (wanted[a.role] ?? wanted.all) as string | undefined;
      if (!model) continue;
      if (a.problem) { results.push({ role: a.role, name: a.name, model, set: false, detail: `${a.problem} Nothing was changed for it.` }); continue; }
      const put = await this.factory.request(session, 'PUT', `/api/v1/agents/${encodeURIComponent(a.id)}/models`, { approvedModels: [...new Set([...a.mayUse.filter((m) => offered.includes(m)), model])], currentModel: model, primaryModel: model });
      const set = put?.status === 200 && rec(put.body).currentModel === model;
      results.push({ role: a.role, name: a.name, model, set, detail: set ? model : !put ? 'the factory did not answer' : put.status === 401 || put.status === 403 ? 'the factory did not let you set it; only a factory admin may' : `the factory refused it (HTTP ${put.status})` });
    }
    const failed = results.filter((r) => !r.set);
    return failed.length ? { status: 207, message: `Not every agent has its model. ${failed.map((r) => `${r.name}: ${r.detail}`).join('. ')}.`, results }
      : { status: 200, message: `Done: ${results.map((r) => `${r.name} uses ${r.model}`).join(', ')}.`, results };
  }
}
