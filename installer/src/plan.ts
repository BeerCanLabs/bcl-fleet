import { chatAvailable, chatNotYetText } from '../../access/factory-limits.ts';
import { actionGapText, FACTORY_CAME_FIRST, FLEET_FIRST, WHO_APPROVES_ACTIONS } from '../../access/action-grants.ts';
import { INTENT_MAP_SKILL, THANOS_CLOUD_CREDENTIALS } from './definition.ts';
// Planner: desired state from the definition and answers, compared with live factory state.
// Pure: no I/O, no secrets.

import { envBudget } from './factory.ts';
import { approvedModels } from './setup-checks.ts';
import { addonCallProblem } from './portal-grants.ts';
import { REVIEWER_LOGIN_ENV, REVIEWER_LOGIN_ROLES, reviewerLoginMissing } from './reviewer-login.ts';
import { assertNoSecrets } from './secrets.ts';
import { referenceNames } from './cloud.ts';
import type {
  Answers, CatalogModel, FleetDefinition, FleetPlan, LastApplied, LiveState, PlanCheck, PlanItem, PlanWrite,
} from './types.ts';

export function agentId(company: string, role: string): string {
  return `${company}-${role}`;
}

/** The juror helper of a company's fleet. */
export const jurorId = (company: string): string => `${company}-juror`;

/** Whether the factory holds another text for this helper than the definition. False when it was not read. */
export function helperDiffers(definition: FleetDefinition, live: LiveState, id: string): boolean {
  const have = live.helperRecords?.[id];
  return have !== undefined && have.prompt !== definition.helpers[0]!.prompt;
}

/** The one install path installs every fleet agent in the definition: Flo, Archie, Cody, Rev, Tessa and Thanos. */
export function selectedRoles(definition: FleetDefinition, _answers?: Answers) {
  return definition.roles;
}

function fleetConfig(answers: Answers, ids: Record<string, string>): string {
  return JSON.stringify({
    repos: Object.fromEntries(answers.repos.map((r) => [r, {}])),
    agents: ids,
    chatSurfaces: answers.chatSurfaces,
  });
}

function sameSet(a: unknown, b: unknown): boolean {
  const aa = Array.isArray(a) ? [...a].map(String).sort() : [];
  const bb = Array.isArray(b) ? [...b].map(String).sort() : [];
  return aa.length === bb.length && aa.every((x, i) => x === bb[i]);
}

function catalogModel(id: string | undefined, catalog: CatalogModel[]): CatalogModel | undefined {
  return catalog.find((m) => m.id === id);
}

/** What a missing system stops, for the person who adds it. */
const SYSTEM_FOR: Record<string, string> = { github: 'the GitHub API: issues, pull requests, reviews and merges' };

