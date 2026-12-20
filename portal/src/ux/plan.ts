// Wake plan for the UX verdict. Independent of Rev's reviewPlan (portal/src/config/review-plan.ts).
// Enablement is the pinned key fleet.uxDesigner: unset means off.

import { changesScreen } from './screen-change.ts';

export interface UxVerdictPlanInput {
  /** True only when fleet.uxDesigner is set. Unset or false skips the UX Designer. */
  uxDesignerEnabled: boolean;
  files: readonly string[];
}

export type UxVerdictPlan =
  | { run: true }
  | { run: false; reason: 'ux-designer-unset' | 'no-screen-change' };

export function uxVerdictPlan(input: UxVerdictPlanInput): UxVerdictPlan {
  if (!input.uxDesignerEnabled) return { run: false, reason: 'ux-designer-unset' };
  if (!changesScreen(input.files)) return { run: false, reason: 'no-screen-change' };
  return { run: true };
}
