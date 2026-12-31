// factory fleet install | upgrade | status
// Apply goes through the factory API only. No cloud credentials and no Terraform.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ACTIONS_NOTE } from '../../access/action-grants.ts';
import { parseFleetArgs, USAGE, UsageError, type FleetArgs } from './args.ts';
import { applyFleet } from './apply.ts';
import { approveList, nothingToApprove, readApprovals, renderApprovals, renderOutcome, toldIssue, type ApprovalOpts } from './approvals.ts';
import { bearer, discoverAuth, signIn, type AuthDeps } from './auth.ts';
import { buildDefinition, DEFINITION_VERSION, gitCommit, loadDefinitionFile, loadPublishedDefinition, withThanosCloudCredentials, INTENT_MAP_SKILL } from './definition.ts';
import { prepareIntentMap } from './intent-map.ts';
import { checkAdmitAgents, factoryRelease, httpTransport, listChatSurfaces, readLive, reliableTransport, whoami, type FactoryTransport } from './factory.ts';
import { fleetSkillPackage, packageContentHash, packageHashes } from './skill-package.ts';
import { checkFinley, findEarlierAgents, renderEarlier, renderFinley, type FinleyCheck } from './setup-checks.ts';
import { agentTriggers, renderAgentTriggers } from './agent-triggers.ts';
import { renderSideBySide, sideBySide } from './side-by-side.ts';
import { companyOf } from '../../fleet/company.ts';
import { factoryCliKeychainKey, factoryCliSavedKey, savedSessionStored, savedSignInCandidates } from '../../fleet/auth.ts';
import { agentId, jurorId, newerThan, planFleet, renderPlan, selectedRoles } from './plan.ts';
import { collectAnswers, parseAnswers, type PromptIo } from './prompts.ts';
import { renderReviewerLogin, REVIEWER_LOGIN_ENV, REVIEWER_LOGIN_ROLES, reviewerLoginIssue } from './reviewer-login.ts';
import { redact } from './secrets.ts';
import { loadRecord, loadSavedDefinition, recordApproval, saveDefinition, saveRecord, saveSnapshot } from './store.ts';
import { renderStatus, statusFleet, anyActionsWaiting, renderActions } from './status.ts';
import { anyAppPermissionsMissing, checkAppPermissions, renderAppPermissions } from './app-permissions.ts';
import type { Answers, FleetDefinition, InstallRecord } from './types.ts';
import { EXIT } from './types.ts';
import { normalizeFactoryUrl } from './url.ts';
import type { Timeouts } from './factory.ts';
import { renderVerify, verifyFleet } from './verify.ts';
import { checkAgentsRunning, renderAgentsRunning } from './agents-running.ts';
import { checkThanosCloudCredentials, renderThanosCloudCredentials } from './thanos-credentials.ts';
import { definitionForCloud, detectCloud, renderCloud, renderThanosSkill, type CloudDetection } from './cloud.ts';
import { addonCallSupport, portalGrants, renderPortalGrants } from './portal-grants.ts';
import { installPortal, portalImageIssue, portalStatus, renderPortal, renderPortalStatus } from './portal.ts';

export interface CommandIo {
  stdout: { write(text: string): void; isTTY?: boolean };
  stderr: { write(text: string): void; isTTY?: boolean };
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
}

export interface CommandCtx {
  instance?: string;
  request?: FactoryTransport['request'];
  waitRun?: FactoryTransport['waitRun'];
  version?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  openBrowser?: (url: string) => Promise<void>;
  confirm?: (q: string) => Promise<boolean>;
  prompts?: PromptIo;
  /** Set by the one-command install (node fleet/cli.ts <factory-url>): no questions, defaults for everything. */
  /** Tokens the caller signed in with, removed from any factory error text that is printed. */
  tokens?: Array<string | undefined>;
  oneCommand?: { company?: string; portalImage?: string; reviewerLogin?: string; say: (t: string) => void; onResult?: (r: { code: number; company?: string }) => void };
  /** How long the install waits for the Portal add-on to run (default about 3 minutes), and how often it reads it. */
  portalTimeoutMs?: number;
  portalPollMs?: number;
  authTimeoutMs?: number;
  pollMs?: number;
  /** How long one factory request may take, and the waits before a read is tried again (tests). */
  requestTimeoutMs?: number;
  retryDelaysMs?: number[];
}

/**
 * Saved sign-ins removed from everything this run prints, besides the general secret-shape redaction.
 * The general redaction replaces only the first factory key in each piece of output, and does not know a saved
 * session token that is not shaped like a key, so status could print a saved sign-in the factory repeated.
 */
const printedSavedSignIns = new WeakMap<CommandIo, string[]>();

/** Every saved sign-in for this factory, plus the environment tokens: never printed, whichever one signed in. */
function savedSignInsForPrinting(factory: string, env: NodeJS.ProcessEnv): string[] {
  const found: Array<string | undefined> = [env.FACTORY_TOKEN, env.FACTORY_OPERATOR_TOKEN];
  const storedSession = savedSessionStored(factory, env);
  if (storedSession) {
    found.push(storedSession);
    // A session stored with its fk1: prefix is sent without it, so the key without the prefix must not be printed either.
    if (storedSession.startsWith('fk1:')) found.push(storedSession.slice('fk1:'.length).trim());
  }
  for (const key of [factoryCliSavedKey(factory, env), factoryCliKeychainKey(factory, env)]) {
    if (key) found.push(key, 'fk1:' + key);
  }
  // Longest first, so a key with its fk1: prefix is replaced whole.
  return [...new Set(found.map((v) => (v ?? '').trim()).filter((v) => v.length >= 4))].sort((a, b) => b.length - a.length);
}

