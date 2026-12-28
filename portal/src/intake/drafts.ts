// Draft epics and epic maps Archie publishes after a PRD is submitted.
// Each publish is a numbered revision. This slice stores history; it does not revise, comment, or approve.

import { mkdirSync, readFileSync } from 'node:fs';
import { writeDataFileSync } from '../data-folder-write.ts';
import { join } from 'node:path';
import { parsePrd } from '../grooming/prd.ts';
import { proposeFromPrd, ProposeError, type ProposedEpic } from '../grooming/propose.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { designMapsFromProposal, MapDraftError, type DesignEpicMap, type DesignInitiativeMap } from './maps.ts';
import { parseDataFile } from '../kept-file.ts';

export interface DraftEpic {
  number: number;
  title: string;
  outcome: string;
  markdown: string;
  stories: ProposedEpic['stories'];
}

export interface DraftRevision {
  productId: string;
  revision: number;
  status: 'draft';
  publishedAt: string;
  publishedBy: 'archie';
  sessionId: string;
  actor: string;
  prdTitle: string;
  initiative: DesignInitiativeMap | null;
  epics: DraftEpic[];
  /** `kept`: an approved map from an earlier draft, which is not part of this one's initiative. */
  maps: Array<{ epicNumber: number; file: string; json: DesignEpicMap; kept?: true }>;
  /** The epic map each epic of the initiative map means. Absent on drafts from before it was kept. */
  links?: Record<string, string>;
  /** Who made the draft: Archie in the factory, or the portal's local stand-in when no factory is configured. */
  runner?: 'factory' | 'local-stand-in';
  /** The factory run of Archie that produced this draft. */
  archieRunId?: string;
}

export class DraftError extends Error {
  readonly code: string;
  readonly errors: string[];
  constructor(code: string, errors: string[]) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
  }
}

export class DraftStore {
  private historyByProduct = new Map<string, DraftRevision[]>();
  private readonly dataDir?: string;

