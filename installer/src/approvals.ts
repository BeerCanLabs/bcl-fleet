// Approving what this fleet's agents are and may do, as the person who signed in (docs/it/install.md, "Approve what the
// agents may do"). First a list of exactly what would be approved, which writes nothing; then that list and no other, by
// its id and with the person's own words. Used by `fleet approve` and by the portal. Only this fleet's agents and skills
// are on a list, and a skill only when the factory holds the very package this fleet version ships. The factory's own
// checks stay as they are: what it refuses is passed on in its words.

import { createHash } from 'node:crypto';
import { actionGrantsPath } from '../../access/action-grants.ts';
import { safeFactoryError } from './apply.ts';
import type { FactoryResponse, FactoryTransport } from './factory.ts';
import { agentId, newerThan } from './plan.ts';
import { addonCallProblem, addonCallSupport, portalGrants } from './portal-grants.ts';
import { PORTAL_ADDON } from './portal.ts';
import { findSecrets } from './secrets.ts';
import type { AddonAction, FleetDefinition } from './types.ts';

/** One call at a connected system. `hold`: a person approves it each time. */
export interface Permission { system: string; method: string; path: string; hold: boolean }

export interface SkillApproval {
  id: string;
  version: string;
  /** The version the agent has now. */
  replaces?: string;
  /** SHA-256 of the package, as the factory names it. */
  package: string;
  /** What the skill needs that is not approved yet, at the systems the agent may use. */
  permissions: Permission[];
  /** What the skill also has actions at, where the agent's rules do not let it go: not approved with this list. */
  notIncluded: Array<{ system: string; actions: number }>;
}

export interface AgentApproval {
  agent: string;
  name: string;
  skills: SkillApproval[];
  /** Of the skills it has already: what still waits. */
  permissions: Permission[];
  /** Its calls to the Portal, all of them, where they are not exactly these now. */
  portal: AddonAction[];
  /** What the agent's rules allow already: systems, helpers it may start, agents it may wake. Shown, not changed. */
  systems: string[];
  helpers: string[];
  wakes: string[];
}

/**
 * upgrade: `fleet upgrade` first. later: ask again in a while. look: a factory admin has to look at it. other: it is not
 * this fleet's, so the fleet does not wait for it.
 */
export interface Waiting { kind: 'upgrade' | 'later' | 'look' | 'other'; text: string }

export interface ApprovalList {
  /** Names exactly this list. Anything that changes gives another id. */
  id: string;
  factory: string;
  company: string;
  fleetVersion: string;
  /** Versions that are approved in the factory's skill catalog first, as `id@version`. */
  catalog: string[];
  agents: AgentApproval[];
  /** What is not on the list, and why. */
  waits: Waiting[];
}

/**
 * other version: the factory approved another version than the one on the list. not known: the factory did not answer, so
 * it may be approved. After either of them somebody has to look at that agent.
 */
export interface ApprovalResult { agent?: string; what: string; status: 'approved' | 'refused' | 'not tried' | 'other version' | 'not known'; detail?: string }

export interface ApprovalOutcome {
  /**
   * changed: the list with that id is not what is there now, so nothing was approved. nothing: certainly nothing. partly:
   * everything between that and done, also when it is not known what the factory did.
   */
  status: 'done' | 'partly' | 'nothing' | 'changed';
  results: ApprovalResult[];
  /** The list the call was for; with `changed`, the one there is now. */
  list: ApprovalList;
}

export interface ApprovalOpts {
  transport: FactoryTransport;
  factory: string;
  company: string;
  definition: FleetDefinition;
  /** The package hashes this fleet version ships for a skill version; none: the fleet does not know it. */
  packages: (skill: { id: string; version: string }) => string[];
  /** Tokens in use, taken out of any factory text. */
  tokens?: Array<string | undefined>;
}

/** Words of the person: enough to say something, and no more than a factory reason takes. */
export const TOLD_MIN = 10;
export const TOLD_MAX = 500;
export function toldIssue(told: string): string | undefined {
  const t = told.trim();
  if (t.length < TOLD_MIN || t.length > TOLD_MAX) return `the person's words are ${TOLD_MIN} to ${TOLD_MAX} characters: what they told you to approve, as they said it`;
  if (findSecrets(t).length) return 'the person\'s words look like they hold a secret';
  return undefined;
}

