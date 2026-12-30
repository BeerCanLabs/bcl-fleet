// What the setup screens need from Flo's factory runs (docs/guided-setup.md, "Every setup screen shows the next step"):
// her setup permission is checked before she is woken, and a run that ends without an answer says so.

import { AsyncLocalStorage } from 'node:async_hooks';
import { resultTexts } from '../intake/archie-result.ts';
import { findSecrets } from '../secrets/detect.ts';
import type { FlowRunRecord, Product } from '../registry/product.ts';
import { flowAppOn, permissionHelp, type PermissionHelp } from './app-permissions.ts';
import { FactoryClient } from './factory-client.ts';
import { FactoryFlowRunner, onboardingInput, type FactoryFlowOptions } from './factory-flow.ts';
import type { FlowRunAuthorization, StartFlowRunInput } from './flow-run.ts';
import { githubWebOrigin } from './github-urls.ts';
import { pickInstalledAgent } from './installed-agent.ts';

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const noCodes = (text: string): string => text.replace(/fleet-owner-[A-Za-z0-9-]+/g, '(code)');
/** What Flo said in words when her result holds no onboarding answer; '' when the factory kept only its own summary. */
function wordsOf(result: string | undefined): string {
  let text = (result ?? '').trim();
  if (text.startsWith('{')) {
    try { text = resultTexts(JSON.parse(text)).join('\n').trim(); } catch { text = ''; }
  }
  if (!text || /^handled \d+ turn\(s\)$/.test(text) || /"repoName"|"sdlcYaml"/.test(text)) return '';
  text = text.replace(/\s+/g, ' ');
  return text.length > 400 ? text.slice(0, 400) + '…' : text;
}
const appName = (h: PermissionHelp | null) => (h?.app ? ` ${h.app}` : '');

type PermissionReads = WeakMap<object, Map<string, Promise<ReturnType<typeof flowAppOn>>>>;
const permissionContext = new AsyncLocalStorage<PermissionReads>();
/** One request's reads of Flo's setup permission: each is made once and used again by the same request. */
export function permissionReads(): <T>(work: () => T) => T {
  const store: PermissionReads = new WeakMap();
  return (work) => permissionContext.run(store, work);
}
const HIDDEN_ERROR = 'The reason the factory gave is not shown: it holds something that looks like a password or key. Read it in the factory.';

/** How far an onboarding run is, from the stages the factory records. */
export function onboardingStage(run: Record<string, unknown>): string {
  const s = rec(run.stages);
  if (s.firstModelCall) return 'Flo is working on the repo, the board and sdlc.yaml.';
  if (s.workerStarted || s.containerStarted) return 'Flo has started and is getting ready.';
  if (run.state === 'STARTING') return 'The factory is starting Flo.';
  return '';
}

export class GuidedFlowRunner extends FactoryFlowRunner {
  private readonly opts: FactoryFlowOptions;
  private readonly reader: FactoryClient;

  constructor(opts: FactoryFlowOptions) {
    super(opts);
    this.opts = opts;
    this.reader = new FactoryClient(opts);
  }

  /**
   * Flo's setup permission on `org`, from the factory: 'add' when her app lacks it, 'remove' when it holds it. Null when
   * the factory cannot say.
   */
  private async readFlowApp(auth: FlowRunAuthorization, org: string): Promise<ReturnType<typeof flowAppOn>> {
    const grant = this.reader.readerGrant(auth);
    if (!grant) return null;
    let flow = this.flowAgentId;
    if (this.opts.findInstalled ?? true) {
      const pick = pickInstalledAgent('flow', flow, await this.reader.read(auth.sessionId, grant, '/api/v1/registry/agents'));
      if (pick.kind === 'ambiguous') return null;
      flow = pick.id;
    }
    return flowAppOn(await this.reader.read(auth.sessionId, grant, `/api/v1/keymaster/agents/${encodeURIComponent(flow)}/github-app/installations`), org);
  }

  async setupPermission(auth: FlowRunAuthorization, org: string, refused = false): Promise<PermissionHelp | null> {
    try {
      const store = permissionContext.getStore();
      let reading: Promise<ReturnType<typeof flowAppOn>>;
      if (store) {
        let mine = store.get(this);
        if (!mine) { mine = new Map(); store.set(this, mine); }
        const key = JSON.stringify([auth.principal, auth.sessionId, Boolean(auth.service), org]);
        reading = mine.get(key) ?? this.readFlowApp(auth, org);
        mine.set(key, reading);
      } else reading = this.readFlowApp(auth, org);
      const app = await reading;
      if (!app) return null;
      const origin = githubWebOrigin();
      if (app.missing?.length) return permissionHelp('add', 'Flo', app.owner, org, app.missing, origin);
      if (refused) return permissionHelp(app.missing ? 'accept' : 'add', 'Flo', app.owner, org, ['administration:write'], origin);
      return app.missing ? permissionHelp('remove', 'Flo', app.owner, org, ['administration:write'], origin) : null;
    } catch {
      return null;
    }
  }