  constructor(opts: { dataDir?: string } = {}) {
    this.dataDir = opts.dataDir;
    const path = this.file();
    if (!path) return;
    try {
      const snap = parseDataFile(readFileSync(path, 'utf8'), path) as { drafts?: DraftRevision[] };
      for (const d of snap.drafts ?? []) {
        const list = this.historyByProduct.get(d.productId) ?? [];
        if (!list.some((x) => x.revision === d.revision)) list.push(d);
        list.sort((a, b) => a.revision - b.revision);
        this.historyByProduct.set(d.productId, list);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private file(): string | null {
    return this.dataDir ? join(this.dataDir, 'drafts.json') : null;
  }

  private save(): void {
    const path = this.file();
    if (!path || !this.dataDir) return;
    mkdirSync(this.dataDir, { recursive: true });
    writeDataFileSync(path, JSON.stringify({ drafts: [...this.historyByProduct.values()].flat() }, null, 2));
  }

  publish(opts: {
    productId: string;
    sessionId: string;
    actor: string;
    prd: string;
  }): DraftRevision {
    let prd;
    try {
      prd = parsePrd(opts.prd);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'secret_rejected') throw new DraftError('secret_rejected', ['the PRD looks like it contains a secret']);
      const message = (err as Error).message.replace(/^prd_invalid:\s*/, '');
      throw new DraftError('prd_invalid', [message || 'paste a structured PRD so Archie can draft epics']);
    }
    if (prd.product !== opts.productId) {
      throw new DraftError('prd_invalid', [`PRD product ${prd.product} does not match ${opts.productId}`]);
    }
    let proposal;
    try {
      proposal = proposeFromPrd(opts.prd);
    } catch (err) {
      if (err instanceof ProposeError) throw new DraftError(err.code, [err.message.replace(/^[a-z_]+:\s*/, '')]);
      throw err;
    }
    let designed;
    try {
      designed = designMapsFromProposal(proposal, prd);
    } catch (err) {
      if (err instanceof MapDraftError) throw new DraftError(err.code, err.errors);
      throw err;
    }
    const history = this.historyByProduct.get(opts.productId) ?? [];
    const revision: DraftRevision = {
      productId: opts.productId,
      revision: history.length + 1,
      status: 'draft',
      publishedAt: new Date().toISOString(),
      publishedBy: 'archie',
      runner: 'local-stand-in',
      sessionId: opts.sessionId,
      actor: opts.actor,
      prdTitle: prd.title,
      initiative: designed.initiative,
      epics: proposal.epics.map((epic, i) => ({
        number: epic.number,
        title: epic.title,
        outcome: designed.maps[i]?.epic.outcome ?? epic.title,
        markdown: epic.markdown,
        stories: epic.stories,
      })),
      maps: designed.maps.map((json) => ({
        epicNumber: json.epic.number,
        file: `epic-${json.epic.number}.json`,
        json,
      })),
    };
    try {
      assertNoSecrets(revision);
    } catch (err) {
      throw new DraftError('secret_rejected', [err instanceof Error ? err.message : 'secret_rejected']);
    }
    history.push(revision);
    this.historyByProduct.set(opts.productId, history);
    this.save();
    return revision;
  }

  /** Store the intent map Archie returned from the factory as the next draft revision (docs/archie-intent-map.md). */
  publishFromArchie(opts: {
    productId: string;
    sessionId: string;
    actor: string;
    prdTitle: string;
    runId: string;
    initiative: Record<string, unknown> | null;
    epics: Array<{ epicNumber: number; json: Record<string, unknown> }>;
    links?: Record<string, string>;
    /** Every map the team approved, as approved. They stay with the product whatever the new maps are. */
    approved?: Array<{ epicNumber: number; json: Record<string, unknown> }>;
  }): DraftRevision {
    const history = this.historyByProduct.get(opts.productId) ?? [];
    // Two submits of one PRD at once share one run: its map is published once.
    const published = history.find((d) => d.archieRunId === opts.runId);
    if (published) return structuredClone(published);
    const str = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v.trim() : fallback);
    // The new ones first, and an approved one as it was approved.
    const all = [
      ...opts.epics.map((e) => ({ ...(opts.approved?.find((a) => a.epicNumber === e.epicNumber) ?? e), kept: false })),
      ...(opts.approved ?? []).filter((a) => !opts.epics.some((e) => e.epicNumber === a.epicNumber)).map((a) => ({ ...a, kept: true })),
    ];
    const revision: DraftRevision = {
      productId: opts.productId,
      revision: history.length + 1,
      status: 'draft',
      publishedAt: new Date().toISOString(),
      publishedBy: 'archie',
      runner: 'factory',
      archieRunId: opts.runId,
      sessionId: opts.sessionId,
      actor: opts.actor,
      prdTitle: opts.prdTitle,
      initiative: opts.initiative ? (structuredClone(opts.initiative) as unknown as DesignInitiativeMap) : null,
      ...(opts.links ? { links: opts.links } : {}),
      epics: all.map((e) => {
        const epic = (e.json.epic ?? {}) as Record<string, unknown>;
        return {
          number: e.epicNumber,
          title: str(epic.title, 'Epic ' + e.epicNumber),
          outcome: str(epic.outcome, str(epic.title, 'Epic ' + e.epicNumber)),
          markdown: '',
          stories: [],
        };
      }),
      maps: all.map((e) => ({
        epicNumber: e.epicNumber,
        file: 'epic-' + e.epicNumber + '.json',
        json: structuredClone(e.json) as unknown as DesignEpicMap,
        ...(e.kept ? { kept: true as const } : {}),
      })),
    };
    try {
      assertNoSecrets(revision);
    } catch (err) {
      throw new DraftError('secret_rejected', [err instanceof Error ? err.message : 'secret_rejected']);
    }
    history.push(revision);
    this.historyByProduct.set(opts.productId, history);
    this.save();
    return structuredClone(revision);
  }

  current(productId: string): DraftRevision | null {
    return this.historyByProduct.get(productId)?.at(-1) ?? null;
  }

  history(productId: string): DraftRevision[] {
    return [...(this.historyByProduct.get(productId) ?? [])];
  }

  get(productId: string, revision: number): DraftRevision | null {
    return this.historyByProduct.get(productId)?.find((item) => item.revision === revision) ?? null;
  }
}

export function publicDraft(revision: DraftRevision) {
  return {
    productId: revision.productId,
    revision: revision.revision,
    status: revision.status,
    publishedAt: revision.publishedAt,
    publishedBy: revision.publishedBy,
    sessionId: revision.sessionId,
    actor: revision.actor,
    prdTitle: revision.prdTitle,
    runner: revision.runner ?? 'local-stand-in',
    ...(revision.archieRunId ? { archieRunId: revision.archieRunId } : {}),
    initiative: revision.initiative,
    epics: revision.epics.map((epic) => ({
      number: epic.number,
      title: epic.title,
      outcome: epic.outcome,
      stories: epic.stories.map((story) => ({ ref: story.ref, title: story.title, demo_line: story.demo_line })),
    })),
    maps: revision.maps.map((map) => ({ epicNumber: map.epicNumber, file: map.file, json: map.json })),
  };
}
