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
 * Used only when no fleet configuration is given at all (for example a DoR check run without --fleet): there is no
 * drafting table to check against, so the DRAFT architecture check is skipped, as before. It is not a valid fleet
 * configuration: setup never writes it, and a file that says DRAFT is off fails validation and the DoR DRAFT gate.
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
 * A fleet configuration from a file or overrides, as written: nothing is quietly changed. validateFleetConfig refuses
 * a file that has DRAFT off (such as one written before DRAFT was required, with adoption none or no-draft) or an
 * unknown adoption, and says to name the drafting table.
 */
export function resolveFleetConfig(overrides: Partial<FleetConfig> | { draft?: Partial<FleetConfig['draft']> } = {}): FleetConfig {
  return { draft: { ...FLEET_DEFAULTS.draft, ...(overrides.draft ?? {}) } };
}

/** The plain message for a fleet configuration with DRAFT off or no drafting table. */
export const DRAFT_REQUIRED_MESSAGE =
  'DRAFT is required, and this fleet configuration has no drafting table. Run the DRAFT setup step (node portal/src/setup/cli.ts --org <org>) to name one.';

export function validateFleetConfig(c: FleetConfig): string[] {
  const e: string[] = [];
  const d = c.draft;
  // A fleet configuration is only ever written by the DRAFT setup step, so DRAFT is on in every valid one.
  if (d.enabled !== true) {
    e.push(DRAFT_REQUIRED_MESSAGE);
    return e;
  }
  if (!ADOPTIONS.includes(String(d.adoption))) e.push('draft.adoption must be already-adopted or want-to-adopt');
  if (typeof d.drafting_table !== 'string' || !REPO.test(d.drafting_table)) e.push('draft.drafting_table must be org/name');
  if (d.install_dir !== null && (typeof d.install_dir !== 'string' || d.install_dir.length === 0)) {
    e.push('draft.install_dir must be a non-empty path or null');
  }
  return e;
}

export function isDraftAddonOn(c: FleetConfig = FLEET_DEFAULTS): boolean {
  return c.draft.enabled === true;
}
