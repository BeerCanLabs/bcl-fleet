// Start Archie in the factory when a product member submits a PRD, and read Archie's run
// (docs/archie-intent-map.md, gap 11). The portal wakes Archie with the signed-in person's own factory
// authorization. It never drafts the map itself on this path and never stores a token on a record.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IntentMapUpdater } from './intent-map-updater.ts';
import type { Product } from '../registry/product.ts';
import type { FactoryGrant, SessionStore } from '../session.ts';
import type { FlowRunAuthorization } from '../setup/flow-run.ts';
import { companyFromHost } from '../../../fleet/company.ts';
import { COMPANY_SLUG } from '../../../fleet/ids.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { resolveIntentMap, type IntentMapResolution } from '../../../fleet/intent-map-source.ts';
import { ambiguousMessage, pickInstalledAgent } from '../setup/installed-agent.ts';

export type ArchieRunState = 'queued' | 'running' | 'succeeded' | 'failed';

export interface ArchieRunRecord {
  sessionId: string;
  productId: string;
  submittedBy: string;
  runner: 'factory' | 'local-stand-in';
  archieAgentId: string;
  runId: string;
  state: ArchieRunState;
  progress: string;
  failure?: string;
  draftRevision?: number;
  /** The intent map skill sent to Archie: its commit on BeerCanLabs/intent-map and version. */
  intentMap?: { commit: string; version: string; copy: 'vendored' | 'downloaded'; upToDate: boolean };
  submittedAt: string;
  updatedAt: string;
}

export interface ArchieStartResult {
  runId: string;
  state: ArchieRunState;
  progress: string;
  failure?: string;
  /** The intent map skill sent to Archie. */
  intentMap?: { commit: string; version: string; copy: 'vendored' | 'downloaded'; upToDate: boolean };
  /** The Archie agent id the portal used, when it looked it up on the factory agent list. */
  agentId?: string;
}

export type ArchieRunRead =
  | { ok: true; state: string; result?: unknown; error?: string }
  | { ok: false; status?: number };

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

export const ARCHIE_END_FAILED = new Set(['FAILED', 'TIMED_OUT', 'CANCELLED', 'PRE_FLIGHT_MISSING_SECRET']);

/** Archie's agent id on the factory: explicit, else <company>-archie with the installer's company rule. */
export function archieAgentIdFromEnv(env: Record<string, string | undefined>, factoryUrl: string): string {
  const explicit = env.PORTAL_ARCHIE_AGENT_ID?.trim();
  if (explicit) return explicit;
  const company = env.PORTAL_FLEET_COMPANY?.trim();
  if (company && COMPANY_SLUG.test(company)) return `${company}-archie`;
  return `${companyFromHost(new URL(factoryUrl).host)}-archie`;
}

let skillText: string | undefined;
/** The intent map skill's SKILL.md, vendored from BeerCanLabs/intent-map (skills/intent-map). */
export function intentMapSkillText(): string {
  skillText ??= readFileSync(new URL('../../../skills/intent-map/SKILL.md', import.meta.url), 'utf8');
  return skillText;
}

export const INTENT_MAP_REPLY_FORMAT = {
  instruction: 'End your final reply with one fenced json block holding the intent map. Use an epic map (epic-map-v3) for one epic, or an initiative map (initiative-map-v1) plus one epic map per epic. Each initiative epic names its epic map in epic_map. Do not approve the map.',
  shape: { intentMap: { initiative: 'initiative-map-v1 JSON, or null for one epic', epics: ['epic-map-v3 JSON'] } },
};

export interface RevisionRequest {
  product: Product;
  mapId: string;
  revision: number;
  map: unknown;
  comments: Array<{ author: string; target: { kind: string; id: string }; text: string }>;
  authorization: FlowRunAuthorization;
}

/** The factory accepts a wake body of up to 256 KiB (MAX_BODY, factory packages/control-plane/src/app.ts). */
export const FACTORY_WAKE_BODY_LIMIT = 256 * 1024;
/** Room kept under the limit for JSON the factory or a proxy may add. */
const WAKE_BODY_MARGIN = 8 * 1024;

/** The folders whose files are sent as text in skill.files. */
const SKILL_FILE_GROUPS = [['references'], ['cli']];
/** The folders cli/map.py runs; sent unchanged, compressed, in skill.filesArchive. */
const SKILL_RUNTIME_DIRS = ['core', 'render', 'schemas'];

