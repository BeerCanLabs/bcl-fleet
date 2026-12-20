/**
 * Deterministic sandbox for the epic two-pass demo.
 * An epic that passes its readiness check is reviewed by three jurors, sent back once
 * with surviving findings, then passed on to the team for approval.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkStory, parseFrontMatter, type EpicContext } from '../../../portal/src/dor/validate.ts';
import { parseEpicMap } from '../../../portal/src/epicmap/validate.ts';
import { DEFAULT_REVIEW_CONFIG } from './sandbox.ts';
import { emptyEpicFlow, handleEpicReview, type EpicFlowState } from './epic-flow.ts';
import type { EpicJurorRuntime, EpicReviewTask, EpicVoteTask } from './epic-round.ts';
import { hashTicketText } from './ticket.ts';
import type { Finding } from './types.ts';

const epicExample = readFileSync(fileURLToPath(new URL('../../../process/templates/examples/epic.example.md', import.meta.url)), 'utf8');
const mapYaml = readFileSync(fileURLToPath(new URL('../../../process/templates/examples/epic-map-40.yaml', import.meta.url)), 'utf8');

const PLANTED: Finding = {
  id: 'planted',
  severity: 'bug',
  file: 'Success measure',
  line: 1,
  section: 'Success measure',
  finding: 'success measure is not observable: "customers are happier" names nothing a person can check',
  suggested_fix: 'Order-status support tickets fall by a third in the month after release (support dashboard).',
};

export function plantedEpic(): string {
  return epicExample.replace(
    'success_measure: Order-status support tickets fall by a third in the month after release (support dashboard).',
    'success_measure: customers are happier',
  ).replace(
    '**Success measure:** Order-status support tickets fall by a third in the month after release (support dashboard).',
    '**Success measure:** customers are happier',
  );
}

export function fixedEpic(): string {
  return epicExample;
}

export function epicSandboxRuntime(opts: { empty?: boolean } = {}): EpicJurorRuntime & { reviewCalls: string[]; voteCalls: string[] } {
  const reviewCalls: string[] = [];
  const voteCalls: string[] = [];
  return {
    models: ['model-a', 'model-b', 'model-c', 'model-d'],
    reviewCalls,
    voteCalls,
    async review(task: EpicReviewTask) {
      reviewCalls.push(task.juror);
      if (opts.empty) return { findings: [] };
      if (task.round === 1) {
        if (task.juror === 'juror-3') return { findings: [] };
        return { findings: [{ ...PLANTED, id: `${task.juror}-1` }] };
      }
      const kept = task.previous_kept[0];
      if (kept && !task.epic_text.includes('customers are happier')) return { findings: [] };
      if (kept) return { findings: [{ ...PLANTED, id: `${task.juror}-kept` }] };
      return { findings: [] };
    },
    async vote(task: EpicVoteTask) {
      voteCalls.push(task.voter);
      return {
        votes: task.merged.map((m: { id: string }) => ({ finding_id: m.id, vote: task.voter === 'voter-3' ? 'drop' : 'keep' })),
      };
    },
  };
}

export function readinessForReview(epicMarkdown: string): { ready: boolean; errors: string[] } {
  const header = parseFrontMatter(epicMarkdown);
  const ctx: EpicContext = {
    map: parseEpicMap(mapYaml),
    approval: { label: 'epic-map:proposed', approved_version: null },
    // #75: Ready signatures count only from the product team.
    team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }],
  };
  const result = checkStory(header, undefined, ctx);
  const errors = result.errors.filter((e) => !e.includes('epic map is not approved') && !e.includes('clean review'));
  return { ready: errors.length === 0, errors };
}

export async function runEpicSandboxDemo(): Promise<{
  ready: boolean;
  sendBack: EpicFlowState;
  sendBackAction: string;
  clean: EpicFlowState;
  cleanAction: string;
  storyBefore: boolean;
  storyAfter: boolean;
}> {
  const planted = plantedEpic();
  const ready = readinessForReview(planted);
  let state = emptyEpicFlow(40);
  const first = await handleEpicReview(state, {
    repo: 'sandbox/epic',
    epic: 40,
    epic_text: planted,
    map_text: mapYaml,
    ready_for_review: ready.ready,
    readiness_errors: ready.errors,
    config: DEFAULT_REVIEW_CONFIG,
    config_version: 1,
  }, epicSandboxRuntime());

  const storyHeader = parseFrontMatter(readFileSync(fileURLToPath(new URL('../../../process/templates/examples/story.example.md', import.meta.url)), 'utf8'));
  const storyBefore = checkStory(storyHeader, undefined, {
    epic: parseFrontMatter(planted),
    epic_markdown: planted,
    map: parseEpicMap(mapYaml),
    approval: { label: 'epic-map:approved', approved_version: 1 },
    // #75: Ready signatures count only from the product team.
    team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }],
    review: first.state.last_result ? {
      outcome: first.state.last_result.review.outcome,
      text_sha256: first.state.last_result.review.text_sha256,
      author: 'rev',
    } : undefined,
  }).ready;

  const fixed = fixedEpic();
  const second = await handleEpicReview(first.state, {
    repo: 'sandbox/epic',
    epic: 40,
    epic_text: fixed,
    map_text: mapYaml,
    ready_for_review: readinessForReview(fixed).ready,
    config: DEFAULT_REVIEW_CONFIG,
    config_version: 1,
  }, epicSandboxRuntime());

  const storyAfter = checkStory(storyHeader, undefined, {
    epic: parseFrontMatter(fixed),
    epic_markdown: fixed,
    map: parseEpicMap(mapYaml),
    approval: { label: 'epic-map:approved', approved_version: 1 },
    // #75: Ready signatures count only from the product team.
    team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }],
    review: second.state.last_result ? {
      outcome: second.state.last_result.review.outcome,
      text_sha256: hashTicketText(fixed),
      author: 'rev',
    } : undefined,
  }).ready;

  return {
    ready: ready.ready,
    sendBack: first.state,
    sendBackAction: first.decision.action,
    clean: second.state,
    cleanAction: second.decision.action,
    storyBefore,
    storyAfter,
  };
}

const isMain = process.argv[1]?.endsWith('epic-sandbox.ts');
if (isMain) {
  const demo = await runEpicSandboxDemo();
  console.log(`readiness for review: ${demo.ready ? 'passed' : 'failed'}`);
  console.log(`round 1: ${demo.sendBackAction}`);
  console.log(demo.sendBack.last_result?.report ?? '');
  console.log('\n---\n');
  console.log(`round 2: ${demo.cleanAction}`);
  console.log(demo.clean.last_result?.report ?? '');
  console.log('\n---\n');
  console.log(`story Ready before clean epic review: ${demo.storyBefore}`);
  console.log(`story Ready after clean epic review and map approval: ${demo.storyAfter}`);
}