/**
 * How the yes came: the person pressed Approve, sent the call from their own sign-in, or an AI or a command passed on what
 * they said. The factory keeps it as the reason. What an AI writes is always after its name and in quotation marks.
 */
export type Said =
  | { how: 'pressed' | 'sent' }
  | { how: 'ai'; ai: string; words: string }
  | { how: 'command'; words: string };

export function saidText(s: Said): string {
  const quote = (t: string) => `"${t.replace(/[\p{C}\s]+/gu, ' ').replace(/["\u201c\u201d]/g, "'").trim()}"`;
  switch (s.how) {
    case 'pressed': return 'The person pressed Approve in the portal.';
    case 'sent': return 'The person sent it from their own sign-in in the portal.';
    case 'ai': return `Sent through the person's AI ${quote(s.ai)}, which says the person told it: ${quote(s.words)}`;
    case 'command': return `Sent with fleet approve, which was told that the person said: ${quote(s.words)}`;
  }
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const list = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.map(rec) : []);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).sort() : []);
const agentPath = (id: string) => `/api/v1/agents/${encodeURIComponent(id)}`;
const callOf = (a: { method?: unknown; path?: unknown }) => `${String(a.method)} ${String(a.path)}`;
const permissionKey = (p: Permission) => `${p.system} ${callOf(p)}`;

async function read(o: ApprovalOpts, path: string, what: string, gone = false): Promise<FactoryResponse | undefined> {
  const r = await o.transport.request('GET', path);
  if (r.status === 200) return r;
  if (r.status === 404 && gone) return undefined;
  const why = String(rec(r.body).error ?? '');
  throw new Error(`could not read ${what} (HTTP ${r.status}${why ? `, ${safeFactoryError(why, o.tokens).slice(0, 200)}` : ''}), so what is to approve is not known`);
}

/** The factory's record of a skill version, when it is this fleet's own package; else what is in the way. */
async function ownSkill(o: ApprovalOpts, skill: { id: string; version: string }): Promise<{ hash: string; approved: boolean; actions: Permission[] } | Waiting> {
  const name = `${skill.id} ${skill.version}`;
  const r = await read(o, `/api/v1/skills/${encodeURIComponent(skill.id)}/versions/${encodeURIComponent(skill.version)}`, `skill ${name}`, true);
  if (!r) return { kind: 'upgrade', text: `the factory does not have ${name} yet` };
  const v = rec(r.body);
  const hash = typeof v.packageHash === 'string' ? v.packageHash.replace(/^sha256:/, '') : '';
  if (!hash || !o.packages(skill).includes(hash)) return { kind: 'look', text: `the factory's ${name} is not the package this fleet version ships, so it is not approved here` };
  if (v.retired) return { kind: 'look', text: `${name} is retired on the factory` };
  const approved = v.status === 'approved';
  if (!approved && v.tests === 'failed') return { kind: 'look', text: `the factory's checks of ${name} failed` };
  if (!approved && v.tests !== 'passed') return { kind: 'later', text: `the factory still checks ${name}` };
  const actions = list(rec(v.manifest).actions).map((a) => ({ system: String(a.route), method: String(a.method), path: String(a.path), hold: a.hold === true }));
  return { hash, approved, actions };
}