/** Whether semver `a` is above `b` (release numbers only). */
export function newerThan(a: string, b: string): boolean {
  const parts = (v: string) => v.split(/[.+-]/).slice(0, 3).map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

export function planFleet(opts: {
  definition: FleetDefinition;
  answers: Answers;
  catalog: CatalogModel[];
  live: LiveState;
  lastApplied?: LastApplied;
  factory: string;
  actor: string;
  /** Content hash of each skill version (`id@version`) the fleet ships now. */
  skillContent?: Record<string, string>;
  /** A reviewer login given for this run; it replaces the one on Flo. */
  reviewerLogin?: string;
}): FleetPlan {
  // The install chooses no model (docs/ga.md, "What the install does, and what guided setup does"): each agent's model
  // is chosen in guided setup in the Product Portal. An agent with no approved catalog model is an open setup step.
  const { definition, answers, catalog, live, factory, actor } = opts;
  assertNoSecrets(answers);
  const roles = selectedRoles(definition, answers);
  const ids = Object.fromEntries(roles.map((r) => [r.role, agentId(answers.company, r.role)]));
  const items: PlanItem[] = [];
  const checks: PlanCheck[] = [];
  const writes: PlanWrite[] = [];
  const nextApplied: LastApplied = { agents: {}, skills: { ...opts.lastApplied?.skills } };
  const secretRefs: FleetPlan['secretRefs'] = [];
  const configText = fleetConfig(answers, ids);

  for (const role of definition.roles) {
    const id = ids[role.role]!;
    const liveAgent = live.agents[id];
    const liveModel = liveAgent?.models?.currentModel ?? (typeof liveAgent?.policy.currentModel === 'string' ? liveAgent.policy.currentModel : undefined);
    const hasModel = Boolean(liveModel && approvedModels(catalog).some((m) => m.id === liveModel));
    if (!hasModel) {
      items.push({ op: 'needs', kind: 'model', id, summary: `choose a model for ${id} (${role.name}) in guided setup`, approver: 'fleet admin, in guided setup in the Product Portal' });
    }

    const routes = [...new Set([...role.routes, ...answers.chatSurfaces.map((s) => definition.chatSurfaces.find((c) => c.id === s)?.route ?? s)])];
    const wakeAgents = role.wakeAgents.filter((r) => definition.roles.some((d) => d.role === r)).map((r) => ids[r] ?? agentId(answers.company, r));
    const subagents = role.subagents.map((h) => `${answers.company}-${h}`);
    const env: Record<string, string> = {};
    if (role.env.includes('SDLC_FLEET_CONFIG')) env.SDLC_FLEET_CONFIG = configText;
    if (role.env.includes('SDLC_JUROR_ID')) env.SDLC_JUROR_ID = `${answers.company}-juror`;

    if (Object.hasOwn(REVIEWER_LOGIN_ROLES, role.role)) {
      // A login given now wins; else what is on the agent stays; else the one given to an earlier run is put back.
      const onAgent = (liveAgent?.policy.env as Record<string, string> | undefined)?.[REVIEWER_LOGIN_ENV]?.trim();
      const login = opts.reviewerLogin ?? (onAgent ? undefined : answers.reviewerLogin);
      if (login) env[REVIEWER_LOGIN_ENV] = login;
      checks.push(login || onAgent
        ? { id: 'reviewer-login', status: 'ok', detail: `${id} counts ${login ?? onAgent} as the reviewer` }
        : { id: 'reviewer-login', status: 'warn', detail: reviewerLoginMissing(role.role, id) });
    }

    const budget = envBudget(Object.entries(env).map(([name, value]) => ({ name, value })));
    if (budget.overBudget) checks.push({ id: 'env-budget', status: 'fail', detail: `${id}: policy env is over the factory budget` });

    const desiredPolicy = { routes, wakeAgents, subagents, env };

    if (liveAgent?.policyUnread) {
      checks.push({ id: 'policy-read', status: 'fail', detail: `could not read the policy of ${id} (HTTP ${liveAgent.policyUnread}); run the command again` });
    }

    // The soul text the fleet last wrote, if known: a soul edited on the factory since then is left as it is.
    const wrote = opts.lastApplied?.agents[id]?.soul;
    let soul = wrote;
    if (!liveAgent) soul = role.soul;
    else if (liveAgent.record.soul === role.soul) soul = role.soul;
    else if (liveAgent.record.soul !== undefined) {
      if (liveAgent.record.soul === wrote) {
        soul = role.soul;
        items.push({ op: 'update', kind: 'soul', id, summary: `update the soul text of ${id}` });
        writes.push({ kind: 'soul', id, role: role.role, soul: role.soul });
      } else {
        items.push({ op: 'needs', kind: 'soul', id, summary: `${id}'s soul text differs from the definition and was not written by this installer's last run, so it is left as it is; compare the two and update it on the factory`, approver: 'fleet admin' });
      }
    }

    if (!liveAgent) {
      items.push({ op: 'create', kind: 'agent', id, summary: `create ${role.name} (${id})` });
      writes.push({
        kind: 'agent-create', id, role: role.role,
        record: { id, name: role.name, soul: role.soul, memory: { archetype: 'purpose-built' }, roles: [] },
        policy: desiredPolicy,
      });
    } else if (!liveAgent.policyUnread) {
      const livePolicy = liveAgent.policy ?? {};
      const changed = !sameSet(livePolicy.routes, routes)
        || !sameSet(livePolicy.wakeAgents, wakeAgents)
        || !sameSet(livePolicy.subagents, subagents)
        || JSON.stringify(livePolicy.env ?? {}) !== JSON.stringify({ ...(livePolicy.env as object ?? {}), ...env });
      // The policy write replaces the wake list. An entry the installer never wrote was added on the factory.
      const added = (Array.isArray(livePolicy.wakeAgents) ? livePolicy.wakeAgents.map(String) : [])
        .filter((x) => !wakeAgents.includes(x) && !opts.lastApplied?.agents[id]?.wakeAgents?.includes(x));
      if (added.length) {
        checks.push({ id: 'wake-list', status: 'warn', detail: `applying this removes ${added.join(', ')} from ${id}'s wakeAgents: the definition does not list ${added.length > 1 ? 'them' : 'it'} and this installer did not add ${added.length > 1 ? 'them' : 'it'}. To keep ${added.length > 1 ? 'them' : 'it'}, add ${added.length > 1 ? 'them' : 'it'} again on the factory afterwards.` });
      }
      if (changed) {
        items.push({ op: 'update', kind: 'policy', id, summary: `update owned policy fields on ${id}` });
        writes.push({ kind: 'policy', id, role: role.role, policy: { ...livePolicy, ...desiredPolicy, env: { ...(livePolicy.env as Record<string, string> ?? {}), ...env } } });
      } else {
        items.push({ op: 'keep', kind: 'agent', id, summary: `${id} already matches the definition` });
      }
      if (liveAgent.record.name !== undefined && liveAgent.record.name !== role.name) {
        items.push({ op: 'update', kind: 'name', id, summary: `set display name ${role.name} on ${id}` });
        writes.push({ kind: 'name', id, role: role.role, name: role.name });
      }
    }

    nextApplied.agents[id] = { routes, wakeAgents, subagents, env, ...(soul !== undefined ? { soul } : {}) };

    const haveSkills = new Map((liveAgent?.skills ?? []).map((s) => [s.id, s.version]));
    for (const s of role.skills) {
      const key = `${s.id}@${s.version}`;
      const now = opts.skillContent?.[key];
      const before = opts.lastApplied?.skills?.[key];
      if (now && !before) nextApplied.skills![key] = now;
      if (now && before && now !== before && !items.some((i) => i.kind === 'skill-version' && i.id === key)) {
        items.push({ op: 'needs', kind: 'skill-version', id: key, summary: `${s.id} changed without a new version: the factory keeps the ${s.version} it has, so publish the change under a new version`, approver: 'fleet maintainer' });
      }
      if (haveSkills.get(s.id) === s.version) continue;
      // When the latest intent map cannot be looked up, the copy at hand can be older than the one the agent has.
      if (s.id === INTENT_MAP_SKILL.id && newerThan(haveSkills.get(s.id) ?? '', s.version)) continue;
      // A factory without the feature refuses this version of the skill, so the agent keeps the one it has.
      const problem = s.addon ? addonCallProblem(live.addonCalls) : undefined;
      if (problem) {
        items.push({ op: 'needs', kind: 'addon-calls', id, summary: `${s.id} ${s.version} was not put on ${id}: ${problem}`, approver: 'factory admin' });
        continue;
      }
      items.push({ op: 'needs', kind: 'skill-adoption', id, summary: `adopt ${s.id} ${s.version} on ${id}`, approver: 'person holding skills.adopt.decide; one who may also set policy (policy.set) approves its actions with it' });
      // A skill must be in the factory's skill catalog before an agent can adopt it, so the install registers the
      // fleet's package for it first (once per skill version), then asks for the adoption.
      if (!writes.some((w) => w.kind === 'skill-register' && w.skill?.id === s.id && w.skill.version === s.version)) {
        items.push({ op: 'create', kind: 'skill-package', id: `${s.id}@${s.version}`, summary: `register the ${s.id} ${s.version} skill package in the factory catalog, unless it is there` });
        writes.push({ kind: 'skill-register', id: `${s.id}@${s.version}`, skill: s });
      }
      writes.push({ kind: 'skill-adopt', id, role: role.role, skill: s });
    }

    if (role.github) {
      const app = live.apps[id];
      const wantRepos = answers.githubApps[role.role]?.installRepos ?? answers.repos;
      // Review of #150: on a first install the agents are not on the factory yet, and install creates them; an agent
      // the factory answered is not there has no GitHub App yet, so it keeps "create the GitHub App", as on main.
      const unread = !app && !(!live.agents[id] && live.appReadsAgentAbsent?.[id]) ? live.appReadsUnconfirmed?.[id] : undefined;
      if (unread) {
        items.push({ op: 'needs', kind: 'github-app-unconfirmed', id, summary: `read ${id}'s GitHub App again: the factory did not report it (${unread}), so whether it exists is not known`, approver: 'nobody; run the command again when the factory answers' });
      } else if (!app) {
        items.push({ op: 'needs', kind: 'github-app', id, summary: `create the GitHub App for ${id}`, approver: 'person with credentials.agent.set' });
      } else {
        for (const repo of wantRepos) {
          if (!app.installedRepos.includes(repo)) {
            items.push({ op: 'needs', kind: 'github-install', id, summary: `install ${id}'s GitHub App on ${repo}`, approver: 'repo owner' });
          }
        }
      }
      const have = new Set(live.secrets[id] ?? []);
      // Thanos's cloud credentials are reported on their own (thanos-credentials.ts), not as GitHub App references.
      for (const ref of role.secretRefs.filter((x) => !(role.role === 'thanos' && THANOS_CLOUD_CREDENTIALS.some((c) => c.name === x.name)))) {
        secretRefs.push({ agentId: id, name: ref.name, purpose: ref.purpose, present: referenceNames(ref.name, id).some((n) => have.has(n)) });
        if (!referenceNames(ref.name, id).some((n) => have.has(n))) {
          items.push({ op: 'needs', kind: 'credential', id, summary: `store Keymaster reference ${ref.name} for ${id}`, approver: 'person with credentials.agent.set', detail: { name: ref.name } });
        }
      }
    }

    // A chat that does not work yet needs no token.
    for (const surfaceId of answers.chatSurfaces.filter(chatAvailable)) {
      const surface = definition.chatSurfaces.find((s) => s.id === surfaceId);
      for (const ref of surface?.secretRefs ?? []) {
        const have = new Set(live.secrets[id] ?? []);
        secretRefs.push({ agentId: id, name: ref.name, purpose: ref.purpose, present: referenceNames(ref.name, id).some((n) => have.has(n)) });
        if (!referenceNames(ref.name, id).some((n) => have.has(n))) {
          items.push({ op: 'needs', kind: 'credential', id, summary: `store Keymaster reference ${ref.name} for ${id} (${surfaceId})`, approver: 'person with credentials.agent.set', detail: { name: ref.name } });
        }
      }
    }
  }

  for (const role of definition.roles) {
    const id = ids[role.role]!;
    const gaps = live.agents[id]?.actionGaps;
    if (typeof gaps === 'number') checks.push({ id: 'actions', status: 'warn', detail: `could not confirm which actions of ${id} are approved (HTTP ${gaps})` });
    // Versions this plan asks for bring their own actions; whoever approves the adoption and may set policy approves those too.
    const adopts = writes.some((w) => w.kind === 'skill-adopt' && w.id === id);
    for (const gap of Array.isArray(gaps) ? gaps : []) {
      items.push({ op: 'needs', kind: 'action-approval', id, summary: `${id}: ${actionGapText(gap)}${adopts ? '. Approving the skill adoptions above approves their actions as well, when that person may set policy' : ''}`, approver: WHO_APPROVES_ACTIONS });
    }
  }

  const present = definition.roles.map((r) => live.agents[ids[r.role]!]).filter((a) => a !== undefined);
  if (present.some((a) => Array.isArray(a.actionGaps) && a.actionGaps.some((g) => g.nothingDeclared))) checks.push({ id: 'upgrade-order', status: 'warn', detail: FACTORY_CAME_FIRST });
  else if (present.length && present.every((a) => a.actionGaps === undefined) && writes.some((w) => w.kind === 'skill-adopt')) checks.push({ id: 'upgrade-order', status: 'warn', detail: FLEET_FIRST });

  // A route goes to a system an admin approved on the factory. Without it the agent's calls are refused there, one by one.
  const wanted = new Map<string, string[]>();
  if (chatNotYetText(answers.chatSurfaces)) checks.push({ id: 'chat', status: 'warn', detail: `${chatNotYetText(answers.chatSurfaces)}. The choice is kept` });
  const chat = answers.chatSurfaces.filter(chatAvailable).map((s) => definition.chatSurfaces.find((c) => c.id === s)?.route ?? s);
  for (const role of definition.roles) for (const route of new Set([...role.routes, ...chat])) if (route !== 'models') wanted.set(route, [...(wanted.get(route) ?? []), ids[role.role]!]);
  const absent = live.systems ? [...wanted].filter(([route]) => !live.systems!.includes(route)) : [];
  for (const [route, agents] of absent) {
    items.push({ op: 'needs', kind: 'system', id: route, summary: `the factory does not list the system ${route}; add it and have it approved, unless ${agents.join(', ')} already reach it by a route of the factory's own set-up${SYSTEM_FOR[route] ? ` (${SYSTEM_FOR[route]})` : ''}`, approver: 'factory admin' });
  }
  if (!live.systems && wanted.size) checks.push({ id: 'systems', status: 'warn', detail: `could not confirm that the factory has the systems ${[...wanted.keys()].join(', ')}: it did not list its systems` });

  const helperId = jurorId(answers.company);
  // Rev is given this helper by name, so another one on the factory, such as a plain "juror", does not stand in for it.
  if (!live.helpers.includes(helperId)) {
    items.push({ op: 'create', kind: 'helper', id: helperId, summary: `register juror helper ${helperId}` });
    writes.push({ kind: 'helper-create', id: helperId, helper: { ...definition.helpers[0]!, id: helperId } });
  } else if (helperDiffers(definition, live, helperId)) {
    // The text is the fleet's: an earlier release's would have the juror answer a review with votes.
    items.push({ op: 'update', kind: 'helper', id: helperId, summary: `bring the juror helper ${helperId} to the text of this definition` });
    writes.push({ kind: 'helper-update', id: helperId, helper: { ...definition.helpers[0]!, id: helperId } });
  }

  if (live.helpersUnread?.includes(helperId)) {
    checks.push({ id: 'juror-helper', status: 'warn', detail: `could not read the text of the juror helper ${helperId}, so it is not known whether it is this definition's` });
  }

  const repoSets = definition.repoListRoles.filter((r) => definition.roles.some((d) => d.role === r)).map((r) => {
    const id = ids[r]!;
    const env = (live.agents[id]?.policy.env as Record<string, string> | undefined)?.SDLC_FLEET_CONFIG;
    let repos = answers.repos;
    if (env && !writes.some((w) => w.id === id && (w.kind === 'policy' || w.kind === 'agent-create'))) {
      try { repos = Object.keys(JSON.parse(env).repos ?? {}); } catch { /* keep answers */ }
    }
    return [r, new Set(repos)] as const;
  });
  const union = new Set(repoSets.flatMap(([, s]) => [...s]));
  const missing = repoSets.flatMap(([r, s]) => [...union].filter((x) => !s.has(x)).map((x) => `${ids[r]} is missing ${x}`));
  checks.push(missing.length
    ? { id: 'repo-sync', status: 'fail', detail: missing.join('; ') }
    : { id: 'repo-sync', status: 'ok', detail: `repo lists match (${answers.repos.length} repos)` });

  const humanSteps = items.filter((i) => i.op === 'needs');
  const approvals = humanSteps.map((s) => ({ kind: s.kind, id: s.id, summary: s.summary, approver: s.approver ?? 'admin' }));
  const plan: FleetPlan = {
    version: 1,
    company: answers.company,
    factory,
    definition: { version: definition.version, commit: definition.bclFleetCommit },
    actor,
    items,
    checks,
    humanSteps,
    secretRefs,
    approvals,
    writes,
    nextApplied,
    summary: {
      creates: items.filter((i) => i.op === 'create').length,
      updates: items.filter((i) => i.op === 'update').length,
      humanSteps: humanSteps.length,
      blocked: checks.some((c) => c.status === 'fail'),
    },
  };
  assertNoSecrets(plan);
  return plan;
}

export function renderPlan(plan: FleetPlan): string {
  const lines = [
    `Fleet plan  ${plan.company} @ ${plan.factory}   definition ${plan.definition.version}`,
    `Signed in as ${plan.actor}`,
    '',
  ];
  for (const i of plan.items) lines.push(`  ${i.op.padEnd(6)} ${i.kind.padEnd(16)} ${i.id}  ${i.summary}`);
  lines.push('', 'Secret references (names only):');
  if (!plan.secretRefs.length) lines.push('  (none)');
  for (const s of plan.secretRefs) {
    const factoryName = referenceNames(s.name, s.agentId)[1];
    lines.push(`  ${s.present ? 'present' : 'missing'}  ${s.agentId}  ${s.name}${factoryName ? ` (factory Keymaster name ${factoryName})` : ''}`);
  }
  lines.push('', 'Approvals needed:');
  if (!plan.approvals.length) lines.push('  (none)');
  for (const a of plan.approvals) lines.push(`  ${a.kind}  ${a.id}  ${a.summary}  (${a.approver})`);
  lines.push('', 'Checks:');
  for (const c of plan.checks) lines.push(`  ${c.status.padEnd(4)} ${c.id}: ${c.detail}`);
  lines.push('', `${plan.summary.creates} create(s), ${plan.summary.updates} update(s), ${plan.summary.humanSteps} approval(s).`);
  return `${lines.join('\n')}\n`;
}

export function isEmptyPlan(plan: FleetPlan): boolean {
  return plan.writes.every((w) => w.kind === 'skill-adopt' || w.kind === 'skill-register');
}