function redactPrinted(io: CommandIo, text: string): string {
  let s = text;
  for (const v of printedSavedSignIns.get(io) ?? []) s = s.split(v).join('[redacted:token]');
  return redact(s);
}

function out(io: CommandIo, text: string) { io.stdout.write(redactPrinted(io, text)); }
function err(io: CommandIo, text: string) { io.stderr.write(redactPrinted(io, text)); }

const SIX_ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];

/**
 * Archie plans with the intent map skill: a definition saved by an earlier install (or named with --definition) that
 * gives Archie the fleet's epic-map gives him intent-map instead (docs/it/install-path.md, "Archie and the intent map skill").
 */
function definitionForArchie(definition: FleetDefinition): FleetDefinition {
  return {
    ...definition,
    roles: definition.roles.map((r) => r.role !== 'archie' ? r : {
      ...r,
      skills: r.skills.map((k) => k.id === 'epic-map' ? { id: INTENT_MAP_SKILL.id, version: INTENT_MAP_SKILL.version } : k),
    }),
  };
}

/** The definition with Archie's intent-map skill at `version` (the copy whose package is registered), when given. */
function withIntentMapVersion(definition: FleetDefinition, version: string | undefined): FleetDefinition {
  if (!version) return definition;
  return {
    ...definition,
    roles: definition.roles.map((r) => ({ ...r, skills: r.skills.map((k) => k.id === INTENT_MAP_SKILL.id ? { ...k, version } : k) })),
  };
}

async function resolveDefinition(o: FleetArgs, record: InstallRecord | null, factory: string, env?: NodeJS.ProcessEnv): Promise<FleetDefinition> {
  return withThanosCloudCredentials(definitionForArchie(await resolveDefinitionAsSaved(o, record, factory, env)));
}

async function resolveDefinitionAsSaved(o: FleetArgs, record: InstallRecord | null, factory: string, env?: NodeJS.ProcessEnv): Promise<FleetDefinition> {
  if (o.definition) return loadDefinitionFile(resolve(o.definition));
  if (record) {
    const saved = loadSavedDefinition(factory, record.definitionVersion, env);
    // A definition saved by an earlier install may list fewer agents; the one install path always uses all six.
    // The published definition is the one to bring the fleet to. The saved one stands only when the install was
    // given its own with --definition, or when it is newer than the one this installer ships.
    if (saved && SIX_ROLES.every((r) => saved.roles.some((x) => x.role === r)) && (record.customDefinition || newerThan(saved.version, DEFINITION_VERSION))) return saved;
  }
  try { return loadPublishedDefinition(); } catch {
    return buildDefinition({ commit: gitCommit() });
  }
}

/**
 * A saved sign-in for this factory, in the same order as node fleet/cli.ts since #142: the session an earlier
 * fleet sign-in saved (session.json), else the key factory login saved in the factory CLI credentials file,
 * without its fk1: prefix, else, on macOS, the key factory login saved in the macOS Keychain. Only read; never written or printed. Undefined when there is none.
 */
function savedSignInToken(factory: string, env: NodeJS.ProcessEnv): string | undefined {
  return savedSignInCandidates(factory, env)[0];
}

/**
 * A transport that signs in with the saved sign-ins for this factory in order. When the factory refuses the one in use
 * with HTTP 401, the request is sent again with the next saved sign-in (a saved session the factory refuses falls back
 * to the credentials.json key, then on macOS the Keychain key). Any other answer is returned as is.
 */
function fallbackTransport(factory: string, candidates: string[], fetchImpl: typeof fetch, timeouts: Timeouts): FactoryTransport {
  let index = 0;
  const request: FactoryTransport['request'] = async (method, path, body) => {
    let r = await httpTransport(factory, candidates[index]!, fetchImpl, timeouts).request(method, path, body);
    while (r.status === 401 && index + 1 < candidates.length) {
      index += 1;
      r = await httpTransport(factory, candidates[index]!, fetchImpl, timeouts).request(method, path, body);
    }
    return r;
  };
  return { request };
}

/** The saved factory login key with its fk1: prefix, so a factory error that repeats the saved entry is redacted too. */
function savedFactoryLoginKeyWithPrefix(factory: string, env: NodeJS.ProcessEnv): string | undefined {
  const key = factoryCliSavedKey(factory, env) ?? factoryCliKeychainKey(factory, env);
  return key ? 'fk1:' + key : undefined;
}

async function sessionTransport(factory: string, o: FleetArgs, io: CommandIo, ctx: CommandCtx): Promise<FactoryTransport> {
  const inner = await signedInTransport(factory, o, io, ctx);
  return reliableTransport(inner, { timeoutMs: ctx.requestTimeoutMs, retryDelaysMs: ctx.retryDelaysMs, waitRun: ctx.waitRun });
}