/** What is to approve now. Reads only; what cannot be read is an error, never an empty list. */
export async function readApprovals(o: ApprovalOpts): Promise<ApprovalList> {
  o.transport.forget?.();
  const roles = o.definition.roles;
  const addons = roles.some((r) => r.addons) || roles.some((r) => r.skills.some((s) => s.addon));
  const support = addons ? await addonCallSupport(o.transport) : 'supported';
  // A factory without a Portal, or without add-ons at all, has nothing to approve for it.
  const portalR = addons ? await o.transport.request('GET', `/api/v1/addons/${PORTAL_ADDON}`) : undefined;
  const portalThere = portalR?.status === 200;
  const own = new Map<string, ReturnType<typeof ownSkill>>();
  const skillOf = (s: { id: string; version: string }) => {
    const key = `${s.id}@${s.version}`;
    if (!own.has(key)) own.set(key, ownSkill(o, s));
    return own.get(key)!;
  };
  const read1 = async (role: FleetDefinition['roles'][number]): Promise<{ entry?: AgentApproval; catalog: string[]; waits: Waiting[] }> => {
    const id = agentId(o.company, role.role);
    const waits: Waiting[] = [];
    const catalog: string[] = [];
    const skillsR = await read(o, `${agentPath(id)}/skills`, `the skills of ${id}`, true);
    if (!skillsR) return { catalog, waits: [{ kind: 'upgrade', text: `${id} is not on the factory` }] };
    const body = rec(skillsR.body);
    const have = new Map((Array.isArray(body.adopted) ? list(body.adopted) : list(body.items)).map((s) => [String(s.id ?? s.skillId), String(s.version)]));
    const [policyR, grantsR] = await Promise.all([
      read(o, `${agentPath(id)}/policy?include=revision`, `the rules of ${id}`, true),
      read(o, actionGrantsPath(id), `the approved actions of ${id}`, true),
    ]);
    const policy = rec(policyR?.body);
    const systems = strings(policy.routes);
    // A factory without approved actions refuses nothing, so there is nothing to approve on one.
    const view = rec(grantsR?.body);
    const judged = grantsR && view.applies !== false ? list(view.systems) : undefined;
    const at = new Map((judged ?? []).filter((s) => s.allowed === true).map((s) => [String(s.system), list(s.actions)]));
    const approvedNow = new Set([...at].flatMap(([system, actions]) => actions.filter((a) => a.approved === true).map((a) => `${system} ${callOf(a)}`)));
    // The factory never asks about these: a model call has its own rules, and the Portal's are below.
    const free = (system: string) => system === 'models' || system.startsWith('addon:');
    const asked = (system: string) => judged !== undefined && systems.includes(system) && !free(system);

    const skills: SkillApproval[] = [];
    const settled = new Set<string>();
    for (const s of role.skills) {
      const now = have.get(s.id);
      if (now === s.version) { settled.add(s.id); continue; }
      // Never back to an older one: an automatic update, or a newer fleet, can be ahead of this copy.
      if (now && newerThan(now, s.version)) { settled.add(s.id); continue; }
      const problem = s.addon ? addonCallProblem(support) : undefined;
      if (problem) { waits.push({ kind: 'look', text: `${s.id} ${s.version} is not for ${id} yet: ${problem}` }); continue; }
      const found = await skillOf(s);
      if ('kind' in found) { waits.push(found); continue; }
      if (!found.approved) catalog.push(`${s.id}@${s.version}`);
      skills.push({
        id: s.id, version: s.version, ...(now ? { replaces: now } : {}), package: found.hash,
        permissions: found.actions.filter((p) => asked(p.system) && !approvedNow.has(permissionKey(p))),
        notIncluded: judged === undefined ? [] : [...new Set(found.actions.map((p) => p.system))].filter((x) => !systems.includes(x) && !free(x))
          .map((system) => ({ system, actions: found.actions.filter((p) => p.system === system).length })),
      });
    }

    const permissions: Permission[] = [];
    for (const [system, actions] of at) {
      if (!asked(system)) continue;
      for (const a of actions.filter((x) => x.approved !== true)) {
        const skill = String(a.skillId ?? '');
        // Comes with its new version, or goes with the old one.
        if (skills.some((s) => s.id === skill)) continue;
        const version = have.get(skill);
        const mine = settled.has(skill) && version ? await skillOf({ id: skill, version }) : undefined;
        if (mine && 'kind' in mine) { waits.push(mine); continue; }
        if (!mine) {
          waits.push({ kind: 'other', text: `${id}: ${callOf(a)} on ${system} waits for approval, and it is not from this fleet version's skills${skill ? ` (${skill})` : ''}` });
          continue;
        }
        permissions.push({ system, method: String(a.method), path: String(a.path), hold: a.hold === true });
      }
    }

    const want = role.addons?.[PORTAL_ADDON]?.actions ?? [];
    const key = (a: AddonAction) => `${callOf(a)} ${a.hold}`;
    const live = list(rec(rec(policy.addons)[PORTAL_ADDON]).actions).map((a) => key(a as unknown as AddonAction));
    // The factory grants a call only when a skill the agent has declares it.
    const declared = role.skills.every((s) => !s.addon || settled.has(s.id) || skills.some((x) => x.id === s.id));
    const portalMissing = want.length > 0 && declared && portalThere && support === 'supported' && (live.length !== want.length || !want.every((a) => live.includes(key(a))));
    const portal = portalMissing ? want : [];
    if (!skills.length && !permissions.length && !portal.length) return { catalog, waits };
    return { catalog, waits, entry: { agent: id, name: role.name, skills, permissions, portal, systems, helpers: strings(policy.subagents), wakes: strings(policy.wakeAgents) } };
  };
  const parts = await Promise.all(roles.map(read1));
  const agents = parts.flatMap((p) => p.entry ?? []);
  const catalog = [...new Set(parts.flatMap((p) => p.catalog))].sort();
  const unsure: Waiting[] = !portalR || [200, 404, 501].includes(portalR.status) ? [] : [{ kind: 'later', text: `whether the Portal is installed could not be read (HTTP ${portalR.status}), so the agents' calls to it are not here` }];
  const waits = [...new Map([...parts.flatMap((p) => p.waits), ...unsure].map((w) => [w.text, w])).values()];
  const content = { factory: o.factory, company: o.company, fleetVersion: o.definition.version, catalog, agents };
  return { id: createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, 20), ...content, waits };
}

