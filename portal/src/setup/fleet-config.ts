// Fleet-level configuration written during fleet setup. DRAFT is required: setup always turns the add-on on and
// points it at a drafting table, by default <org>/<company-slug>-drafting-table (fleetConfigFor).

export type DraftAdoption = 'already-adopted' | 'want-to-adopt';

export interface FleetConfig {
  draft: {
    enabled: boolean;
    /** An existing DRAFT install (already-adopted) or a new one (want-to-adopt). Null until setup has run. */
    adoption: DraftAdoption | null;
    /** Drafting table repository as org/name. Null until setup has run. */
    drafting_table: string | null;
    /** Local checkout of the DRAFT installation, set when setup pulled it in. */
    install_dir: string | null;
  };
}

/**
 * The configuration before the DRAFT setup step has run: there is no drafting table to check against yet, so the
 * add-on cannot be on. Setup never writes this; it always writes the add-on on, with a drafting table.
 */
export const FLEET_DEFAULTS: FleetConfig = Object.freeze({
  draft: {
    enabled: false,
    adoption: null,
    drafting_table: null,
    install_dir: null,
  },
}) as FleetConfig;

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ADOPTIONS: readonly string[] = ['already-adopted', 'want-to-adopt'];

function slugify(name: string): string {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
}

/** The drafting table setup proposes: <org>/<company-slug>-drafting-table, or '' without an organization. */
export function defaultDraftingTable(org: string, company = ''): string {
  const o = String(org || '').trim();
  const slug = slugify(company) || slugify(o);
  return o && slug ? `${o}/${slug}-drafting-table` : '';
}

/** The default fleet configuration for a company: DRAFT on, with the proposed drafting table. */
export function fleetConfigFor(org: string, company = ''): FleetConfig {
  const table = defaultDraftingTable(org, company);
  if (!table) throw new Error('a GitHub organization is needed to propose the drafting table');
  return { draft: { enabled: true, adoption: 'want-to-adopt', drafting_table: table, install_dir: null } };
}

/**
 * A fleet configuration from a file or overrides. A file written before DRAFT was required may have the add-on off
 * (adoption none, or no-draft): that is read as not set up yet, never as an error, so setup asks for the drafting
 * table again.
 */
export function resolveFleetConfig(overrides: Partial<FleetConfig> | { draft?: Partial<FleetConfig['draft']> } = {}): FleetConfig {
  const draft = { ...FLEET_DEFAULTS.draft, ...(overrides.draft ?? {}) };
  if (draft.enabled !== true || !ADOPTIONS.includes(String(draft.adoption))) return { draft: { ...FLEET_DEFAULTS.draft } };
  return { draft };
}

/** True until the DRAFT setup step has run (including a file written before DRAFT was required). */
export function draftNotSetUp(c: FleetConfig): boolean {
  return c.draft.enabled !== true;
}

export function validateFleetConfig(c: FleetConfig): string[] {
  const e: string[] = [];
  const d = c.draft;
  if (typeof d.enabled !== 'boolean') e.push('draft.enabled must be a boolean');
  if (d.enabled) {
    if (!ADOPTIONS.includes(String(d.adoption))) e.push('draft.adoption must be already-adopted or want-to-adopt');
    if (typeof d.drafting_table !== 'string' || !REPO.test(d.drafting_table)) e.push('draft.drafting_table must be org/name');
  } else {
    // Not set up yet: nothing else is filled in.
    if (d.adoption !== null) e.push('draft.adoption must be null until DRAFT setup has run');
    if (d.drafting_table !== null) e.push('draft.drafting_table must be null until DRAFT setup has run');
    if (d.install_dir !== null) e.push('draft.install_dir must be null until DRAFT setup has run');
  }
  if (d.install_dir !== null && (typeof d.install_dir !== 'string' || d.install_dir.length === 0)) {
    e.push('draft.install_dir must be a non-empty path or null');
  }
  return e;
}

export function isDraftAddonOn(c: FleetConfig = FLEET_DEFAULTS): boolean {
  return c.draft.enabled === true;
}
