// The way from a person's go to the first story, with everything real but GitHub, the factory and the models: the portal's
// server, the skills' tools, and agents that do only what a tool's answer or a message says. A wake is a message in a queue.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { InMemoryConfigStore } from '../../src/config/store.ts';
import { FactorySignIn } from '../../src/factory-signin.ts';
import { DraftStore } from '../../src/intake/drafts.ts';
import { InMemoryProductRegistry } from '../../src/registry/product.ts';
import { runLimits } from '../../src/fleet/run-watch.ts';
import { createPortal, unconfiguredInspector } from '../../src/server.ts';
import { MemorySessionStore } from '../../src/session.ts';
import { factoryGateway } from '../factory-gateway.ts';
import { factorySignIn, fakeFactory } from './fake-factory.ts';
import { FakeGitHub } from './fake-github.ts';
import { freePort } from './free-port.ts';
import { saveWithProvenRepo } from './proven-repo.ts';
import { wokenWith } from './woken-with.ts';

type Json = Record<string, any>;
export interface Wake { agent: string; message: string; /** The factory's id of a run the portal started. */ runId?: string }
export interface Run extends Wake { rounds: number; tools: string[]; answer: Json; again?: Json }

export const REPO = 'example-org/widget-shop';
export const MAP_ID = 'epic-104';
const PRODUCT = 'widget-shop';
const file = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const ENTRY: Record<string, string> = { 'flow-ops': 'flow_ops', 'plan-ops': 'plan_ops', review: 'review', rules: 'rules', 'onboard-product': 'onboard_product' };
/** What Rev's jurors want to see in the epic, and what they say when it is not there. */
const MEASURED = 'counted each week';
const HOW_OFTEN = 'The success measure does not say how often anybody looks at it.';
const FAST = 'Nine of ten deliveries arrive within 5 seconds';

/** The data a message carries: what the portal writes under it, or the one JSON object in an agent's own message. */
function dataOf(message: string): Json {
  if (message.includes('```json')) {
    const said = wokenWith({ message });
    return { repo: said.event.repo, product_id: said.product.id, map_id: said.map.id, event: said.event.type };
  }
  const said = JSON.parse(message.slice(message.indexOf('{'), message.lastIndexOf('}') + 1)) as Json;
  return { ...said, ...(said.payload ?? {}) };
}

export class ChainWorld {
  readonly github = new FakeGitHub(REPO);
  readonly queue: Wake[] = [];
  readonly runs: Run[] = [];
  /** Every wake an agent sent, also one that was lost. */
  readonly woken: Wake[] = [];
  /** A wake for which this is true never starts a run. */
  lose: (wake: Wake) => boolean = () => false;
  /** What a juror finds in the approved map. */
  mapFinding: Json | null = null;
  /** What each juror finds in the epic, instead of the finding that is fixed once. */
  epicFindings: ((prompt: string) => Json[]) | null = null;
  /** Ask flow_ops_next_step a second time in every run of Flo's, and keep that answer beside the first. */
  twice = false;
  /** What Thanos and Cody do about checks that do not pass, and what they tell Flo. */
  solve: (agent: string, data: Json) => Json = () => ({ checks: 'fixed' });
  /** How long flow_ops_next_step waits for checks. */
  waitSeconds = 60;
  cookie = '';
  /** What the last go was answered. */
  told: Json = {};
  base = '';
  private readonly close: Array<() => void> = [];
  private factory!: Awaited<ReturnType<typeof fakeFactory>>;
  private gateway!: Awaited<ReturnType<typeof factoryGateway>>;
  private helpers = '';
  /** The portal's next run check, when it makes them. */
  private check?: () => void;