function textFilesUnder(dir: string, root: string, out: Record<string, string>): void {
  for (const name of readdirSync(dir).sort()) {
    if (name === '__pycache__' || name === '.DS_Store' || name.endsWith('.pyc')) continue;
    const f = join(dir, name);
    if (statSync(f).isDirectory()) textFilesUnder(f, root, out);
    else out[relative(root, f).split('\\').join('/')] = readFileSync(f, 'utf8');
  }
}

/** The skill's references and CLI, unchanged, from one copy of the skill, as groups left out from the end. */
export function intentMapSkillFiles(dir: string): Array<Record<string, string>> {
  return SKILL_FILE_GROUPS.map((group) => {
    const out: Record<string, string> = {};
    for (const g of group) {
      try { textFilesUnder(join(dir, g), dir, out); } catch { /* a copy without this folder sends what it has */ }
    }
    return out;
  });
}

export interface IntentMapFilesArchive {
  format: 'json-map-gzip-base64';
  paths: string[];
  /** SHA-256, hex, of the JSON object (path to text) before gzip. */
  sha256: string;
  /** base64 of the gzip of that JSON object. */
  data: string;
}

/**
 * The files cli/map.py runs (core/, render/, schemas/), unchanged, compressed so they fit the factory's wake body
 * with SKILL.md (docs/archie-intent-map.md, section 1). Undefined when the copy has none of them.
 */
export function intentMapFilesArchive(dir: string): { archive: IntentMapFilesArchive; paths: string[] } | undefined {
  const files: Record<string, string> = {};
  for (const g of SKILL_RUNTIME_DIRS) {
    try { textFilesUnder(join(dir, g), dir, files); } catch { /* a copy without this folder sends what it has */ }
  }
  const paths = Object.keys(files).sort();
  if (!paths.length) return undefined;
  const sorted: Record<string, string> = {};
  for (const k of paths) sorted[k] = files[k]!;
  const raw = Buffer.from(JSON.stringify(sorted), 'utf8');
  return {
    archive: {
      format: 'json-map-gzip-base64', paths, sha256: createHash('sha256').update(raw).digest('hex'),
      data: gzipSync(raw, { level: 9 }).toString('base64'),
    },
    paths,
  };
}

export const FILES_ARCHIVE_INSTRUCTION =
  ' The files cli/map.py runs (core/, render/ and schemas/) are in skill.filesArchive, unchanged and compressed:' +
  ' skill.filesArchive.data is the base64 of the gzip of a JSON object mapping each path to that file text.' +
  ' Before using the skill, make a folder, write skill.instructions to SKILL.md and each entry of skill.files to its path there,' +
  ' save skill.filesArchive to filesArchive.json there, and in that folder run: python3 -c \'import base64, gzip, json, os;' +
  ' a = json.load(open("filesArchive.json"));' +
  ' [ (os.makedirs(os.path.dirname(p) or ".", exist_ok=True), open(p, "w", encoding="utf-8").write(t))' +
  ' for p, t in json.loads(gzip.decompress(base64.b64decode(a["data"]))).items() ]\'.' +
  ' Then python3 cli/map.py can classify, derive, validate, convert and render maps.';

export const WAKE_TOO_LARGE =
  'The PRD and the intent map skill are too large to send to Archie: the factory accepts at most 256 KiB.';

export interface FactoryArchieOptions {
  factoryUrl: string;
  archieAgentId: string;
  sessions: SessionStore;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Look up the installed Archie on the factory agent list when no id or company was set. Default true. */
  findInstalled?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Resolves the intent map skill sent to Archie; defaults to the latest BeerCanLabs/intent-map main. */
  resolveIntentMap?: () => Promise<IntentMapResolution>;
  /** The portal's background updater; its latest check is used when the lookup for this run fails. */
  intentMapUpdater?: IntentMapUpdater;
}

export class FactoryArchieRunner {
  readonly kind = 'factory';
  readonly archieAgentId: string;
  private readonly apiOrigin: string;
  private readonly o: FactoryArchieOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly findInstalled: boolean;
  /** The intent map SKILL.md resolved for the current wake, its commit and its folder. */
  private skillText?: string;
  private skillCommit?: string;
  private skillDir?: string;
  private skillInfo?: ArchieStartResult['intentMap'];
  /** Intent map resolution; defaults to the latest BeerCanLabs/intent-map main (fleet/intent-map-source.ts). */
  private readonly resolveSkill: () => Promise<IntentMapResolution>;

