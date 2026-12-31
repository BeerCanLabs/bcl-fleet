import { actionGapText, FACTORY_CAME_FIRST, ACTIONS_NOTE, type ActionGap } from '../../access/action-grants.ts';
import { readLive, type FactoryTransport } from './factory.ts';
import { agentId, helperDiffers, jurorId, selectedRoles } from './plan.ts';
import type { Answers, FleetDefinition, InstallRecord, LiveState } from './types.ts';
import { type AppPermissionCheck, checkAppPermissions } from './app-permissions.ts';

export interface StatusReport {
  factory: string;
  company: string;
  definitionVersion: string;
  agents: Array<{ id: string; role: string; present: boolean; model?: string; skills: Array<{ id: string; version: string }> }>;
  apps: Array<{ id: string; installedRepos: string[] }>;
  secrets: Array<{ id: string; names: string[] }>;
  helpers: string[];
  /** The fleet's helpers whose text on the factory is not this definition's. */
  helpersOutdated: string[];
  /** Those whose text the factory did not give. */
  helpersUnread: string[];
  healthy: boolean;
  /** What each agent's skills declare and nobody approved yet, on a factory that refuses it until then. */
  actions: Array<{ id: string; gaps: ActionGap[] | number }>;
  /** Each fleet agent's GitHub App permissions compared with its minimum (GA gap 4). */
  appPermissions?: AppPermissionCheck[];
}

export async function statusFleet(opts: {
  transport: FactoryTransport;
  definition: FleetDefinition;
  record: InstallRecord;
}): Promise<StatusReport> {
  const { definition, record, transport } = opts;
  const answers: Answers = record.answers;
  const roles = selectedRoles(definition, answers);
  const ids = roles.map((r) => agentId(record.company, r.role));
  const { live } = await readLive(transport, ids, [jurorId(record.company)]);
  return { ...reportFromLive(record, definition, live), appPermissions: checkAppPermissions(definition, record.company, live) };
}

export function reportFromLive(record: InstallRecord, definition: FleetDefinition, live: LiveState): StatusReport {
  const roles = selectedRoles(definition, record.answers);
  const agents = roles.map((r) => {
    const id = agentId(record.company, r.role);
    const a = live.agents[id];
    return {
      id, role: r.role, present: Boolean(a),
      model: a?.models?.currentModel ?? (typeof a?.policy.currentModel === 'string' ? a.policy.currentModel : undefined),
      skills: a?.skills ?? [],
    };
  });
  const apps = roles.filter((r) => r.github).map((r) => {
    const id = agentId(record.company, r.role);
    return { id, installedRepos: live.apps[id]?.installedRepos ?? [] };
  });
  const secrets = roles.map((r) => {
    const id = agentId(record.company, r.role);
    return { id, names: live.secrets[id] ?? [] };
  });
  return {
    factory: record.factory,
    company: record.company,
    definitionVersion: record.definitionVersion,
    agents,
    apps,
    secrets,
    helpers: live.helpers,
    helpersOutdated: [jurorId(record.company)].filter((id) => helperDiffers(definition, live, id)),
    helpersUnread: live.helpersUnread ?? [],
    actions: agents.flatMap(({ id }) => { const gaps = live.agents[id]?.actionGaps; return gaps === undefined ? [] : [{ id, gaps }]; }),
    healthy: agents.every((a) => a.present),
  };
}

/** Whether an agent has an action the factory refuses because nobody approved it. */
export const anyActionsWaiting = (report: StatusReport): boolean => report.actions.some((a) => Array.isArray(a.gaps) && a.gaps.length > 0);

/** The approved actions of each agent; '' on a factory that does not ask for approval. */
export function renderActions(report: StatusReport): string {
  if (!report.actions.length) return '';
  const lines = ['Approved actions (what the factory lets each agent do at connected systems):'];
  for (const { id, gaps } of report.actions) {
    if (typeof gaps === 'number') lines.push(`  unknown  ${id}: could not confirm (HTTP ${gaps})`);
    else if (!gaps.length) lines.push(`  ok       ${id}, for the skills it has`);
    else for (const g of gaps) lines.push(`  waiting  ${id}: ${actionGapText(g)}`);
  }
  if (report.actions.some((a) => Array.isArray(a.gaps) && a.gaps.some((g) => g.nothingDeclared))) lines.push(`${FACTORY_CAME_FIRST}.`);
  if (anyActionsWaiting(report)) lines.push(`${ACTIONS_NOTE}.`);
  return `${lines.join('\n')}\n`;
}

export function renderStatus(report: StatusReport): string {
  const lines = [
    `Fleet status  ${report.company} @ ${report.factory}  definition ${report.definitionVersion}`,
    '',
    'Agents:',
  ];
  for (const a of report.agents) lines.push(`  ${a.present ? 'ok' : 'missing'}  ${a.id}  model ${a.model ?? '(none)'}  skills ${a.skills.map((s) => `${s.id}@${s.version}`).join(', ') || '(none)'}`);
  lines.push('', 'GitHub Apps:');
  for (const a of report.apps) lines.push(`  ${a.id}  ${a.installedRepos.join(', ') || '(not installed)'}`);
  lines.push('', 'Keymaster references:');
  for (const s of report.secrets) lines.push(`  ${s.id}  ${s.names.join(', ') || '(none)'}`);
  if (report.helpersOutdated.length || report.helpersUnread.length) {
    lines.push('', 'Juror helper:');
    for (const id of report.helpersOutdated) lines.push(`  outdated  ${id}: its text is not the one of this definition; factory fleet upgrade brings it up to date`);
    for (const id of report.helpersUnread) lines.push(`  unread   ${id}: its text could not be read, so it is not known whether it is this definition's`);
  }
  lines.push('', report.healthy ? 'Healthy.' : 'Not healthy: a required agent is missing.');
  return `${lines.join('\n')}\n`;
}