  /** `watch`: the portal checks runs, and wakes Flo when work stands still. `hook`: it can wake her. `token`: it can read runs. */
  static async start({ watch = false, hook = watch, token = true }: { watch?: boolean; hook?: boolean; token?: boolean } = {}): Promise<ChainWorld> {
    const w = new ChainWorld();
    await w.github.start();
    w.factory = await fakeFactory({ flowHook: hook });
    w.factory.tokens.add('service');
    w.gateway = await factoryGateway();
    w.close.push(() => w.github.stop(), () => { w.factory.server.closeAllConnections(); w.factory.server.close(); }, w.gateway.close);
    await w.startJurors();
    const map = JSON.parse(file('skills/intent-map/examples/webhook-delivery.json')) as Json;
    delete map.epic.number;
    const drafts = new DraftStore();
    drafts.publishFromArchie({ productId: PRODUCT, sessionId: 's', actor: 'archie', prdTitle: 'Webhooks', runId: 'r', initiative: null, epics: [{ epicNumber: 104, json: map }] });
    const port = await freePort();
    w.base = `http://127.0.0.1:${port}`;
    w.gateway.state.portal = w.base;
    const registry = new InMemoryProductRegistry();
    const app = createPortal({
      registry, drafts, sessions: new MemorySessionStore(), configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'unused', isAdmin: () => false,
      factorySignIn: new FactorySignIn({ factoryUrl: w.factory.url, publicUrl: w.base }), factoryUrl: w.factory.url, agentAssertions: w.gateway.assertions(),
      ...(watch ? { runChecks: {
        intervalMs: 90_000, limits: runLimits(undefined), serviceToken: () => token ? 'service' : undefined,
        clock: { now: () => Date.now() + w.github.ahead * 1000, after: (_ms: number, job: () => void) => { w.check = job; return () => {}; } },
      } } : {}),
    });
    await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
    w.close.push(() => { app.closeAllConnections(); app.close(); });
    w.cookie = await factorySignIn(w.base);
    await saveWithProvenRepo(w.base, w.cookie, registry, { name: 'Widget Shop', repos: [REPO], techLead: 'user:pat.po', pm: 'user:pat.po', team: [{ id: 'user:pat.po', role: 'product_owner' }] });
    const approved = await w.post(`/api/products/${PRODUCT}/maps/${MAP_ID}/approve`, { revision: 1 });
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    return w;
  }

  stop(): void { for (const f of this.close.reverse()) f(); }

