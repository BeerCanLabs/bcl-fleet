// Fleet-level configuration written during fleet setup. DRAFT is an optional add-on:
// the default is off, so a fresh install has no DRAFT rule.

export type DraftAdoption = 'none' | 'already-adopted' | 'want-to-adopt';

export interface FleetConfig {
  draft: {
    enabled: boolean;
    adoption: DraftAdoption;
    /** Drafting table repository as org/name, or null when the add-on is off. */
    drafting_table: string | null;
    /** Local checkout of the DRAFT installation, set when setup pulled it in. */
    install_dir: string | null;
  };
}

export const FLEET_DEFAULTS: FleetConfig = Object.freeze({
  draft: {
    enabled: false,
    adoption: 'none',
    drafting_table: null,
    install_dir: null,
  },
}) as FleetConfig;

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ADOPTIONS: DraftAdoption[] = ['none', 'already-adopted', 'want-to-adopt'];

export function resolveFleetConfig(overrides: Partial<FleetConfig> | { draft?: Partial<FleetConfig['draft']> } = {}): FleetConfig {
  return {
    draft: {
      ...FLEET_DEFAULTS.draft,
      ...(overrides.draft ?? {}),
    },
  };
}

export function validateFleetConfig(c: FleetConfig): string[] {
  const e: string[] = [];
  const d = c.draft;
  if (typeof d.enabled !== 'boolean') e.push('draft.enabled must be a boolean');
  if (!ADOPTIONS.includes(d.adoption)) e.push('draft.adoption must be none, already-adopted, or want-to-adopt');
  if (d.enabled) {
    if (d.adoption === 'none') e.push('draft.adoption must be already-adopted or want-to-adopt when the DRAFT add-on is on');
    if (typeof d.drafting_table !== 'string' || !REPO.test(d.drafting_table)) {
      e.push('draft.drafting_table must be org/name when the DRAFT add-on is on');
    }
  } else {
    if (d.adoption !== 'none') e.push('draft.adoption must be none when the DRAFT add-on is off');
    if (d.drafting_table !== null) e.push('draft.drafting_table must be null when the DRAFT add-on is off');
    if (d.install_dir !== null) e.push('draft.install_dir must be null when the DRAFT add-on is off');
  }
  if (d.install_dir !== null && (typeof d.install_dir !== 'string' || d.install_dir.length === 0)) {
    e.push('draft.install_dir must be a non-empty path or null');
  }
  return e;
}

export function isDraftAddonOn(c: FleetConfig = FLEET_DEFAULTS): boolean {
  return c.draft.enabled === true;
}