export const nothingToApprove = (l: ApprovalList): boolean => l.agents.length === 0;

/** Why the factory did not do it, in its own words. */
function refusal(o: ApprovalOpts, r: FactoryResponse): string {
  const b = rec(r.body);
  const said = [b.error, b.message].filter((x): x is string => typeof x === 'string' && x !== '').join(': ');
  const role = typeof b.requiredRole === 'string' ? `; it takes the role ${b.requiredRole}` : '';
  return `the factory refused (HTTP ${r.status}${said ? `, ${safeFactoryError(said, o.tokens).slice(0, 400)}` : ''})${role}`;
}

/** What the factory says about the deployment that the last approval of an agent asked for, when that one does not run now. */
function notDeployed(agent: string, apply: Record<string, unknown>, tokens: ApprovalOpts['tokens']): { detail?: string } {
  const reason = safeFactoryError(String(apply.reason ?? ''), tokens).slice(0, 200);
  const why = reason ? `: ${reason}` : '';
  switch (apply.status) {
    case 'started': return {};
    case 'pending': return { detail: `approved; a deployment of ${agent} runs already, and the factory deploys it again with this after that one` };
    case 'unchanged': return { detail: `approved; ${agent} was not deployed again, because the factory says it runs with this already${why}` };
    case 'failed': return { detail: `approved, but ${agent} was not started again with it${why}` };
    case 'skipped': return { detail: `approved, but the factory did not deploy ${agent} again with it${why}. Deploy ${agent} on the factory` };
    default: return { detail: `approved, but the factory did not say that it deploys ${agent} again with it. Look at ${agent} on the factory` };
  }
}