async function signedInTransport(factory: string, o: FleetArgs, io: CommandIo, ctx: CommandCtx): Promise<FactoryTransport> {
  if (ctx.request) return { request: ctx.request };
  const timeouts = { readMs: ctx.requestTimeoutMs, writeMs: ctx.requestTimeoutMs };
  const env = ctx.env ?? process.env;
  // A token given in the environment is used as is, and never saved.
  const envToken = (env.FACTORY_TOKEN || env.FACTORY_OPERATOR_TOKEN || '').trim();
  if (envToken) return httpTransport(factory, envToken, ctx.fetch ?? fetch, timeouts);
  const candidates = savedSignInCandidates(factory, env);
  if (candidates.length) return fallbackTransport(factory, candidates, ctx.fetch ?? fetch, timeouts);
  // No session. Sign in interactively only on a terminal; otherwise fail promptly instead of waiting at a prompt.
  if (!io.stdin?.isTTY) {
    throw new Error(`the factory session is missing for ${factory}: no FACTORY_TOKEN is set and no saved sign-in was found. `
      + `Set FACTORY_TOKEN (or FACTORY_OPERATOR_TOKEN), or sign in once from a terminal with `
      + `node installer/src/cli.ts fleet ${o.command} --url ${factory}. Nothing was written.`);
  }
  const discovery = await discoverAuth(factory, { fetch: ctx.fetch, say: (t) => err(io, `${t}\n`) });
  err(io, `Factory auth: ${discovery.methods.join(', ')}\n`);
  const authDeps: AuthDeps = {
    fetch: ctx.fetch, openBrowser: ctx.openBrowser, say: (t) => err(io, `${t}\n`),
    env: ctx.env, timeoutMs: ctx.authTimeoutMs, pollMs: ctx.pollMs,
  };
  const session = await signIn(discovery, o.auth, authDeps);
  return httpTransport(factory, session.token, ctx.fetch ?? fetch, timeouts);
}

async function answersFor(o: FleetArgs, definition: FleetDefinition, transport: FactoryTransport, io: CommandIo, ctx: CommandCtx, record: InstallRecord | null, factory: string): Promise<Answers> {
  const allRoles = definition.roles.map((r) => r.role);
  if (ctx.oneCommand) {
    if (record) return { ...record.answers, agents: allRoles };
    const who = await whoami(transport).catch(() => ({ actor: '', privileges: [] as string[], company: undefined as string | undefined }));
    return {
      company: companyOf(factory, (who as { company?: string }).company, ctx.oneCommand.company ?? o.company),
      agents: allRoles, repos: [], githubApps: {}, models: {}, chatSurfaces: [],
    };
  }
  if (record && o.command !== 'install') {
    const answers = { ...record.answers };
    if (o.company) answers.company = o.company;
    return answers;
  }
  if (o.answers) return parseAnswers(JSON.parse(readFileSync(resolve(o.answers), 'utf8')));
  if (!ctx.prompts && !(io.stdin && io.stdout.isTTY)) {
    // No answers and no terminal: same defaults as the one-command install.
    const who = await whoami(transport).catch(() => ({ company: undefined as string | undefined }));
    return {
      company: companyOf(factory, who.company, o.company),
      agents: allRoles, repos: [], githubApps: {}, models: {}, chatSurfaces: [],
    };
  }
  const surfaces = await listChatSurfaces(transport, definition.chatSurfaces.map((s) => s.id));
  const prompts = ctx.prompts ?? {
    question: async () => { throw new UsageError('interactive questions need a terminal'); },
    write: (t: string) => out(io, t),
  };
  return collectAnswers({ definition, surfaces, io: prompts, seed: o.company ? { company: o.company } : undefined });
}

async function confirmApply(o: FleetArgs, io: CommandIo, ctx: CommandCtx, writes: number): Promise<boolean> {
  if (o.planOnly) return false;
  if (o.yes) return true;
  if (ctx.confirm) return ctx.confirm(`Apply this plan to the factory (${writes} write(s))?`);
  err(io, 'This changes the factory; add --yes to apply.\n');
  return false;
}

/** After install, upgrade or status: Finley availability, earlier-install agents, and each fleet agent's model. */
async function setupReport(transport: FactoryTransport, company: string, definition: FleetDefinition): Promise<{
  finley: FinleyCheck;
  text: string;
  agents: Array<{ id: string; name: string; model?: string }>;
  /** Skill ids Thanos has on the factory now. */
  thanosSkills: string[];
  reviewerLogins: Record<string, string | null>;
}> {
  const ids = definition.roles.map((r) => agentId(company, r.role));
  const { live } = await readLive(transport, ids);
  const agents = definition.roles.map((r) => {
    const id = agentId(company, r.role);
    const a = live.agents[id];
    const model = a?.models?.currentModel ?? (typeof a?.policy.currentModel === 'string' ? a.policy.currentModel : undefined);
    return { id, name: r.name, ...(model ? { model } : {}) };
  });
  const thanosSkills = (live.agents[agentId(company, 'thanos')]?.skills ?? []).map((k) => k.id);
  const finley = await checkFinley(transport);
  const earlier = await findEarlierAgents(transport, company);
  const lines = ['Fleet agents:'];
  for (const a of agents) lines.push(`  ${a.model ? 'ok     ' : 'no model'}  ${a.name}  ${a.id}  model ${a.model ?? '(none)'}`);
  const reviewerLogins: Record<string, string | null> = {};
  let loginLines = '';
  for (const role of Object.keys(REVIEWER_LOGIN_ROLES)) {
    const id = agentId(company, role);
    const login = (live.agents[id]?.policy.env as Record<string, string> | undefined)?.[REVIEWER_LOGIN_ENV]?.trim();
    reviewerLogins[role] = login || null;
    loginLines += renderReviewerLogin(role, id, login);
  }
  const text = `${lines.join('\n')}\n${renderEarlier(earlier)}${renderFinley(finley)}${loginLines}`;
  return { finley, text, agents, thanosSkills, reviewerLogins };
}

