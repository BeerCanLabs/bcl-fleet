// Draft epics and epic maps Archie publishes after a PRD is submitted.
// Each publish is a numbered revision. This slice stores history; it does not revise, comment, or approve.

import { parsePrd } from '../grooming/prd.ts';
import { proposeFromPrd, ProposeError, type ProposedEpic } from '../grooming/propose.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { designMapsFromProposal, MapDraftError, type DesignEpicMap, type DesignInitiativeMap } from './maps.ts';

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
  maps: Array<{ epicNumber: number; file: string; json: DesignEpicMap }>;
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
    return revision;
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