/** Approves the list with this id, and nothing if it is not what is there now. */
export async function approveList(o: ApprovalOpts & { id: string; said: Said }): Promise<ApprovalOutcome> {
  const now = await readApprovals(o);
  if (now.id !== o.id) return { status: 'changed', results: [], list: now };
  const t: FactoryTransport = {
    ...o.transport,
    request: async (method, path, body) => {
      const r = await o.transport.request(method, path, body);
      // Something in front of the factory gave up on it, so the write may be done all the same.
      if (method !== 'GET' && (r.status === 502 || r.status === 504)) throw new Error(`HTTP ${r.status}`);
      return r;
    },
  };
  const reason = `Fleet ${now.fleetVersion}, approval list ${now.id}. ${saidText(o.said)}`;
  const results: ApprovalResult[] = [];
  let silent = false;
  /** One write. After one that got no answer nothing more is sent: what is there has to be read first. */
  const write = async (agent: string | undefined, what: string, send: () => Promise<Sent>): Promise<boolean> => {
    if (silent) { results.push({ ...(agent ? { agent } : {}), what, status: 'not tried' }); return false; }
    try {
      const r = await send();
      results.push({ ...(agent ? { agent } : {}), what, status: r.ok ? 'approved' : r.status ?? 'refused', ...(r.detail ? { detail: r.detail } : {}) });
      return r.ok;
    } catch (e) {
      silent = true;
      results.push({ ...(agent ? { agent } : {}), what, status: 'not known', detail: `no answer, so it is not known whether it is approved: ${safeFactoryError(e instanceof Error ? e.message : String(e), o.tokens)}` });
      return false;
    }
  };
  const errorOf = (r: FactoryResponse) => String(rec(r.body).error ?? '');

  const inCatalog = new Set<string>();
  for (const key of now.catalog) {
    const at = key.lastIndexOf('@');
    const ok = await write(undefined, `${key} in the skill catalog`, async () => {
      const r = await t.request('POST', `/api/v1/registry/skills/${encodeURIComponent(key.slice(0, at))}/versions/${encodeURIComponent(key.slice(at + 1))}/approve`, { reason });
      return r.status === 200 || (r.status === 409 && errorOf(r) === 'already_approved') ? { ok: true } : { ok: false, detail: refusal(o, r) };
    });
    if (ok) inCatalog.add(key);
  }

  for (const a of now.agents) {
    const base = agentPath(a.agent);
    const adopted: SkillApproval[] = [];
    const todo = a.skills.filter((s) => {
      if (!now.catalog.includes(`${s.id}@${s.version}`) || inCatalog.has(`${s.id}@${s.version}`)) return true;
      results.push({ agent: a.agent, what: `${s.id}@${s.version}`, status: 'not tried', detail: 'it is not approved in the skill catalog' });
      return false;
    });
    for (const s of todo) {
      const what = `${s.id}@${s.version}`;
      const ok = await write(a.agent, what, async () => {
        // One deployment for all of them: the last one starts it.
        const redeploy = s === todo.at(-1);
        const asked = await t.request('POST', `${base}/skills`, { skillId: s.id, version: s.version, redeploy, reason });
        if (asked.status === 409 && errorOf(asked) === 'already_adopted') return { ok: true };
        if (asked.status < 200 || asked.status > 299) return { ok: false, detail: refusal(o, asked) };
        // The factory approves whatever was asked for last, so what waits is read again right before.
        t.forget?.();
        const waiting = await read(o, `${base}/skills`, `the skills of ${a.agent}`).then((r) => list(rec(r!.body).requests).find((x) => x.skillId === s.id && (x.state === undefined || x.state === 'requested')), (e: unknown) => String(e instanceof Error ? e.message : e));
        if (typeof waiting === 'string') return { ok: false, status: 'not tried', detail: `what waits for approval could not be read again: ${safeFactoryError(waiting, o.tokens)}` };
        if (waiting?.version !== s.version) return { ok: false, status: 'not tried', detail: waiting ? `somebody asked for ${s.id} ${safeFactoryError(String(waiting.version), o.tokens).slice(0, 40)} at the same time, so it was not approved` : 'it does not wait for approval any more, so somebody else decided on it' };
        const done = await t.request('POST', `${base}/skills/${encodeURIComponent(s.id)}/adoption/approve`, { redeploy, reason });
        if (done.status === 409 && errorOf(done) === 'already_adopted') return { ok: true };
        if (done.status !== 200) return { ok: false, detail: refusal(o, done) };
        const got = String(rec(done.body).version ?? s.version);
        if (got !== s.version) return { ok: false, status: 'other version', detail: `the factory approved ${safeFactoryError(got, o.tokens).slice(0, 40)}, which somebody else asked for just now` };
        const apply = rec(rec(done.body).apply);
        return { ok: true, ...(redeploy ? notDeployed(a.agent, apply, o.tokens) : {}) };
      });
      if (ok) adopted.push(s);
      else if (s === todo.at(-1) && adopted.length && ['refused', 'not tried'].includes(results.at(-1)!.status)) {
        const last = results.at(-1)!;
        last.detail = `${last.detail ? `${last.detail}. ` : ''}What was approved before it starts with ${a.agent}'s next deployment`;
      }
    }

    // Whoever may set the rules approved a skill's actions with it. What still waits is approved here, or refused.
    const wanted = [...adopted.flatMap((s) => s.permissions), ...a.permissions];
    if (wanted.length) {
      let systems: Array<Record<string, unknown>> | undefined;
      if (!silent) {
        t.forget?.();
        systems = await read(o, actionGrantsPath(a.agent), `the approved actions of ${a.agent}`).then((r) => list(rec(r!.body).systems), () => undefined);
      }
      const seen = (p: Permission) => list(systems?.find((s) => s.system === p.system)?.actions).find((x) => callOf(x) === callOf(p));
      const already = wanted.filter((p) => seen(p)?.approved === true);
      const unlisted = wanted.filter((p) => !seen(p));
      if (already.length) results.push({ agent: a.agent, what: permissionText(already), status: 'approved' });
      if (unlisted.length) results.push({ agent: a.agent, what: permissionText(unlisted), status: 'not tried', detail: systems ? 'the factory does not list them for this agent yet; ask for the list again' : 'what is approved now could not be read' });
      const left = (systems ?? []).flatMap((s) => {
        const want = wanted.filter((p) => p.system === s.system && seen(p) && seen(p)!.approved !== true);
        // The call replaces what is approved at the system, so what is approved now goes with it, with an admin's own hold.
        const keep = list(s.actions).filter((x) => x.approved === true).map((x) => ({ method: x.method, path: x.path, ...(x.hold === true && x.declaredHold !== true ? { hold: true } : {}) }));
        return want.length ? [{ system: String(s.system), want, keep }] : [];
      });
      for (const { system, want, keep } of left) {
        await write(a.agent, permissionText(want), async () => {
          const r = await t.request('PUT', actionGrantsPath(a.agent), { system, actions: [...keep, ...want.map((p) => ({ method: p.method, path: p.path }))] });
          return r.status === 200 ? { ok: true } : { ok: false, detail: refusal(o, r) };
        });
      }
    }
    if (a.portal.length) {
      await write(a.agent, `${a.portal.length} calls to the Portal`, async () => {
        const only = { ...o.definition, roles: o.definition.roles.filter((r) => agentId(o.company, r.role) === a.agent) };
        const [g] = await portalGrants({ transport: t, definition: only, company: o.company, support: 'supported', portalInstalled: true, write: true, tokens: o.tokens });
        return g && (g.status === 'granted' || g.status === 'unchanged') ? { ok: true } : { ok: false, detail: g?.detail ?? 'nothing to grant' };
      });
    }
  }
  const good = results.filter((r) => r.status === 'approved').length;
  return { status: good === results.length ? 'done' : good || toCheck(results).length ? 'partly' : 'nothing', results, list: now };
}