  override async start(input: StartFlowRunInput): Promise<FlowRunRecord> {
    const p = input.product;
    const auth = input.authorization;
    const plan = p.kind === 'new' ? onboardingInput(p, input.defaults) : null;
    if (plan?.ready && auth.principal && !this.opts.startAttempts?.get(`save:${p.productId}`)) {
      const holder = await this.opts.registry.productForRepo(plan.repo);
      const lacking = holder && holder.productId !== p.productId ? null : await this.setupPermission(auth, plan.org);
      if (lacking?.kind === 'add') {
        const run: FlowRunRecord = {
          runId: '', state: 'failed', progress: 'Flo was not started.', startedBy: auth.principal, purpose: 'onboarding',
          failure: `Flo was not started, because her GitHub App${appName(lacking)} does not have Administration (write), which she needs to create ${plan.repo}. Add it on GitHub, accept the change on ${lacking.org}, then start Flo again.`,
          onboarding: { planned: { org: plan.org, repo: plan.repo, boardTitle: plan.boardTitle }, report: { stopped: 'app_cannot_create_repos' }, permission: lacking },
        };
        await this.opts.registry.recordFlowRun(p.productId, run);
        return run;
      }
    }
    const run = await super.start(input);
    const told = await this.explain(run, auth, p);
    if (told !== run) await this.opts.registry.recordFlowRun(p.productId, told);
    return told;
  }

  override async refreshRun(record: FlowRunRecord, auth: FlowRunAuthorization, product?: Product): Promise<FlowRunRecord> {
    const next = await super.refreshRun(record, auth, product);
    if (!product || product.kind !== 'new' || !next.onboarding?.planned) return next;
    if (next.state === 'running' && next.runId) {
      const run = await this.factoryRun(next.runId, auth);
      const stage = run && !String(run.state ?? '').startsWith('BLOCKED') ? onboardingStage(run) : '';
      if (!stage) return next;
      const progress = `${stage} (run ${next.runId})`;
      return progress === next.progress ? next : { ...next, progress };
    }
    if (next === record) return next;
    const told = await this.explain(next, auth, product);
    // A run the factory failed keeps its reason in result.error.
    if (told.state === 'failed' && told.runId && /^[A-Z_]+$/.test(told.failure ?? '')) {
      const said = rec((await this.factoryRun(told.runId, auth))?.result).error;
      if (typeof said === 'string' && said) {
        // Checked before it is cut, so the failed run can still be stored.
        const failure = noCodes(said).slice(0, 500);
        return { ...told, failure: findSecrets(said).length || findSecrets(failure).length ? HIDDEN_ERROR : failure };
      }
    }
    return told;
  }

  private async factoryRun(id: string, auth: FlowRunAuthorization): Promise<Record<string, unknown> | null> {
    try {
      const grant = this.reader.readerGrant(auth);
      if (!grant) return null;
      const res = await this.reader.read(auth.sessionId, grant, `/api/v1/runs/${encodeURIComponent(id)}`);
      return res?.status === 200 ? rec(res.body) : null;
    } catch {
      return null;
    }
  }

  private async explain(run: FlowRunRecord, auth: FlowRunAuthorization, p: Product): Promise<FlowRunRecord> {
    const o = run.onboarding;
    const planned = o?.planned;
    if (!o || !planned || o.permission || !run.runId) return run;
    const got = o.report;
    if (run.state === 'succeeded') {
      if (!got?.repo) return run;
      const held = await this.setupPermission(auth, planned.org);
      return held?.kind === 'remove' ? { ...run, onboarding: { ...o, permission: held } } : run;
    }
    if (run.state !== 'failed' || !got) return run;
    if (got.stopped === 'app_cannot_create_repos') {
      const help = await this.setupPermission(auth, planned.org, true);
      return {
        ...run,
        failure: `Flo could not create ${planned.repo}, because her GitHub App${appName(help)} needs Administration (write) on ${help?.org ?? planned.org}. ${help?.kind === 'accept' ? 'Accept the new permission on the installation' : 'Add it on GitHub and accept the change'}, then start Flo again.`,
        onboarding: { ...o, ...(help ? { permission: help } : {}) },
      };
    }
    if (Object.keys(got).length) return run;
    const help = await this.setupPermission(auth, planned.org);
    if (help?.kind === 'add') {
      return {
        ...run,
        failure: `Flo's run ${run.runId} ended without an answer, and her GitHub App${appName(help)} does not have Administration (write), which she needs to create ${planned.repo}. Add it on GitHub, accept the change on ${help.org}, then start Flo again.`,
        onboarding: { ...o, report: { noAnswer: true, stopped: 'app_cannot_create_repos' }, permission: help },
      };
    }
    const words = wordsOf(run.result);
    return {
      ...run,
      failure: words
        ? `Flo's run ${run.runId} ended without an onboarding answer the portal can read, so nothing was recorded for ${p.name}. She said: "${words}" Put that right and start Flo again; each step is safe to repeat.`
        : `Flo's run ${run.runId} ended without an answer, so the portal cannot tell whether she created ${planned.repo}, its board or sdlc.yaml for ${p.name}. Nothing was recorded. Start Flo again; each step is safe to repeat. If it happens again, give this run id to a factory admin.`,
      onboarding: { ...o, report: { noAnswer: true } },
    };
  }
}
