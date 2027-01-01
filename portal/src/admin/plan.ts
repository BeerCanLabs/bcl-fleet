// New-product plan built from the saved fleet admin settings. No GitHub calls and no secrets.

import { productNameProblem, slugify } from '../registry/product.ts';
import {
  type FleetAdminSettings,
  missingNewProductSettings,
  missingSettingsMessage,
  type MissingSetting,
  withFleetDefaults,
} from './schema.ts';

export interface NewProductPlanInput {
  name: string;
  scope_id?: string;
}

export type NewProductPlan =
  | {
      configured: false;
      missing: MissingSetting[];
      message: string;
    }
  | {
      configured: true;
      missing: [];
      message: '';
      company_name: string;
      cloud: FleetAdminSettings['cloud'];
      org: string;
      repo: string;
      repoName: string;
      visibility: string;
      template: string;
      base_branch: string;
      required_checks: string[];
      tool: string;
      title: string;
      columns: string[];
      boardTemplate: string;
      boardDescription: string;
    };

export function expandRule(rule: string, { scope_id, name }: { scope_id: string; name: string }): string {
  return String(rule)
    .split('{scope_id}').join(scope_id)
    .split('{name}').join(name)
    .split('{SCOPE}').join(scope_id.replace(/-/g, '').toUpperCase());
}

function repoNameFromRule(rule: string, ids: { scope_id: string; name: string }): string {
  return expandRule(rule, ids).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100);
}

/** Plan the repo, board and cloud defaults for a brand-new product, or name every missing setting. */
export function newProductPlan(saved: FleetAdminSettings, input: NewProductPlanInput): NewProductPlan {
  const settings = withFleetDefaults(saved);
  const name = String(input.name ?? '').trim();
  const scope_id = (input.scope_id && String(input.scope_id).trim()) || slugify(name);
  const missing = missingNewProductSettings(settings);
  // The name is whoever asks to put right, not the fleet admin.
  const noName = productNameProblem(name);
  if (missing.length || noName) {
    return { configured: false, missing: [...missing, ...(noName ? [{ key: 'name', label: 'Product name' }] : [])], message: [missing.length ? missingSettingsMessage(missing) : '', noName].filter(Boolean).join(' ') };
  }

  const p = settings.new_product;
  const repoName = repoNameFromRule(p.repo_name_rule, { scope_id, name });
  const visibility = p.repo_visibility || 'private';
  const title = p.backlog_tool === 'github'
    ? expandRule(p.board_title_rule || '{name}', { scope_id, name }).slice(0, 120)
    : expandRule(p.jira_project_key_rule, { scope_id, name });
  const boardDescription = p.backlog_tool === 'github'
    ? 'a GitHub Projects board "' + title + '" in ' + p.github_org
      + (p.board_template_project ? ', copied from ' + p.board_template_project : (p.board_columns.length ? ', with columns ' + p.board_columns.join(', ') : ''))
      + ', linked to the repo'
    : 'a Jira project with key ' + title + ' (Jira is saved as the backlog tool, but Flo creates a GitHub Projects board for a brand-new product today; creating a Jira project is not built yet)';

  return {
    configured: true,
    missing: [],
    message: '',
    company_name: settings.company_name,
    cloud: { ...settings.cloud },
    org: p.github_org,
    repo: p.github_org + '/' + repoName,
    repoName,
    visibility,
    template: p.repo_template || '',
    base_branch: p.base_branch || '',
    required_checks: [...p.required_checks],
    tool: p.backlog_tool,
    title,
    columns: [...p.board_columns],
    boardTemplate: p.board_template_project || '',
    boardDescription,
  };
}