type Sent = { ok: true; detail?: string } | { ok: false; detail: string; status?: ApprovalResult['status'] };

/** The agents, or versions in the catalog, somebody has to look at: what the factory did there is not what was asked. */
const toCheck = (results: readonly ApprovalResult[]): string[] =>
  [...new Set(results.filter((r) => r.status === 'other version' || r.status === 'not known').map((r) => r.agent ?? r.what))];

/** What came of it, in a sentence or two. "Nothing" only when that is certain. */
export function outcomeHeadline(o: Pick<ApprovalOutcome, 'status' | 'results'>): string {
  if (o.status === 'done') return 'Approved.';
  if (o.status !== 'partly') return 'Nothing was approved.';
  const check = toCheck(o.results);
  return [
    ...(o.results.some((r) => r.status === 'approved') ? ['Only part of it was approved.'] : []),
    ...(o.results.some((r) => r.status === 'other version') ? ['Another version than the one on the list was approved.'] : []),
    ...(o.results.some((r) => r.status === 'not known') ? ['The factory did not answer, so it is not known whether all of it was approved.'] : []),
    ...(check.length ? [`Check ${check.join(', ')} on the factory, and ask for the list again.`] : []),
  ].join(' ');
}

function permissionText(ps: Permission[]): string {
  const by = new Map<string, Permission[]>();
  for (const p of ps) by.set(p.system, [...(by.get(p.system) ?? []), p]);
  return [...by].map(([system, all]) => `${all.length} permission${all.length === 1 ? '' : 's'} on ${system}`).join(', ');
}

