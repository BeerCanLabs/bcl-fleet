// Role-specific grooming views (process/grooming.md). Deterministic: no model in the loop.

import { itemVersion, type GroomingItem } from './item.ts';
import { approvalRoles, type ApprovalRule, type GroomingRole } from './roles.ts';

export interface ViewSection { heading: string; body: string }

export interface RoleView {
  role: GroomingRole;
  item: string;
  level: GroomingItem['level'];
  title: string;
  version: string;
  decision: string;
  sections: ViewSection[];
  text: string;
}

const USER_FACING = /\b(page|screen|button|copy|label|empty|loading|error|account|click|shows?|lists?|displays?|accessib)/i;
const NO_UI = /\bno user-facing change\b/i;

function lines(items: string[], empty = '(none listed)'): string {
  return items.length ? items.map((s) => `- ${s}`).join('\n') : empty;
}

function criteria(item: GroomingItem, withVerify: boolean): string {
  if (!item.acceptance_criteria.length) return '(none listed)';
  return item.acceptance_criteria.map((ac) => {
    const core = `${ac.id}: Given ${ac.given}; when ${ac.when}; then ${ac.then}`;
    return withVerify && ac.verify ? `${core} (${ac.verify})` : core;
  }).join('\n');
}

function engineeringSummary(item: GroomingItem): string {
  const bits = [item.lenses.architecture, item.lenses.security, item.lenses.testability].filter(Boolean);
  if (!bits.length && item.dependencies.length) bits.push(`Depends on ${item.dependencies.join(', ')}.`);
  if (!bits.length) return 'No engineering detail on this item.';
  const joined = bits.join(' ');
  return joined.length > 220 ? `${joined.slice(0, 217)}...` : joined;
}

function designHasUi(item: GroomingItem): boolean {
  const design = item.lenses.design ?? '';
  if (NO_UI.test(design)) return false;
  if (design.trim()) return true;
  if (item.acceptance_criteria.some((ac) => USER_FACING.test(`${ac.given} ${ac.when} ${ac.then}`))) return true;
  if (item.map?.slices.some((s) => USER_FACING.test(s.demo_line))) return true;
  return false;
}

function productSections(item: GroomingItem): ViewSection[] {
  const sections: ViewSection[] = [];
  if (item.outcome) sections.push({ heading: 'Outcome', body: item.outcome });
  if (item.goal) sections.push({ heading: 'Goal', body: item.goal });
  if (item.success_measure) sections.push({ heading: 'Success measure', body: item.success_measure });
  sections.push({ heading: 'In scope', body: lines(item.scope_in) });
  sections.push({ heading: 'Out of scope', body: lines(item.scope_out) });
  if (item.acceptance_criteria.length) sections.push({ heading: 'Acceptance criteria', body: criteria(item, false) });
  if (item.stories.length) sections.push({ heading: 'Stories', body: lines(item.stories) });
  if (item.map) {
    sections.push({
      heading: 'Working at end of each phase',
      body: item.map.phases.map((p) => `Phase ${p.phase}: ${p.working}`).join('\n'),
    });
  }
  sections.push({ heading: 'Engineering summary', body: engineeringSummary(item) });
  return sections;
}

function designSections(item: GroomingItem): ViewSection[] {
  if (!designHasUi(item)) {
    return [{
      heading: 'User-facing change',
      body: 'This item has no user-facing change. You can record na for the design dimension.',
    }];
  }
  const sections: ViewSection[] = [];
  if (item.lenses.design) sections.push({ heading: 'Design', body: item.lenses.design });
  const uiCriteria = item.acceptance_criteria.filter((ac) => USER_FACING.test(`${ac.given} ${ac.when} ${ac.then}`));
  if (uiCriteria.length) {
    sections.push({
      heading: 'What the user sees or does',
      body: uiCriteria.map((ac) => `${ac.id}: ${ac.then}`).join('\n'),
    });
  }
  if (item.map) {
    sections.push({
      heading: 'Demo lines',
      body: item.map.slices.map((s) => `Demo ${s.demo} (${s.name}): ${s.demo_line}`).join('\n'),
    });
  }
  if (!sections.length) sections.push({ heading: 'User-facing change', body: item.lenses.product ?? item.goal ?? item.title });
  return sections;
}

function engineeringSections(item: GroomingItem): ViewSection[] {
  const sections: ViewSection[] = [];
  if (item.lenses.architecture) sections.push({ heading: 'Architecture', body: item.lenses.architecture });
  sections.push({ heading: 'Dependencies', body: lines(item.dependencies) });
  if (item.acceptance_criteria.length) sections.push({ heading: 'Test plan', body: criteria(item, true) });
  if (item.lenses.security) sections.push({ heading: 'Security and authorization', body: item.lenses.security });
  if (item.lenses.testability) sections.push({ heading: 'Testability', body: item.lenses.testability });
  if (item.size_hours !== null) sections.push({ heading: 'Size', body: `${item.size_hours} hours` });
  if (item.stories.length) sections.push({ heading: 'Stories', body: lines(item.stories) });
  if (item.map) {
    sections.push({
      heading: 'Slices and dependencies',
      body: item.map.slices.map((s) => {
        const deps = s.depends_on.length ? s.depends_on.join(', ') : 'none';
        return `${s.id} ${s.name} (phase ${s.phase}, stories ${s.stories.join(', ')}, depends on ${deps})`;
      }).join('\n'),
    });
  }
  return sections;
}

const DECISION: Record<GroomingRole, string> = {
  product: 'Decide whether this outcome, scope, and acceptance criteria are the right work.',
  design: 'Decide whether the user-facing change is right, or record na if there is none.',
  engineering: 'Decide whether the approach, dependencies, tests, and security impact are sound.',
};

function render(view: Omit<RoleView, 'text'>): string {
  const parts = [
    `${view.role} view of ${view.level} ${view.item}: ${view.title}`,
    `version ${view.version}`,
    view.decision,
    ...view.sections.map((s) => `## ${s.heading}\n${s.body}`),
  ];
  return parts.join('\n\n');
}

export function viewForRole(item: GroomingItem, role: GroomingRole, rule?: ApprovalRule): RoleView {
  const sections = role === 'product' ? productSections(item)
    : role === 'design' ? designSections(item)
    : engineeringSections(item);
  const required = approvalRoles(rule);
  if (required.length) {
    sections.push({
      heading: 'Approval rule',
      body: `Roles whose approval counts: ${required.join(', ')}. Counting is done by the approve slice.`,
    });
  }
  const view = {
    role,
    item: item.id,
    level: item.level,
    title: item.title,
    version: itemVersion(item),
    decision: DECISION[role],
    sections,
  };
  return { ...view, text: render(view) };
}
