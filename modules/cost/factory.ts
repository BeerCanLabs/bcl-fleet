// Factory configuration, model catalog, and ledger reads used by Finley estimates.
// The portal never hard-codes role models or prices. Tests and local demos inject a double.

export interface FactoryAgentConfig {
  agentId: string;
  currentModel: string;
  approvedModels: string[];
}

export interface FactoryCatalogPrice {
  name: string;
  inputPerMTok: number;
  outputPerMTok: number;
  /** Input read from the prompt cache, when the factory names a price for it. */
  cachedInputPerMTok?: number | null;
  subscription: boolean;
}

export interface FactoryEstimateSource {
  getAgentConfig(agentId: string): Promise<FactoryAgentConfig>;
  listCatalog(): Promise<FactoryCatalogPrice[]>;
  /** null: the ledger has none. undefined: the ledger was not asked. */
  latestLedgerModel(agentId: string): Promise<string | null | undefined>;
  /** Models Rev actually picks jurors from (the juror helper grant / live helper configs). */
  jurorGrantModels(reviewerAgentId: string): Promise<string[]>;
}

export class FactorySourceError extends Error {
  readonly code: string;
  readonly errors: string[];
  constructor(code: string, errors: string[]) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
  }
}

/** In-memory factory double. Tests change an agent's model or drop a catalog price here. */
export class InMemoryFactorySource implements FactoryEstimateSource {
  private agents = new Map<string, FactoryAgentConfig>();
  private catalog = new Map<string, FactoryCatalogPrice>();
  private ledger = new Map<string, string>();
  private jurorModels: string[] = [];

  setAgent(config: FactoryAgentConfig): void {
    this.agents.set(config.agentId, structuredClone(config));
  }

  setAgentModel(agentId: string, currentModel: string): void {
    const existing = this.agents.get(agentId);
    if (!existing) throw new FactorySourceError('agent_not_found', [`agent ${agentId} not found`]);
    existing.currentModel = currentModel;
    if (!existing.approvedModels.includes(currentModel)) existing.approvedModels.push(currentModel);
  }

  setCatalogPrice(entry: FactoryCatalogPrice): void {
    this.catalog.set(entry.name, structuredClone(entry));
  }

  removeCatalogPrice(model: string): void {
    this.catalog.delete(model);
  }

  setLedgerModel(agentId: string, model: string): void {
    this.ledger.set(agentId, model);
  }

  setJurorGrantModels(models: string[]): void {
    this.jurorModels = [...models];
  }

  async getAgentConfig(agentId: string): Promise<FactoryAgentConfig> {
    const found = this.agents.get(agentId);
    if (!found) throw new FactorySourceError('agent_not_found', [`agent ${agentId} not found`]);
    return structuredClone(found);
  }

  async listCatalog(): Promise<FactoryCatalogPrice[]> {
    return structuredClone([...this.catalog.values()]);
  }

  async latestLedgerModel(agentId: string): Promise<string | null> {
    return this.ledger.get(agentId) ?? null;
  }

  async jurorGrantModels(_reviewerAgentId: string): Promise<string[]> {
    return [...this.jurorModels];
  }
}

export interface RoleAgents {
  chiefArchitect: string;
  finops: string;
  conductor: string;
  coder: string;
  reviewer: string;
  /** Tessa. An estimate is refused without it. */
  qa?: string;
  opsLeader?: string;
}

export function parseRoleAgents(raw: unknown): RoleAgents | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const need = ['chiefArchitect', 'finops', 'conductor', 'coder', 'reviewer'] as const;
  for (const key of need) {
    if (typeof o[key] !== 'string' || !(o[key] as string).trim()) return null;
  }
  const roles: RoleAgents = {
    chiefArchitect: String(o.chiefArchitect).trim(),
    finops: String(o.finops).trim(),
    conductor: String(o.conductor).trim(),
    coder: String(o.coder).trim(),
    reviewer: String(o.reviewer).trim(),
  };
  if (typeof o.qa === 'string' && o.qa.trim()) roles.qa = o.qa.trim();
  if (typeof o.opsLeader === 'string' && o.opsLeader.trim()) roles.opsLeader = o.opsLeader.trim();
  return roles;
}