  async post(path: string, body: unknown = {}): Promise<{ status: number; body: Json }> {
    const res = await fetch(this.base + path, { method: 'POST', headers: { cookie: this.cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Json };
  }

  /** A person opens the map's page and presses the go. True when it started Flo. */
  async go(): Promise<boolean> {
    // The page asks the factory whether Flo's run has ended.
    await (await fetch(`${this.base}/ui/products/${PRODUCT}/maps/${MAP_ID}`, { headers: { cookie: this.cookie } })).text();
    const before = this.factory.calls.length;
    const res = await this.post(`/api/products/${PRODUCT}/maps/${MAP_ID}/go`);
    this.told = res.body;
    assert.ok(res.status === 200 || res.body.error === 'flow_starting', JSON.stringify(res.body));
    const call = this.factory.calls.slice(before).find((c) => c.method === 'POST' && c.path.endsWith('-flow/wake'));
    if (call) this.queue.push({ agent: 'flow', message: (call.body as Json).input.message, runId: [...this.factory.runs.keys()].at(-1) });
    return Boolean(call);
  }

  /** Time passes, with the portal's run checks. True when one of them woke Flo. */
  async minutes(n: number): Promise<boolean> {
    this.github.ahead += n * 60;
    const before = this.factory.hook.calls.length;
    const check = this.check!;
    this.check = undefined;
    check();
    while (!this.check) await new Promise((r) => setTimeout(r, 5));
    const calls = this.factory.hook.calls.slice(before).filter((c) => c.status === 202);
    for (const { message } of calls) this.queue.push({ agent: 'flow', message, runId: [...this.hook.runs.values()].at(-1) });
    return calls.length > 0;
  }

  /** Flo's webhook on the factory. */
  get hook() { return this.factory.hook; }

  /** Flo's tool tells the portal this step. */
  async step(found: Json): Promise<number> {
    const env = this.gateway.run('acme-flow');
    return (await fetch(`${env.FACTORY_ADDON_FLEET_URL}/api/products/${PRODUCT}/map-steps/${MAP_ID}`, { method: 'POST', headers: { authorization: `Bearer ${env.FACTORY_RUN_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(found) })).status;
  }

  /** The map's page, as the person who is signed in sees it. */
  async page(): Promise<string> { return (await fetch(`${this.base}/ui/products/${PRODUCT}/maps/${MAP_ID}`, { headers: { cookie: this.cookie } })).text(); }

  /** What the factory says of Flo's runs: she ended. */
  private floEnded(): void { for (const run of this.factory.runs.values()) run.state = 'DONE'; }

  /** Runs agents until no wake is left. Cody's work is not part of this, so his wakes only stay in `woken`. */
  async settle(between?: (run: Run) => Promise<void> | void): Promise<void> {
    for (let n = 0; this.queue.length; n++) {
      assert.ok(n < 40, `the agents wake each other without end: ${this.runs.slice(-6).map((r) => `${r.agent} ${r.answer.step ?? r.answer.outcome ?? ''}`).join(', ')}`);
      const run = await this.run(this.queue.shift()!);
      this.runs.push(run);
      if (run.agent === 'flow') this.floEnded();
      await between?.(run);
    }
  }

  private wake(agent: string, message: string): void {
    const wake = { agent, message };
    this.woken.push(wake);
    if (dataOf(message).task !== 'build-story' && !this.lose(wake)) this.queue.push(wake);
  }

  /** The steps Flo was given, in order. */
  steps(): string[] { return this.runs.filter((r) => r.agent === 'flow').map((r) => r.answer.step); }

  wakesOf(agent: string): Json[] { return this.woken.filter((w) => w.agent === agent).map((w) => dataOf(w.message)); }

  // --- the agents ---------------------------------------------------------------------------------------------------

  private async run(wake: Wake): Promise<Run> {
    const run: Run = { ...wake, rounds: 0, tools: [], answer: {} };
    // One round of the model: the tools it calls together.
    const round = async (...calls: Array<[string, string, Json]>): Promise<Json[]> => {
      run.rounds++;
      return Promise.all(calls.map(async ([skill, tool, args]) => { run.tools.push(tool); return this.tool(wake.agent, skill, tool, args, wake.runId); }));
    };
    const data = dataOf(wake.message);
    if (wake.agent === 'flow') await this.flo(run, round, data);
    if (wake.agent === 'archie') await this.archie(run, round, data);
    if (wake.agent === 'rev') await this.rev(run, round, data);
    if (wake.agent === 'thanos' || wake.agent === 'cody') await this.solver(run, round, data);
    run.rounds++; // the last one, in which the agent says what it did
    return run;
  }

  private async flo(run: Run, round: (...calls: Array<[string, string, Json]>) => Promise<Json[]>, data: Json): Promise<void> {
    const [sheet] = await round(['rules', 'rules_sheet', { agent: 'flow', ...(data.event ? { event: data.event } : {}) }], ['flow-ops', 'flow_ops_instructions', {}]);
    if (data.event) assert.match(sheet!.text, /flow_ops_next_step/, 'the rules name the tool to call');
    const ask: Json = Object.fromEntries(['repo', 'product_id', 'map_id', 'epic', 'pr', 'checks', 'needs'].filter((k) => data[k] !== undefined).map((k) => [k, data[k]]));
    [run.answer] = await round(['flow-ops', 'flow_ops_next_step', ask]) as [Json];
    while (run.answer.do === 'again' || run.answer.do === 'call') {
      if (run.answer.do === 'call') {
        const [said] = await round(['onboard-product', run.answer.call.tool, run.answer.call.arguments]);
        assert.equal(said!.ok, true, JSON.stringify(said));
        Object.assign(ask, { checks: said!.checks, needs: said!.needs });
      }
      [run.answer] = await round(['flow-ops', 'flow_ops_next_step', ask]) as [Json];
    }
    assert.equal(run.answer.error, undefined, JSON.stringify(run.answer));
    if (this.twice) run.again = await this.tool('flow', 'flow-ops', 'flow_ops_next_step', ask);
    if (run.answer.do === 'wake') run.rounds++;
    for (const wake of run.answer.wakes ?? []) this.wake(wake.agent, wake.message);
  }

  private async solver(run: Run, round: (...calls: Array<[string, string, Json]>) => Promise<Json[]>, data: Json): Promise<void> {
    const [sheet] = await round(['rules', 'rules_sheet', { agent: run.agent, event: data.type }]);
    assert.match(sheet!.text, /Always wake Flo at the end/, 'the rules say what to do with the event');
    run.answer = this.solve(run.agent, data);
    run.rounds++;
    this.wake('flow', `The checks: ${JSON.stringify({ repo: data.repo, epic: data.epic, product_id: data.product_id, map_id: data.map_id, pr: data.pr, ...run.answer })}`);
  }

  private async rev(run: Run, round: (...calls: Array<[string, string, Json]>) => Promise<Json[]>, data: Json): Promise<void> {
    await round(['rules', 'rules_sheet', { agent: 'rev', event: data.type }], ['review', 'review_instructions', {}]);
    const epic = data.type === 'epic-ready-for-review';
    [run.answer] = await round(epic ? ['review', 'review_run_epic_round', { repo: data.repo, epic: data.issue, product_id: data.product }] : ['review', 'review_run_round', { repo: data.repo, pr: data.pr }]) as [Json];
    assert.ok(run.answer.outcome, JSON.stringify(run.answer));
    run.rounds++;
    this.wake('flow', `Rev reviewed ${epic ? `epic #${data.issue}` : `pull request #${data.pr}`}: ${run.answer.outcome}. ${JSON.stringify({ repo: data.repo, ...(epic ? {} : { pr: data.pr }), outcome: run.answer.outcome, ...data.payload })}`);
  }

  private async archie(run: Run, round: (...calls: Array<[string, string, Json]>) => Promise<Json[]>, data: Json): Promise<void> {
    const [, , map] = await round(['rules', 'rules_sheet', { agent: 'archie' }], ['plan-ops', 'plan_ops_instructions', {}], ['plan-ops', 'plan_ops_read_approved_map', { product_id: data.product_id, map: data.map_id }]);
    assert.ok(map!.text, JSON.stringify(map));
    const read = async (...numbers: number[]) => round(...numbers.map((number): [string, string, Json] => ['plan-ops', 'plan_ops_read_issue', { repo: data.repo, number }]));
    const save = (stories: Json[]) => round(['plan-ops', 'plan_ops_save_stories', { repo: data.repo, epic: data.epic, stories }]);
    if (data.task === 'write-stories') {
      [run.answer] = await save((data.demos as Json[]).map(({ demo, name }) => storyContent(demo, name))) as [Json];
    } else if (data.task === 'fix-stories' || data.task === 'list-stories') {
      const there = await read(...(data.stories as Array<number | Json>).map((s) => (typeof s === 'number' ? s : s.story as number)));
      [run.answer] = await save(there.map((s) => ({ ...storyContent(/^demo: "?([a-z0-9-]+)"?$/m.exec(s.text)![1]!, 'Written again'), ...(data.task === 'fix-stories' ? { replaces_sha256: s.text_sha256 } : {}) }))) as [Json];
    } else {
      const sha = data.epic ? (await read(data.epic))[0]!.text_sha256 as string : undefined;
      const measure = (data.findings ?? []).some((f: Json) => f.finding === HOW_OFTEN) ? `${FAST}, ${MEASURED}.` : `${FAST}.`;
      const content = { title: 'Webhook delivery', success_measure: measure, scope: { in: ['Signed deliveries', 'Retries'], out: ['Other transports'] }, why: 'Missed events are the top support request.' };
      [run.answer] = await round(['plan-ops', 'plan_ops_save_epic', { repo: data.repo, product_id: data.product_id, map: data.map_id, content, ...(sha ? { replaces_sha256: sha } : {}) }]) as [Json];
    }
    // The answer holds the wake that goes on, word for word.
    assert.ok(run.answer.next?.message, JSON.stringify(run.answer));
    run.rounds++;
    this.wake('flow', run.answer.next.message);
  }

  // --- the factory's side of a run ----------------------------------------------------------------------------------

  /** Runs one tool of a skill as this agent, and gives its answer. */
  async tool(agent: string, skill: string, name: string, args: Json, runId = 'run-of-a-wake'): Promise<Json> {
    const env = this.gateway.run(`acme-${agent}`, runId);
    this.github.tokens.set(env.FACTORY_RUN_TOKEN, { login: `acme-${agent}[bot]`, type: 'Bot' });
    const child = spawn('python3', [fileURLToPath(new URL('run-skill-tool.py', import.meta.url)), skill, ENTRY[skill]!, name], {
      env: { PATH: process.env.PATH, ...env, GITHUB_BASE_URL: this.github.url, SDLC_REVIEWER_LOGIN: 'acme-rev[bot]', FACTORY_URL: this.helpers, FACTORY_RUN_ID: 'run-1', SDLC_JUROR_ID: 'acme-juror', CHAIN_CLOCK: String(this.github.ahead), CHAIN_WAIT: String(this.waitSeconds) },
    });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.stdin.end(JSON.stringify(args));
    const code = await new Promise((r) => child.on('close', r));
    assert.equal(code, 0, `${name}: ${err}`);
    assert.ok(out.length < 20_000 || name.endsWith('_instructions') || name === 'rules_sheet', `the factory cuts an answer of ${out.length} characters (${name})`);
    try { return JSON.parse(out) as Json; } catch { return { text: out }; }
  }

  /** Rev's helper runs: each juror answers at once. */
  private async startJurors(): Promise<void> {
    const replies: string[] = [];
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      const answer = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.method === 'POST') {
        if (req.url!.endsWith('/cancel')) return answer(200, {});
        replies.push(JSON.stringify(this.juror(String(JSON.parse(raw).prompt))));
        return answer(201, { runId: `helper-${replies.length - 1}`, state: 'STARTING' });
      }
      const helper = /helper-(\d+)$/.exec(req.url!);
      if (!helper) return answer(200, { subagents: [{ id: 'acme-juror', approvedModels: ['model-a', 'model-b', 'model-c', 'model-d'] }] });
      return answer(200, { runId: helper[0], state: 'DONE', result: { reply: replies[Number(helper[1])] } });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    this.helpers = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    this.close.push(() => { server.closeAllConnections(); server.close(); });
  }

  private juror(prompt: string): Json {
    const list = prompt.split('MERGED LIST')[1];
    if (list) return { votes: [...new Set([...list.matchAll(/"id": ?"([^"]+)"/g)].map((m) => m[1]!))].map((finding_id) => ({ finding_id, vote: 'keep' })) };
    if (!prompt.includes('"section": ""')) return { findings: this.mapFinding ? [this.mapFinding] : [] };
    if (this.epicFindings) return { findings: this.epicFindings(prompt) };
    return { findings: prompt.includes(MEASURED) ? [] : [{ severity: 'blocker', section: 'Success measure', finding: HOW_OFTEN, suggested_fix: 'Say it.' }] };
  }
}

// --- what the scripted Archie writes ----------------------------------------------------------------------------------

const storyContent = (key: string, title: string): Json => ({
  key, title, goal: `As a developer, I can see "${title}" so that no event is lost.`, layer: 'backend', api_contract: { role: 'none' }, size_hours: 3,
  scope: { in: [title], out: ['Everything else'] }, after: [],
  acceptance_criteria: [{ given: 'a registered endpoint', when: 'an event is published', then: 'the log shows 1 delivery with status 200', verify: 'integration' }],
  lenses: { product: 'The demo needs it.', design: 'no user-facing change', architecture: 'One module; rolled back by a flag.', security: 'none', testability: 'Integration test for each criterion.' },
});