const permissionLines = (ps: Permission[], pad: string) => ps.map((p) => `${pad}${p.system}: ${p.method} ${p.path}${p.hold ? '  (a person approves it each time)' : ''}`);

const WAIT_TEXT: Record<Waiting['kind'], string> = {
  upgrade: 'Run fleet upgrade, then fleet approve', later: 'Ask for the list again in a few minutes', look: 'A factory admin looks at it', other: 'A factory admin decides on it in the agent\'s rules',
};
export const waitText = (w: Waiting): string => `${w.text}. ${WAIT_TEXT[w.kind]}.`;

/** What of a skill does not come with the list; empty when all of it does. */
export const notIncludedText = (s: SkillApproval): string => (s.notIncluded.length
  ? `Not included: ${s.notIncluded.map((n) => `${n.actions} action${n.actions === 1 ? '' : 's'} on ${n.system}`).join(', ')}. The agent's rules do not let it use ${s.notIncluded.length === 1 ? 'that system' : 'those systems'}.` : '');

/** One agent's part in a line, for a record. */
export function agentLine(a: AgentApproval): string {
  const more = [...a.skills.flatMap((s) => s.permissions), ...a.permissions];
  return `${a.name} (${a.agent}): ${[...a.skills.map((s) => `${s.id}@${s.version}`), ...(more.length ? [permissionText(more)] : []), ...(a.portal.length ? [`${a.portal.length} calls to the Portal`] : [])].join(', ')}`;
}

/** The whole list, for a person to read before they say yes. */
export function renderApprovals(l: ApprovalList): string {
  const lines = nothingToApprove(l) ? [`Nothing to approve on ${l.factory} for fleet ${l.fleetVersion}.`] : [`To approve on ${l.factory}, for fleet ${l.fleetVersion}:`];
  if (l.catalog.length) lines.push('', 'In the skill catalog:', ...l.catalog.map((k) => `  ${k}`));
  for (const a of l.agents) {
    lines.push('', `${a.name} (${a.agent})`);
    for (const s of a.skills) {
      lines.push(`  gets skill ${s.id}@${s.version}${s.replaces ? `, in place of ${s.replaces}` : ''}  (package ${s.package.slice(0, 12)})`);
      if (s.permissions.length) lines.push('    and with it may do:', ...permissionLines(s.permissions, '      '));
      if (s.notIncluded.length) lines.push(`    ${notIncludedText(s)}`);
    }
    if (a.permissions.length) lines.push('  may do, with the skills it has:', ...permissionLines(a.permissions, '    '));
    if (a.portal.length) lines.push('  may call the Portal:', ...a.portal.map((p) => `    ${p.method} ${p.path}${p.hold ? '  (a person approves it each time)' : ''}`));
    const allowed = [['systems', a.systems], ['helpers', a.helpers], ['agents it may wake', a.wakes]] as const;
    lines.push(`  its rules allow already: ${allowed.map(([k, v]) => `${k} ${v.length ? v.join(', ') : 'none'}`).join('; ')}`);
  }
  if (l.waits.length) lines.push('', 'Not on this list:', ...l.waits.map((w) => `  ${waitText(w)}`));
  if (!nothingToApprove(l)) lines.push('', `List ${l.id}`);
  return `${lines.join('\n')}\n`;
}

export function renderOutcome(o: ApprovalOutcome): string {
  if (o.status === 'changed') return `Nothing was approved: this is no longer the list. Read what is there now.\n\n${renderApprovals(o.list)}`;
  return `${outcomeHeadline(o)}\n${o.results.map((r) => `  ${r.status.padEnd(9)}  ${r.agent ? `${r.agent}: ` : ''}${r.what}${r.detail ? `: ${r.detail}` : ''}\n`).join('')}`;
}
