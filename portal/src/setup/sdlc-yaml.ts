// Build sdlc.yaml for a brand-new product repo from admin defaults and the product's answers. For a repo that was there before Flo's
// tool writes it (skills/onboard-product/onboard_product.py, _sdlc_text); a test keeps the two alike.
// Names repos, people and steps only; never tokens.

import { stringify } from 'yaml';
import { assertNoSecrets } from '../secrets/detect.ts';

export interface SdlcYamlInput {
  repo: string;
  baseBranch: string;
  requiredChecks?: string[];
  board: string;
  scopeId: string;
  name: string;
  pm: string;
  techLead: string;
  purpose?: string;
}

export function buildSdlcYaml(input: SdlcYamlInput): string {
  const checks = (input.requiredChecks ?? []).map((c) => c.trim()).filter(Boolean);
  const doc = {
    repo: input.repo,
    base_branch: input.baseBranch,
    required_checks: checks,
    limits: {
      max_concurrent_stories: 1,
      max_prs_per_story: 3,
      max_sendbacks: 3,
    },
    backlog: {
      provider: 'github',
      project: input.board,
    },
    product: {
      scope_id: input.scopeId,
      name: input.name,
      owner: input.pm,
      pm: input.pm,
      tech_lead: input.techLead,
      ...(input.purpose ? { purpose: input.purpose } : {}),
      backlog: { tool: 'github', board: input.board },
    },
    phase: {
      demo_acceptance_required: true,
    },
  };
  assertNoSecrets(doc);
  const header = `# SDLC config for ${input.repo}, written by Flo as the first commit. Names repos and steps only; never tokens.\n`
    + '# test_command: the full test command of the repo on one line, for example npm test. Cody runs it before review (process/self-check.md).\n';
  return header + stringify(doc);
}
