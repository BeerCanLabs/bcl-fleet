// Fleet setup defaults used by guided setup. Admin editing of these values is a separate slice;
// this store only reads them so setup-context and the new-product plan can answer.

export interface NewProductDefaults {
  githubOrg: string;
  repoNameRule: string;
  repoVisibility: string;
  repoTemplate: string;
  backlogTool: string;
  boardTitleRule: string;
  boardColumns: string[];
  jiraProjectKeyRule: string;
}

export interface FleetSettings {
  companyName: string;
  newProduct: NewProductDefaults;
}

export const EMPTY_SETTINGS: FleetSettings = {
  companyName: '',
  newProduct: {
    githubOrg: '',
    repoNameRule: '',
    repoVisibility: '',
    repoTemplate: '',
    backlogTool: '',
    boardTitleRule: '',
    boardColumns: [],
    jiraProjectKeyRule: '',
  },
};

export interface FleetSettingsStore {
  get(): Promise<FleetSettings>;
}

export class MemoryFleetSettingsStore implements FleetSettingsStore {
  private settings: FleetSettings;
  constructor(initial: FleetSettings = EMPTY_SETTINGS) {
    this.settings = structuredClone(initial);
  }
  async get(): Promise<FleetSettings> {
    return structuredClone(this.settings);
  }
  /** Used by tests and by the later admin-settings slice. */
  async put(next: FleetSettings): Promise<FleetSettings> {
    this.settings = structuredClone(next);
    return this.get();
  }
}

const SCOPE = /^[a-z0-9][a-z0-9-]*$/;

export function expandRule(rule: string, vars: { scope_id: string; name: string }): string {
  return String(rule)
    .split('{scope_id}').join(vars.scope_id)
    .split('{name}').join(vars.name)
    .split('{SCOPE}').join(vars.scope_id.replace(/-/g, '').toUpperCase());
}

export interface NewProductPlan {
  configured: boolean;
  org?: string;
  repo?: string;
  repoName?: string;
  visibility?: string;
  template?: string;
  tool?: string;
  title?: string;
  columns?: string[];
  boardDescription?: string;
}

/** What Flo would create for a brand-new product. Does not create anything. */
export function newProductPlan(settings: FleetSettings, input: { name: string; scope_id: string }): NewProductPlan {
  const p = settings.newProduct;
  const configured = Boolean(
    p.githubOrg && p.repoNameRule && p.backlogTool
    && (p.backlogTool === 'github' ? (p.boardTitleRule || p.boardColumns.length) : p.jiraProjectKeyRule),
  );
  if (!configured || !SCOPE.test(input.scope_id || '')) return { configured: false };
  const repoName = expandRule(p.repoNameRule, input).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100);
  const title = p.backlogTool === 'github'
    ? expandRule(p.boardTitleRule || '{name}', input).slice(0, 120)
    : expandRule(p.jiraProjectKeyRule, input);
  const visibility = p.repoVisibility || 'private';
  const boardDescription = p.backlogTool === 'github'
    ? `a GitHub Projects board "${title}" in ${p.githubOrg}`
      + (p.boardColumns.length ? `, with columns ${p.boardColumns.join(', ')}` : '')
      + ', linked to the repo'
    : `a Jira project with key ${title}`;
  return {
    configured: true,
    org: p.githubOrg,
    repo: `${p.githubOrg}/${repoName}`,
    repoName,
    visibility,
    template: p.repoTemplate || '',
    tool: p.backlogTool,
    title,
    columns: p.boardColumns,
    boardDescription,
  };
}
