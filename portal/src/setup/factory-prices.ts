// The models and prices an estimate is made from, read from the running factory (modules/cost/README.md, "Where the
// models and prices come from"). Reads only. An address that cannot be read refuses the estimate and is named: no price
// is guessed. Shapes: agent-factory `GET /api/v1/models` (`models`, each with `name` and `price`), `/agents/:id/models`
// (`currentModel`, `approvedModels`), `/registry/subagents` (a list, each with `approvedModels`) and `/ledger` (rows).

import { rec, type FactoryAnswer } from './factory-client.ts';

/** Reads one factory address; null when the factory did not answer. */
export type FactoryRead = (path: string) => Promise<FactoryAnswer | null>;

export class FactoryPricesError extends Error {
  readonly code = 'factory_unavailable';
  readonly errors: string[];
  constructor(what: string) {
    super(`factory_unavailable: ${what}`);
    this.errors = [what];
  }
}

const price = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** The entries of the factory's model list, or null when the answer is not one. */
export function modelList(answer: FactoryAnswer | null): Array<Record<string, unknown>> | null {
  const body = answer?.body;
  const list = Array.isArray(body) ? body : rec(body).models ?? rec(body).items;
  return answer?.status === 200 && Array.isArray(list) ? list.map(rec) : null;
}

export function pricesOf(entry: Record<string, unknown> | undefined): { inputPerMTok: number | null; outputPerMTok: number | null; cachedInputPerMTok: number | null } {
  const p = rec(entry?.price);
  return { inputPerMTok: price(p.inputPerMTok), outputPerMTok: price(p.outputPerMTok), cachedInputPerMTok: price(p.cacheReadPerMTok) };
}

/** The fleet's helpers with the models an admin granted them. A helper with no grant has none, as on the factory. */
export function helperList(answer: FactoryAnswer | null): Map<string, string[]> | null {
  const body = answer?.body;
  if (answer?.status !== 200 || !Array.isArray(body)) return null;
  return new Map(body.map(rec).map((h) => [String(h.id ?? ''), Array.isArray(h.approvedModels) ? h.approvedModels.filter((m): m is string => typeof m === 'string' && m !== '') : []]));
}

/** What the factory lets a helper run on, in the order it names them: its grant, without models it no longer offers. */
export function usableModels(granted: string[], offered: Array<Record<string, unknown>>): string[] {
  const names = new Set(offered.map((m) => m.name));
  return [...new Set(granted)].filter((m) => names.has(m)).sort();
}

/** `modules/cost/factory.ts`, FactoryEstimateSource, over the factory's API. One per estimate: each address is read once. */
export function factoryPrices(readOnce: FactoryRead, now: () => number = Date.now) {
  const seen = new Map<string, Promise<FactoryAnswer | null>>();
  const read = (path: string) => seen.get(path) ?? seen.set(path, readOnce(path)).get(path)!;
  const refuse = (what: string, a: FactoryAnswer | null): never => {
    throw new FactoryPricesError(`${what} could not be read from the factory (${a ? `HTTP ${a.status}${a.status === 401 || a.status === 403 ? ', it was refused' : ''}` : 'it did not answer'}), so no estimate was made`);
  };
  const models = async () => {
    const a = await read('/api/v1/models');
    return modelList(a) ?? refuse('the model list', a);
  };
  return {
    async getAgentConfig(agentId: string) {
      const a = await read(`/api/v1/agents/${encodeURIComponent(agentId)}/models`);
      if (a?.status !== 200) return refuse(`the model of ${agentId}`, a);
      const { currentModel, approvedModels } = rec(a.body);
      return { agentId, currentModel: typeof currentModel === 'string' ? currentModel : '', approvedModels: Array.isArray(approvedModels) ? approvedModels.map(String) : [] };
    },
    async listCatalog() {
      return (await models()).flatMap((m) => {
        const { inputPerMTok, outputPerMTok, cachedInputPerMTok } = pricesOf(m);
        if (typeof m.name !== 'string' || inputPerMTok === null || outputPerMTok === null) return [];
        return [{ name: m.name, inputPerMTok, outputPerMTok, cachedInputPerMTok, subscription: m.credentialMode === 'subscription' }];
      });
    },
    /** The model of its last call in the last day. The ledger only confirms the model, so not being able to read it refuses nothing. */
    async latestLedgerModel(agentId: string): Promise<string | null> {
      if (!/^[a-z0-9-]+$/.test(agentId)) return null;
      const from = new Date(now() - 24 * 60 * 60_000).toISOString().slice(0, 13) + ':00:00.000Z';
      const a = await read(`/api/v1/ledger?agent=${agentId}&from=${encodeURIComponent(from)}`);
      const calls = a?.status === 200 && Array.isArray(a.body) ? a.body.map(rec).filter((r) => r.type === 'llm' && typeof r.model === 'string') : [];
      return (calls.at(-1)?.model as string | undefined) ?? null;
    },
    async jurorGrantModels(reviewerAgentId: string): Promise<string[]> {
      const a = await read('/api/v1/registry/subagents');
      const helpers = helperList(a) ?? refuse('the helper list', a);
      return usableModels(helpers.get(jurorHelperId(reviewerAgentId)) ?? [], await models());
    },
  };
}

/** The install names the juror helper after the same company as Rev. */
export const jurorHelperId = (revId: string): string => revId.replace(/rev$/, 'juror');

/** Which factory agent has which role, from the company name the install gives the portal. Null without one. */
export function roleAgentsFrom(env: Record<string, string | undefined>): Record<string, string> | null {
  const company = env.PORTAL_FLEET_COMPANY?.trim();
  if (!company) return null;
  const id = (agent: string) => env[`PORTAL_${agent.toUpperCase()}_AGENT_ID`]?.trim() || `${company}-${agent}`;
  return { chiefArchitect: id('archie'), finops: 'finley', conductor: id('flow'), coder: id('cody'), reviewer: id('rev'), qa: id('tessa'), opsLeader: id('thanos') };
}