/** Open steps for skill registrations and adoptions the factory refused (for example a version not yet approved). */
function refusedSkillLines(steps: Array<{ kind: string; id: string; result: string; skill?: string }>): string {
  const lines = steps.filter((st) => (st.kind === 'skill-adopt' || st.kind === 'skill-register') && st.result.startsWith('refused')).map((st) => {
    const why = st.result.slice('refused '.length).replace(/^\(|\)$/g, '');
    if (st.kind === 'skill-register') {
      return `Open step: the factory did not register the ${st.id} skill package (${why}). Register it with factory skill register, then run factory fleet upgrade.`;
    }
    const after = 'Once the factory has checked it, fleet approve lists it for a factory admin to say yes to, and puts it on the agent.';
    if (st.skill === INTENT_MAP_SKILL.id) {
      return `Open step: the factory refused the intent-map skill adoption on ${st.id} (${why}). ${after} Until then, Archie works with the version he has; without one, the Product Portal does not start him.`;
    }
    if (st.skill === 'cloud-deploy') {
      return `Open step: the factory refused the cloud-deploy skill adoption on ${st.id} (${why}). ${after} Thanos's cloud-neutral provisioning and deploy stay the thanos/ commands.`;
    }
    return `Open step: the factory refused the ${st.skill} skill adoption on ${st.id} (${why}). ${after}`;
  });
  for (const st of steps) {
    if (st.kind === 'helper-update' && st.result.startsWith('refused')) lines.push(`Open step: the factory did not take the text of the juror helper ${st.id} ${st.result.slice('refused '.length)}. A factory admin updates it, or Rev's jurors keep the old text.`);
    if (st.kind === 'soul' && st.result.startsWith('refused')) lines.push(`Open step: the factory did not take the soul text of ${st.id} ${st.result.slice('refused '.length)}. A factory admin updates it.`);
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

function setupExit(code: number, finley: FinleyCheck): number {
  if (code !== EXIT.ok && code !== EXIT.parked) return code;
  if (finley.status !== 'available') return EXIT.check;
  return code;
}

export async function runFleet(argv: string[], io: CommandIo, ctx: CommandCtx = {}): Promise<number> {
  printedSavedSignIns.set(io, []);
  try {
    return await runFleetWithSavedSignInsHidden(argv, io, ctx);
  } finally {
    printedSavedSignIns.delete(io);
  }
}

async function runFleetWithSavedSignInsHidden(argv: string[], io: CommandIo, ctx: CommandCtx): Promise<number> {
  let o: FleetArgs;
  try { o = parseFleetArgs(argv); } catch (e) {
    err(io, `${e instanceof Error ? e.message : e}\n${USAGE}\n`);
    return EXIT.usage;
  }
  try {
    const factory = normalizeFactoryUrl(o.url ?? ctx.instance ?? '');
    printedSavedSignIns.set(io, savedSignInsForPrinting(factory, ctx.env ?? process.env));
    if (ctx.oneCommand) {
      // The one-command install (node fleet/cli.ts) prints its summary through its own output, not out().
      const say = ctx.oneCommand.say;
      ctx = { ...ctx, oneCommand: { ...ctx.oneCommand, say: (t) => say(redactPrinted(io, t)) } };
    }
    if (o.command === 'status') return await statusCmd(o, factory, io, ctx);
    if (o.command === 'approve') return await approveCmd(o, factory, io, ctx);
    return await installOrUpgrade(o, factory, io, ctx);
  } catch (e) {
    err(io, `fleet ${o.command}: ${e instanceof Error ? e.message : e}\n`);
    return e instanceof UsageError ? EXIT.usage : EXIT.error;
  }
}

async function installOrUpgrade(o: FleetArgs, factory: string, io: CommandIo, ctx: CommandCtx): Promise<number> {
  const record = loadRecord(factory, ctx.env);
  if (o.command === 'install' && record && !record.incomplete && !ctx.oneCommand) throw new UsageError('a fleet is already installed on this factory: run factory fleet upgrade');
  if (o.command === 'upgrade' && !record) throw new UsageError('no fleet is installed on this factory: run factory fleet install');
  const portalImage = (o.portalImage ?? ctx.oneCommand?.portalImage)?.trim() || undefined;
  const portalIssue = portalImage ? portalImageIssue(portalImage) : undefined;
  if (portalIssue) throw new UsageError(`${portalIssue}. Nothing was written.`);

  const givenLogin = (o.reviewerLogin ?? ctx.oneCommand?.reviewerLogin)?.trim() || undefined;
  const loginIssue = givenLogin ? reviewerLoginIssue(givenLogin) : undefined;
  if (loginIssue) throw new UsageError(`${loginIssue}. Nothing was written.`);

  const transport = await sessionTransport(factory, o, io, ctx);
  const admit = await checkAdmitAgents(transport);
  if (!admit.allowed) {
    err(io, `You (${admit.actor}) may not admit agents. Missing: ${admit.missing.join(', ')}\nNothing was written.\n`);
    return EXIT.error;
  }
  err(io, `Signed in as ${admit.actor}; admit-agents check passed.\n`);
  const cloud = await detectCloud({ transport, factoryUrl: factory, given: o.cloud, env: ctx.env });

  const intentMap = await prepareIntentMap(ctx.env ?? process.env);
  // Archie adopts the intent-map version whose package the install registers: the version of the copy in use, which
  // an automatic update can move past the version the definition was published with.
  const definition = withIntentMapVersion(definitionForCloud(await resolveDefinition(o, record, factory, ctx.env), cloud.cloud), intentMap.packageFile ? intentMap.resolution.copy.version : undefined);
  const answersRaw = await answersFor(o, definition, transport, io, ctx, record, factory);
  // Given on the command line, in fleet.json, or in this run's answers file; else kept from an earlier run.
  const explicitLogin = givenLogin ?? (o.answers ? answersRaw.reviewerLogin : undefined);
  const reviewerLogin = explicitLogin ?? answersRaw.reviewerLogin ?? record?.answers.reviewerLogin;
  const answers: Answers = { ...answersRaw, agents: definition.roles.map((r) => r.role), ...(reviewerLogin ? { reviewerLogin } : {}) };
  const ids = selectedRoles(definition, answers).map((r) => agentId(answers.company, r.role));
  const { live, catalog } = await readLive(transport, ids, [jurorId(answers.company)]);
  if (definition.roles.some((r) => r.addons)) live.addonCalls = await addonCallSupport(transport);
  // The intent map skill's package is built from the copy in use (installer/src/intent-map.ts); the others are the
  // fleet's skills/<id> folders (installer/src/skill-package.ts).
  const archieIntentMap = definition.roles.flatMap((r) => r.skills).find((k) => k.id === INTENT_MAP_SKILL.id);
  const builtPackages: Record<string, string> = intentMap.packageFile && archieIntentMap ? { [`${INTENT_MAP_SKILL.id}@${archieIntentMap.version}`]: intentMap.packageFile } : {};
  const skillContent: Record<string, string> = {};
  for (const k of definition.roles.flatMap((r) => r.skills)) {
    const pkg = fleetSkillPackage(k, builtPackages);
    if (pkg) skillContent[`${k.id}@${k.version}`] = packageContentHash(pkg);
  }
  // Soul text an earlier install wrote: recorded since, else in the definition that install saved.
  const savedBefore = record ? loadSavedDefinition(factory, record.definitionVersion, ctx.env) : null;
  const lastApplied = record ? {
    ...record.lastApplied,
    agents: { ...record.lastApplied.agents },
  } : undefined;
  if (lastApplied && savedBefore && !record!.incomplete) {
    for (const r of savedBefore.roles) {
      const id = agentId(answers.company, r.role);
      lastApplied.agents[id] = { soul: r.soul, ...lastApplied.agents[id] };
    }
  }
  const plan = planFleet({ definition, answers, catalog, live, lastApplied, factory, actor: admit.actor, skillContent, reviewerLogin: explicitLogin });
  const report: Record<string, unknown> = { command: o.command, plan };
  const appPermissions = checkAppPermissions(definition, answers.company, live, { createsMissingAgents: true });
  if (!o.json) out(io, renderPlan(plan));
  if (o.planOnly || plan.summary.blocked) {
    if (!o.planOnly) err(io, 'The plan has a failing check; nothing was written.\n');
    const thanosCreds = await thanosCredentials(transport, definition, answers.company, cloud.cloud);
    const finley = await checkFinley(transport);
    const earlier = await findEarlierAgents(transport, answers.company);
    const triggers = await agentTriggers({ transport, definition, company: answers.company, write: false });
    report.agentTriggers = triggers;
    const together = await sideBySide({ transport, definition, company: answers.company, write: false });
    report.sideBySide = together;
    report.setup = { finley };
    report.cloud = cloud;
    report.thanosCloudCredentials = thanosCreds;
    report.githubAppPermissions = appPermissions;
    const fails = plan.checks.filter((c) => c.status === 'fail').map((c) => `  - ${c.detail}`);
    if (ctx.oneCommand) {
      ctx.oneCommand.say([
        plan.summary.blocked ? `The fleet was not installed on ${factory}: the plan has a failing check.` : `Plan only for ${factory}.`,
        renderCloud(cloud).trimEnd(),
        renderThanosSkill(cloud.cloud).trimEnd(),
        renderThanosCloudCredentials(thanosCreds).trimEnd(),
        renderAgentTriggers(triggers).trimEnd(),
        renderSideBySide(together).trimEnd(),
        ...fails,
        renderEarlier(earlier).trimEnd(),
        renderFinley(finley).trimEnd(),
        renderAppPermissions(appPermissions).trimEnd(),
      ].filter(Boolean).join('\n'));
      ctx.oneCommand.onResult?.({ code: plan.summary.blocked ? EXIT.check : EXIT.ok, company: answers.company });
    } else if (!o.json) {
      out(io, `\n${renderCloud(cloud)}${renderThanosSkill(cloud.cloud)}${renderThanosCloudCredentials(thanosCreds)}${renderAgentTriggers(triggers)}${renderSideBySide(together)}${renderEarlier(earlier)}${renderFinley(finley)}\n${renderAppPermissions(appPermissions)}`);
    }
    if (o.json && !ctx.oneCommand) out(io, `${JSON.stringify(report, null, 2)}\n`);
    return plan.summary.blocked ? EXIT.check : EXIT.ok;
  }
  // Said before anything is written. The printed plan already has it; the one command and --json print no plan first.
  for (const c of plan.checks.filter((x) => ['wake-list', 'upgrade-order', 'systems', 'actions', 'chat'].includes(x.id) && x.status === 'warn')) {
    if (ctx.oneCommand) ctx.oneCommand.say(`warning: ${c.detail}`);
    else if (o.json) err(io, `warning: ${c.detail}\n`);
  }
  if (!(await confirmApply(o, io, ctx, plan.writes.length))) {
    err(io, 'Nothing was written.\n');
    if (o.json) out(io, `${JSON.stringify(report, null, 2)}\n`);
    return EXIT.error;
  }

  saveSnapshot(factory, { id: `before-${Date.now()}`, live }, ctx.env);
  // Tokens that must never appear in printed factory error text: the environment tokens and a saved sign-in.
  const envForTokens = ctx.env ?? process.env;
  const tokensInUse = [envForTokens.FACTORY_TOKEN, envForTokens.FACTORY_OPERATOR_TOKEN, savedSignInToken(factory, envForTokens), savedFactoryLoginKeyWithPrefix(factory, envForTokens), ...(ctx.tokens ?? [])];
  // The record is written before the first factory write, so that a run that stops part way can be finished by
  // running install or upgrade again.
  const customDefinition = Boolean(o.definition) || record?.customDefinition === true;
  const recordFor = (applied: InstallRecord['lastApplied'], incomplete: boolean): InstallRecord => ({
    company: answers.company, factory, answers, definitionVersion: definition.version, lastApplied: applied,
    ...(incomplete ? { incomplete } : {}), ...(customDefinition ? { customDefinition } : {}),
  });
  if (!record || record.incomplete) {
    saveRecord(factory, recordFor({ agents: {} }, true), ctx.env);
    saveDefinition(factory, definition, ctx.env);
  }
  const applied = await applyFleet({
    plan, transport, lastApplied: record?.lastApplied, tokens: tokensInUse,
    skillPackage: (skill) => fleetSkillPackage(skill, builtPackages),
  });
  report.apply = applied;
  if (!o.json) out(io, `\nApply: ${applied.status}${applied.reason ? ` (${applied.reason})` : ''}\n`);
  if (applied.status === 'failed' || applied.status === 'refused') {
    if (applied.status === 'failed') err(io, `Some of the fleet may be in place. Run factory fleet upgrade --url ${factory} to finish; what is done is not done again.\n`);
    // With --json the apply result is only in the JSON on stdout, which the one-command install does not print.
    if (o.json) err(io, `Apply: ${applied.status}${applied.reason ? ` (${applied.reason})` : ''}.\n`);
    if (o.json) out(io, `${JSON.stringify(report, null, 2)}\n`);
    return EXIT.error;
  }

  saveRecord(factory, recordFor(applied.record, false), ctx.env);
  saveDefinition(factory, definition, ctx.env);

  let code: number;
  if (applied.humanSteps.length) {
    if (!o.json && !ctx.oneCommand) out(io, `\nParked on ${applied.humanSteps.length} approval(s). Re-run factory fleet upgrade after they are done, then factory fleet status --verify.\n`);
    code = EXIT.parked;
  } else {
    const verify = await verifyFleet({ transport, definition, answers });
    report.verify = verify;
    if (!o.json && !ctx.oneCommand) out(io, renderVerify(verify));
    code = verify.status === 'passed' ? EXIT.ok : EXIT.verify;
  }

  const thanosCreds = await thanosCredentials(transport, definition, answers.company, cloud.cloud);
  report.thanosCloudCredentials = thanosCreds;
  // It widens who can start an agent, and nothing else depends on it, so it is a step of its own that fails no install.
  const triggers = await agentTriggers({ transport, definition, company: answers.company, write: true });
  report.agentTriggers = triggers;
  const together = await sideBySide({ transport, definition, company: answers.company, write: true });
  report.sideBySide = together;
  const setup = await setupReport(transport, answers.company, definition);
  const refused = refusedSkillLines(applied.steps);
  report.setup = { finley: setup.finley, agents: setup.agents, reviewerLogins: setup.reviewerLogins };
  report.cloud = cloud;
  // A missing model is an open step for guided setup (plan.ts), not a failed install.
  code = setupExit(code, setup.finley);
  // Map d11: the Product Portal runs on the factory as the add-on service `fleet`, at <factory>/fleet.
  const portal = await installPortal({
    transport, factory, company: answers.company, image: portalImage, trustedProxies: o.trustedProxies, tokens: tokensInUse,
    timeoutMs: ctx.portalTimeoutMs, pollMs: ctx.portalPollMs,
  });
  report.portal = portal;
  // Last: the factory grants an add-on's actions only once the add-on is installed and the skill that declares them is
  // adopted. Every run does it, so a Portal that was removed and installed again gets its agents back.
  const grants = await portalGrants({
    transport, definition, company: answers.company, support: live.addonCalls ?? 'unknown', write: true, tokens: tokensInUse,
    portalInstalled: portal.status !== 'failed' && portal.image !== undefined,
  });
  report.portalGrants = grants;
  const openGrants = grants.filter((g) => g.status === 'open-step');
  const openSteps = [...applied.humanSteps, ...(portal.status === 'open-step' ? [{ summary: `Portal: ${portal.step}` }] : []), ...openGrants.map((g) => ({ summary: `${g.id}: ${g.detail}` }))];
  if (portal.status === 'failed') {
    err(io, `Portal: failed: ${portal.reason}\n`);
    code = EXIT.error;
  } else if ((portal.status === 'open-step' || openGrants.length) && code === EXIT.ok) {
    code = EXIT.parked;
  }
  if (ctx.oneCommand) {
    ctx.oneCommand.say(oneCommandSummary(factory, admit.actor, applied.status, openSteps, `${renderCloud(cloud)}${renderThanosSkill(cloud.cloud, setup.thanosSkills)}${renderThanosCloudCredentials(thanosCreds)}${renderAgentTriggers(triggers)}${renderSideBySide(together)}${refused}${intentMap.line}${intentMap.packageLine}\n${setup.text}${renderAppPermissions(appPermissions)}${renderPortal(portal)}${renderPortalGrants(grants)}`, code, anyAppPermissionsMissing(appPermissions)));
    ctx.oneCommand.onResult?.({ code, company: answers.company });
  } else if (!o.json) {
    out(io, `\n${renderCloud(cloud)}${renderThanosSkill(cloud.cloud, setup.thanosSkills)}${renderThanosCloudCredentials(thanosCreds)}${renderAgentTriggers(triggers)}${renderSideBySide(together)}${refused}${intentMap.line}${intentMap.packageLine}\n${setup.text}\n${renderAppPermissions(appPermissions)}\n${renderPortal(portal)}${renderPortalGrants(grants)}`);
  }
  if ((applied.humanSteps.some((h) => h.kind === 'skill-adoption' || h.kind === 'action-approval') || refused) && !o.json) {
    const next = `Next: node installer/src/cli.ts fleet approve --url ${factory} lists exactly what the agents would be approved for, and approves nothing yet.`;
    if (ctx.oneCommand) ctx.oneCommand.say(next); else out(io, `\n${next}\n`);
  }
  report.intentMap = intentMap.json;
  report.githubAppPermissions = appPermissions;
  if (o.json && !ctx.oneCommand) out(io, `${JSON.stringify(report, null, 2)}\n`);
  return code;
}

function oneCommandSummary(
  factory: string,
  actor: string,
  applyStatus: string,
  humanSteps: Array<{ kind?: string; summary: string }>,
  setupText: string,
  code: number,
  appPermissionsMissing = false,
): string {
  const lines = [`Installed the fleet on ${factory} as ${actor} (apply: ${applyStatus}).`, setupText.trimEnd()];
  if (humanSteps.length) {
    lines.push(`Open setup steps (${humanSteps.length}):`);
    for (const h of humanSteps) lines.push(`  - ${h.summary}`);
    if (humanSteps.some((h) => h.kind === 'skill-adoption' || h.kind === 'action-approval')) lines.push(`${ACTIONS_NOTE}.`);
  }
  lines.push(code === EXIT.ok && appPermissionsMissing ? 'Setup is not complete: a GitHub App is missing minimum permissions (see "GitHub App permissions" above).'
    : code === EXIT.ok ? 'Setup checks passed.'
    : code === EXIT.parked ? 'Setup is parked on the open steps above.'
    : 'Setup is not complete: see the results above.');
  return lines.join('\n');
}

/** Thanos's cloud credentials in Keymaster, read from the factory now (reads only). */
async function thanosCredentials(transport: FactoryTransport, definition: FleetDefinition, company: string, cloud: CloudDetection['cloud']) {
  const { live } = await readLive(transport, [agentId(company, 'thanos')]);
  return checkThanosCloudCredentials(definition, company, live, cloud);
}

async function statusCmd(o: FleetArgs, factory: string, io: CommandIo, ctx: CommandCtx): Promise<number> {
  const record = loadRecord(factory, ctx.env);
  if (!record) throw new UsageError('no fleet is installed on this factory: run factory fleet install');
  const transport = await sessionTransport(factory, o, io, ctx);
  const admit = await checkAdmitAgents(transport);
  if (!admit.actor) throw new Error('not signed in');
  let definition = await resolveDefinition(o, record, factory, ctx.env);
  const report = await statusFleet({ transport, definition, record });
  const cloud = await detectCloud({ transport, factoryUrl: factory, given: o.cloud, env: ctx.env });
  definition = definitionForCloud(definition, cloud.cloud);
  const payload: Record<string, unknown> = { command: 'status', status: report, factoryRelease: await factoryRelease(transport), cloud };
  const running = await checkAgentsRunning(transport, record.company, definition);
  let statusText = renderStatus(report);
  if (!running.allOk) statusText = statusText.replace(/\nHealthy\.\n$/, '\nNot healthy: see "Fleet agents running" below.\n');
  if (anyAppPermissionsMissing(report.appPermissions ?? [])) statusText = statusText.replace(/\nHealthy\.\n$/, '\nNot healthy: a GitHub App is missing minimum permissions; see "GitHub App permissions" below.\n');
  if (anyActionsWaiting(report)) statusText = statusText.replace(/\nHealthy\.\n$/, '\nNot healthy: actions wait for approval; see "Approved actions" below.\n');
  if (record.incomplete) statusText = `${statusText.replace(/\nHealthy\.\n$/, '\n')}Not healthy: the last install did not finish. Run factory fleet upgrade.\n`;
  if (!o.json) out(io, statusText);
  const statusSetup = await setupReport(transport, record.company, definition);
  const statusIntentMap = await prepareIntentMap(ctx.env ?? process.env);
  payload.intentMap = statusIntentMap.json;
  const statusThanosCreds = await thanosCredentials(transport, definition, record.company, cloud.cloud);
  payload.thanosCloudCredentials = statusThanosCreds;
  const statusTriggers = await agentTriggers({ transport, definition, company: record.company, write: false });
  payload.agentTriggers = statusTriggers;
  const statusTogether = await sideBySide({ transport, definition, company: record.company, write: false });
  payload.sideBySide = statusTogether;
  if (!o.json) out(io, `\n${renderCloud(cloud)}${renderThanosSkill(cloud.cloud, statusSetup.thanosSkills)}${renderThanosCloudCredentials(statusThanosCreds)}${renderAgentTriggers(statusTriggers)}${renderSideBySide(statusTogether)}${statusIntentMap.line}${statusIntentMap.packageLine}\n`);
  let code: number = report.healthy ? EXIT.ok : EXIT.check;
  if (o.verify) {
    if (!o.yes && ctx.confirm && !(await ctx.confirm('Verification wakes every agent and opens a smoke PR. Continue?'))) {
      err(io, 'Verification not run.\n');
      return EXIT.error;
    }
    if (!o.yes && !ctx.confirm) {
      err(io, 'Verification wakes agents; add --yes.\n');
      return EXIT.error;
    }
    const verify = await verifyFleet({ transport, definition, answers: record.answers });
    payload.verify = verify;
    if (!o.json) out(io, renderVerify(verify));
    if (verify.status !== 'passed') code = EXIT.verify;
  }
  const setup = await setupReport(transport, record.company, definition);
  payload.setup = { finley: setup.finley, agents: setup.agents, reviewerLogins: setup.reviewerLogins };
  if (!o.json) out(io, `\n${setup.text}`);
  if ((setup.finley.status !== 'available' || setup.agents.some((a) => !a.model)) && code === EXIT.ok) code = EXIT.check;
  payload.agentsRunning = running;
  if (!o.json) out(io, `\n${renderAgentsRunning(running, { verify: Boolean(o.verify) })}`);
  // --verify keeps the exit code it had before this section existed.
  if (!running.allOk && !o.verify && code === EXIT.ok) code = EXIT.check;
  // GA gap 4: a GitHub App missing a minimum permission is reported, and status exits 3. Permissions the factory did
  // not report are reported as could not confirm and do not change the exit code.
  const appPermissions = report.appPermissions ?? [];
  payload.githubAppPermissions = appPermissions;
  if (!o.json) out(io, `\n${renderAppPermissions(appPermissions)}`);
  if (anyAppPermissionsMissing(appPermissions) && code === EXIT.ok) code = EXIT.check;
  // The factory refuses an action nobody approved, without telling the installer: say it here, and exit 3.
  if (!o.json && report.actions.length) out(io, `\n${renderActions(report)}`);
  if (anyActionsWaiting(report) && code === EXIT.ok) code = EXIT.check;
  // Map d11: the Product Portal add-on at <factory>/fleet (read only).
  const portal = await portalStatus(transport, factory);
  payload.portal = portal;
  const grants = await portalGrants({
    transport, definition, company: record.company, write: false, portalInstalled: portal.installed === true,
    support: definition.roles.some((r) => r.addons) ? await addonCallSupport(transport) : 'unknown',
  });
  payload.portalGrants = grants;
  if (grants.some((g) => g.status === 'missing') && code === EXIT.ok) code = EXIT.check;
  if (!o.json) out(io, `\n${renderPortalStatus(portal)}${renderPortalGrants(grants)}`);
  if (o.json) out(io, `${JSON.stringify(payload, null, 2)}\n`);
  return code;
}

/**
 * `fleet approve`: shows what is to approve and writes nothing; with --list and --told-by-person it approves that list,
 * as the person who signed in. Exit 0 when nothing is left to approve, 4 when a list waits for a person.
 */
async function approveCmd(o: FleetArgs, factory: string, io: CommandIo, ctx: CommandCtx): Promise<number> {
  const record = loadRecord(factory, ctx.env);
  if (!record || record.incomplete) throw new UsageError(record ? 'the last install did not finish: run factory fleet upgrade' : 'no fleet was installed from this machine: run factory fleet install');
  const issue = o.toldByPerson === undefined ? undefined : toldIssue(o.toldByPerson);
  if (issue) throw new UsageError(`${issue}. Nothing was approved.`);
  const env = ctx.env ?? process.env;
  const transport = await sessionTransport(factory, o, io, ctx);
  const who = await whoami(transport);
  const cloud = await detectCloud({ transport, factoryUrl: factory, given: o.cloud, env: ctx.env });
  const intentMap = await prepareIntentMap(env);
  const definition = withIntentMapVersion(definitionForCloud(await resolveDefinition(o, record, factory, ctx.env), cloud.cloud), intentMap.packageFile ? intentMap.resolution.copy.version : undefined);
  const built: Record<string, string> = intentMap.packageFile ? { [`${INTENT_MAP_SKILL.id}@${intentMap.resolution.copy.version}`]: intentMap.packageFile } : {};
  const opts: ApprovalOpts = {
    transport, factory, company: record.company, definition,
    packages: (skill) => packageHashes(skill, fleetSkillPackage(skill, built)),
    tokens: [env.FACTORY_TOKEN, env.FACTORY_OPERATOR_TOKEN, savedSignInToken(factory, env), ...(ctx.tokens ?? [])],
  };
  if (o.list === undefined) {
    const list = await readApprovals(opts);
    if (o.json) out(io, `${JSON.stringify({ command: 'approve', signedInAs: who.actor, list }, null, 2)}\n`);
    else {
      out(io, renderApprovals(list));
      if (!nothingToApprove(list)) out(io, `\nNothing was approved. Show this list to the person. When they say yes to it:\n  node installer/src/cli.ts fleet approve --url ${factory} --list ${list.id} --told-by-person "<what they said>"\nIt is approved as ${who.actor}.\n`);
    }
    return nothingToApprove(list) ? EXIT.ok : EXIT.parked;
  }
  const said = { list: o.list, as: who.actor, told: o.toldByPerson!.trim() };
  recordApproval(factory, { event: 'asked', ...said }, ctx.env);
  const outcome = await approveList({ ...opts, id: o.list, said: { how: 'command', words: said.told } });
  recordApproval(factory, { event: outcome.status, ...said, ...(outcome.status === 'changed' ? { now: outcome.list.id } : { asked: outcome.list.agents, catalog: outcome.list.catalog, results: outcome.results }) }, ctx.env);
  out(io, o.json ? `${JSON.stringify({ command: 'approve', signedInAs: who.actor, ...outcome }, null, 2)}\n` : renderOutcome(outcome));
  return outcome.status === 'done' ? EXIT.ok : outcome.status === 'partly' ? EXIT.check : outcome.status === 'changed' ? EXIT.parked : EXIT.error;
}

/** Factory CLI command-module entry: run(argv, io, ctx). */
export async function run(argv: string[], io: CommandIo, ctx: CommandCtx): Promise<number> {
  return runFleet(argv, io, ctx);
}

export { bearer };