  constructor(opts: FactoryArchieOptions) {
    this.o = opts;
    this.findInstalled = opts.findInstalled ?? true;
    this.resolveSkill = opts.resolveIntentMap ?? (() => resolveIntentMap({ env: opts.env ?? process.env }));
    this.archieAgentId = opts.archieAgentId;
    this.apiOrigin = new URL(opts.factoryUrl).origin;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.now = opts.now ?? Date.now;
  }

  private async refresh(sessionId: string, grant: FactoryGrant): Promise<FactoryGrant | null> {
    if (!grant.refreshToken) return null;
    try {
      const res = await this.fetchImpl(grant.tokenEndpoint, {
        method: 'POST',
        redirect: 'manual', // never follow a redirect with a refresh token
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: grant.refreshToken,
          client_id: grant.clientId,
          resource: grant.resource,
        }).toString(),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000),
      });
      const b = rec(await res.json().catch(() => null));
      if (res.status !== 200 || typeof b.access_token !== 'string') return null;
      const next: FactoryGrant = {
        ...grant,
        accessToken: b.access_token,
        ...(typeof b.refresh_token === 'string' ? { refreshToken: b.refresh_token } : {}),
        ...(typeof b.expires_in === 'number' ? { expiresAt: this.now() + b.expires_in * 1000 } : {}),
      };
      const s = this.o.sessions.get(sessionId);
      if (s) s.factoryGrant = next;
      return next;
    } catch {
      return null;
    }
  }

  private async call(sessionId: string, grant: FactoryGrant, method: string, path: string, body?: unknown):
    Promise<{ status: number; body: unknown } | null> {
    let g = grant;
    if (g.expiresAt && g.expiresAt <= this.now() + 5_000) g = (await this.refresh(sessionId, g)) ?? g;
    const send = async (token: string) => this.fetchImpl(this.apiOrigin + path, {
      method,
      headers: { authorization: 'Bearer ' + token, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(this.o.timeoutMs ?? 15_000),
    });
    try {
      let res = await send(g.accessToken);
      if (res.status === 401 && g.refreshToken) {
        const next = await this.refresh(sessionId, g);
        if (next) res = await send(next.accessToken);
      }
      const text = await res.text();
      let parsed: unknown = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* not json */ }
      return { status: res.status, body: parsed };
    } catch {
      return null;
    }
  }

  /** The wake input handed to Archie for a submitted PRD. */
  input(product: Product, prd: string, submittedBy: string): Record<string, unknown> {
    return {
      event: { type: 'prd-submitted', product: product.productId },
      source: 'product-portal',
      submittedBy,
      product: {
        id: product.productId,
        name: product.name,
        ...(product.kind ? { kind: product.kind } : {}),
        ...(product.purpose ? { purpose: product.purpose } : {}),
        repos: product.repos ?? [],
        ...(product.board ? { board: product.board } : {}),
      },
      prd,
      skill: { id: 'intent-map', source: 'BeerCanLabs/intent-map', ...(this.skillCommit ? { commit: this.skillCommit } : {}), instructions: this.skillText ?? intentMapSkillText() },
      reply: INTENT_MAP_REPLY_FORMAT,
      message: `${submittedBy} gave you this PRD for ${product.name} in the Product Portal. ` +
        'Turn it into an intent map using the intent map skill, and return the intent map data in your final reply as the reply format says.',
    };
  }

  async start(opts: { product: Product; prd: string; authorization: FlowRunAuthorization }): Promise<ArchieStartResult> {
    return this.wake(opts.authorization, this.input(opts.product, opts.prd, opts.authorization.principal), 'submit the PRD again');
  }

  /**
   * Start Archie in the factory to revise an epic map from the team's comments (docs/archie-intent-map.md,
   * section 6), the same way a submitted PRD starts Archie.
   */
  async startRevision(opts: RevisionRequest): Promise<ArchieStartResult> {
    return this.wake(opts.authorization, this.revisionInput(opts), 'send the comments again');
  }

  /** The wake input handed to Archie when the team sends comments on an epic map. */
  revisionInput(opts: RevisionRequest): Record<string, unknown> {
    const product = opts.product;
    const sentBy = opts.authorization.principal;
    return {
      event: { type: 'map-comments-sent', product: product.productId, map: opts.mapId, revision: opts.revision },
      source: 'product-portal',
      submittedBy: sentBy,
      product: {
        id: product.productId,
        name: product.name,
        ...(product.kind ? { kind: product.kind } : {}),
        ...(product.purpose ? { purpose: product.purpose } : {}),
        repos: product.repos ?? [],
        ...(product.board ? { board: product.board } : {}),
      },
      map: { id: opts.mapId, revision: opts.revision, data: opts.map },
      comments: opts.comments.map((c) => ({ author: c.author, target: { kind: c.target.kind, id: c.target.id }, text: c.text })),
      skill: { id: 'intent-map', source: 'BeerCanLabs/intent-map', ...(this.skillCommit ? { commit: this.skillCommit } : {}), instructions: this.skillText ?? intentMapSkillText() },
      reply: {
        ...INTENT_MAP_REPLY_FORMAT,
        instruction: 'Return the revised epic map. ' + INTENT_MAP_REPLY_FORMAT.instruction,
      },
      message: `${sentBy} sent you the team's comments on epic map ${opts.mapId} (revision ${opts.revision}) for ${product.name} in the Product Portal. ` +
        'Revise this epic map from the comments using the intent map skill and its revision loop: patch only what the comments change, ' +
        'keep every untouched slice, demo and id, and bump the map version. Return the revised map in your final reply as the reply format says.',
    };
  }

  /** Resolves the intent map skill for this wake: the latest main, else the background check's copy, else the vendored copy. */
  private async resolveForWake(): Promise<void> {
    let resolved: IntentMapResolution | undefined;
    try {
      resolved = await this.resolveSkill();
    } catch {
      resolved = undefined;
    }
    if (!resolved) {
      try { resolved = this.o.intentMapUpdater?.latest(); } catch { resolved = undefined; }
    }
    try {
      if (!resolved) throw new Error('no resolution');
      this.skillText = readFileSync(join(resolved.copy.dir, 'SKILL.md'), 'utf8');
      this.skillCommit = resolved.copy.commit;
      this.skillDir = resolved.copy.dir;
      this.skillInfo = { commit: resolved.copy.commit, version: resolved.copy.version, copy: resolved.copy.origin, upToDate: resolved.upToDate };
    } catch {
      this.skillText = undefined;
      this.skillCommit = undefined;
      this.skillDir = undefined;
      this.skillInfo = { commit: 'vendored', version: 'unknown', copy: 'vendored', upToDate: false };
    }
  }

  /**
   * Adds the skill's references and CLI to input.skill.files, and the files the CLI runs to input.skill.filesArchive,
   * all unchanged. While the wake body would be over the factory's limit, leaves parts out in this order: the archive,
   * cli/, references/. Names every file left out in skill.filesOmitted. Returns false when even SKILL.md and the PRD
   * do not fit.
   */
  private fitSkillFiles(input: Record<string, unknown>): boolean {
    const skill = input.skill as Record<string, unknown>;
    const baseMessage = String(input.message ?? '');
    const dir = this.skillDir ?? fileURLToPath(new URL('../../../skills/intent-map/', import.meta.url));
    let groups: Array<Record<string, string>> = [];
    try { groups = intentMapSkillFiles(dir); } catch { groups = []; }
    let runtime: { archive: IntentMapFilesArchive; paths: string[] } | undefined;
    try { runtime = intentMapFilesArchive(dir); } catch { runtime = undefined; }
    const limit = FACTORY_WAKE_BODY_LIMIT - WAKE_BODY_MARGIN;
    const size = () => Buffer.byteLength(JSON.stringify({ input }), 'utf8');
    // level 3: archive, references and cli; 2: references and cli; 1: references; 0: SKILL.md only.
    for (let level = 3; level >= 0; level--) {
      const keepGroups = level >= 2 ? 2 : level;
      const files = Object.assign({}, ...groups.slice(0, keepGroups)) as Record<string, string>;
      const omitted = groups.slice(keepGroups).flatMap((g) => Object.keys(g));
      skill.files = files;
      const withArchive = level === 3 && runtime !== undefined;
      if (withArchive) skill.filesArchive = runtime!.archive;
      else {
        delete skill.filesArchive;
        if (runtime) omitted.push(...runtime.paths);
      }
      if (omitted.length) skill.filesOmitted = omitted.sort();
      else delete skill.filesOmitted;
      input.message = baseMessage + (withArchive ? FILES_ARCHIVE_INSTRUCTION : '');
      if (size() <= limit) return true;
    }
    return size() <= FACTORY_WAKE_BODY_LIMIT;
  }

  private async wake(authorization: FlowRunAuthorization, input: Record<string, unknown>, again: string): Promise<ArchieStartResult> {
    const used = { id: '' };
    const result = await this.wakeInner(authorization, input, again, used);
    const withId = used.id && !result.agentId ? { ...result, agentId: used.id } : result;
    return this.skillInfo && !withId.intentMap ? { ...withId, intentMap: this.skillInfo } : withId;
  }

  private async wakeInner(auth: FlowRunAuthorization, input: Record<string, unknown>, again: string, used: { id: string }): Promise<ArchieStartResult> {
    let archie = this.archieAgentId;
    const failed = (progress: string, failure: string, runId = ''): ArchieStartResult =>
      ({ runId, state: 'failed', progress, failure });
    await this.resolveForWake();
    if (input.skill && typeof input.skill === 'object') {
      const skill = input.skill as Record<string, unknown>;
      if (this.skillCommit) skill.commit = this.skillCommit;
      skill.instructions = this.skillText ?? intentMapSkillText();
    }
    const fits = this.fitSkillFiles(input);
    assertNoSecrets({ ...input, skill: undefined });
    if (!fits) return failed('Archie was not started.', WAKE_TOO_LARGE);
    let grant = auth.sessionId ? this.o.sessions.get(auth.sessionId)?.factoryGrant : undefined;
    if (!grant) {
      return failed('Archie was not started.',
        `The portal has no factory authorization for you. Sign in with the Agent Factory, then ${again}.`);
    }
    if (this.findInstalled && auth.sessionId) {
      const list = await this.call(auth.sessionId, grant, 'GET', '/api/v1/registry/agents');
      const pick = pickInstalledAgent('archie', archie, list);
      if (pick.kind === 'ambiguous') {
        return failed('Archie was not started.', ambiguousMessage('archie', archie, pick.candidates));
      }
      archie = pick.id;
      used.id = archie;
      // The list read may have refreshed an expired token; use the grant as it is now.
      grant = this.o.sessions.get(auth.sessionId)?.factoryGrant ?? grant;
    }
    const res = await this.call(auth.sessionId, grant, 'POST', `/api/v1/agents/${encodeURIComponent(archie)}/wake`, { input });
    if (!res) {
      return failed('Archie was not started.',
        `The factory could not be reached, so Archie was not started. ${again[0]!.toUpperCase() + again.slice(1)} when it is back.`);
    }
    const b = rec(res.body);
    if (res.status === 200 || res.status === 202) {
      const runId = typeof b.runId === 'string' ? b.runId : '';
      if (!runId) return failed('Archie was not started.', 'The factory accepted the start but returned no run id.');
      const state = String(b.state ?? '');
      if (ARCHIE_END_FAILED.has(state)) {
        const err = typeof b.error === 'string' && b.error ? ` ${b.error}` : '';
        return failed(`Archie's run ${runId} in the factory ended ${state}.`, `Archie's run ${runId} in the factory ended ${state}.${err}`, runId);
      }
      return state === 'QUEUED'
        ? { runId, state: 'queued', progress: `Archie is queued in the factory (run ${runId}).` }
        : { runId, state: 'running', progress: `Archie started in the factory (run ${runId}).` };
    }
    if (res.status === 412 && typeof b.runId === 'string') {
      return failed('Archie could not start.', 'Archie cannot start: a required secret is not bound on the factory.', b.runId);
    }
    const reasons: Record<number, string> = {
      401: `Your factory sign-in has expired. Sign in again, then ${again}.`,
      403: `The factory refused: you are not allowed to start Archie (${archie}).`,
      404: `Archie (${archie}) is not installed on the factory.`,
      409: `Archie (${archie}) is paused or isolated on the factory.`,
      402: "The factory refused: Archie's budget is exceeded.",
      412: 'Archie cannot start: a required secret is not bound on the factory.',
    };
    return failed('Archie could not start.', reasons[res.status] ?? `The factory could not start Archie (HTTP ${res.status}).`);
  }

  /** Read a run with the reader's factory authorization. ok false when it cannot be read. */
  async readRun(runId: string, auth: FlowRunAuthorization): Promise<ArchieRunRead> {
    const grant = auth.sessionId ? this.o.sessions.get(auth.sessionId)?.factoryGrant : undefined;
    if (!grant || !runId) return { ok: false };
    const res = await this.call(auth.sessionId, grant, 'GET', `/api/v1/runs/${encodeURIComponent(runId)}`);
    if (!res) return { ok: false };
    if (res.status !== 200) return { ok: false, status: res.status };
    const b = rec(res.body);
    return {
      ok: true,
      state: String(b.state ?? ''),
      ...(b.result !== undefined ? { result: b.result } : {}),
      ...(typeof b.error === 'string' ? { error: b.error } : {}),
    };
  }
}
