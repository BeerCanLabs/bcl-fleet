// FinOps agent registration. Lives in the cost module; core asks the loader for this entry
// and never imports the module.

import { finopsName } from './names.ts';

export const FINOPS_ROLE = 'finops';
export const FINOPS_AGENT_ID = 'finops';
export const FINOPS_SKILL = 'finops';
export const FINOPS_SKILL_PATH = 'modules/cost/skills/finops';

export interface FinopsRegistration {
  role: typeof FINOPS_ROLE;
  id: typeof FINOPS_AGENT_ID;
  name: string;
  skill: typeof FINOPS_SKILL;
  skillPath: typeof FINOPS_SKILL_PATH;
}

/** The FinOps agent entry the cost module contributes when it is listed. */
export function registration(moduleConfig?: unknown): FinopsRegistration {
  return {
    role: FINOPS_ROLE,
    id: FINOPS_AGENT_ID,
    name: finopsName(moduleConfig),
    skill: FINOPS_SKILL,
    skillPath: FINOPS_SKILL_PATH,
  };
}
