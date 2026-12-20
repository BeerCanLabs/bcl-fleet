import { hashTicketText } from '../../../skills/review/src/ticket.ts';
// Optionality check (process/ux-designer-optional.md).
// Compares a fleet with the live UX Designer against one without it, on the same UI story and screen-changing PR.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, resolveConfig, uxDesignerEnabled, type ProductConfig } from '../config/schema.ts';
import { reviewPlan, type ReviewPlan } from '../config/review-plan.ts';
import { checkStoryMarkdown, parseFrontMatter, type DorResult, type EpicContext } from '../dor/validate.ts';
import { parseEpicMap } from '../epicmap/validate.ts';
import { identitiesFor } from '../github/identities.ts';
import { flowWakeUxDesigner, type FlowWakeResult } from '../uxdesigner/flow.ts';
import { applyUxGrooming, checkUxGrooming, type GroomResult } from '../uxgroom/groom.ts';
import { uxVerdictPlan, type UxVerdictPlan } from '../ux/plan.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
export const UI_STORY_PATH = join(ROOT, 'process/templates/examples/story-new-screen.example.md');
export const TODAY_STORY_PATH = join(ROOT, 'process/templates/examples/story.example.md');
export const SCREEN_FILES = ['portal/src/ui/registration.html'] as const;
const DIFF_BYTES = 2_000;

export interface FleetPathResult {
  ux_designer: boolean;
  live: FlowWakeResult;
  groom: GroomResult;
  ux_grooming_errors: string[];
  dor: DorResult;
  today_story_dor: DorResult;
  review: ReviewPlan;
  verdict: UxVerdictPlan;
  identities: string[];
  model: string | null;
  verdict_policy: string | null;
}

export interface OptionalityCheck {
  demo: 'Fleet without UX Designer unchanged';
  without: FleetPathResult;
  with_live: FleetPathResult;
  grooming_skipped_when_off: boolean;
  verdict_skipped_when_off: boolean;
  today_grooming_unchanged: boolean;
  today_review_unchanged: boolean;
  live_grooming_runs: boolean;
  live_verdict_runs: boolean;
  model_unset: boolean;
  verdict_policy_unset: boolean;
  pass: boolean;
}

function epicContext(): EpicContext {
  const epicMd = readFileSync(join(ROOT, 'process/templates/examples/epic.example.md'), 'utf8');
  const mapYaml = readFileSync(join(ROOT, 'process/templates/examples/epic-map-40.yaml'), 'utf8');
  return {
    epic: parseFrontMatter(epicMd),
    map: parseEpicMap(mapYaml),
    approval: { label: 'epic-map:approved', approved_version: 1 },
    epic_markdown: epicMd,
    review: { outcome: 'pass_to_approval', text_sha256: hashTicketText(epicMd), author: 'rev' },
    // #75: Ready signatures count only from the product team.
  team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }],
  };
}

export function loadUiStory(): string {
  return readFileSync(UI_STORY_PATH, 'utf8');
}

export function loadTodayStory(): string {
  return readFileSync(TODAY_STORY_PATH, 'utf8');
}

/** Run grooming, DoR, Rev's plan, and the UX verdict plan for one fleet config. */
export function runFleetPath(config: ProductConfig, story = loadUiStory(), files: readonly string[] = SCREEN_FILES, root = ROOT): FleetPathResult {
  const ctx = epicContext();
  const live = flowWakeUxDesigner({ config, message: 'Are you live?', root });
  const groom = applyUxGrooming(story, config);
  const header = parseFrontMatter(groom.markdown);
  return {
    ux_designer: uxDesignerEnabled(config),
    live,
    groom,
    ux_grooming_errors: checkUxGrooming(parseFrontMatter(story), config),
    dor: checkStoryMarkdown(groom.markdown, config, ctx),
    today_story_dor: checkStoryMarkdown(loadTodayStory(), config, ctx),
    review: reviewPlan(config, { bytes: DIFF_BYTES, files: [...files] }),
    verdict: uxVerdictPlan({ uxDesignerEnabled: uxDesignerEnabled(config), files }),
    identities: identitiesFor(config.agents.optional, uxDesignerEnabled(config)),
    model: config.fleet.uxDesigner?.model ?? null,
    verdict_policy: config.fleet.uxDesigner?.verdict ?? null,
  };
}

function sameReview(a: ReviewPlan, b: ReviewPlan): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Compare a fleet without the UX Designer against one with the live agent. */
export function compareFleets(root = ROOT): OptionalityCheck {
  const story = loadUiStory();
  const without = runFleetPath(DEFAULTS, story, SCREEN_FILES, root);
  const withLive = runFleetPath(resolveConfig({ fleet: { uxDesigner: {} } }), story, SCREEN_FILES, root);
  const todayReview = reviewPlan(DEFAULTS, { bytes: DIFF_BYTES, files: [...SCREEN_FILES] });

  const grooming_skipped_when_off = without.groom.woke === false && without.live.woke === false;
  const verdict_skipped_when_off = without.verdict.run === false && without.verdict.reason === 'ux-designer-unset';
  const today_grooming_unchanged = without.groom.markdown === story && without.ux_grooming_errors.length === 0;
  const today_review_unchanged = sameReview(without.review, todayReview)
    && sameReview(without.review, withLive.review)
    && without.today_story_dor.ready === true
    && !without.identities.includes('uxDesigner');
  const live_grooming_runs = withLive.live.woke === true && withLive.groom.woke === true && withLive.groom.criteria.length >= 1;
  const live_verdict_runs = withLive.verdict.run === true;
  const model_unset = without.model === null && withLive.model === null;
  const verdict_policy_unset = without.verdict_policy === null && withLive.verdict_policy === null;

  const pass = grooming_skipped_when_off
    && verdict_skipped_when_off
    && today_grooming_unchanged
    && today_review_unchanged
    && live_grooming_runs
    && live_verdict_runs
    && model_unset
    && verdict_policy_unset
    && withLive.identities.includes('uxDesigner');

  return {
    demo: 'Fleet without UX Designer unchanged',
    without,
    with_live: withLive,
    grooming_skipped_when_off,
    verdict_skipped_when_off,
    today_grooming_unchanged,
    today_review_unchanged,
    live_grooming_runs,
    live_verdict_runs,
    model_unset,
    verdict_policy_unset,
    pass,
  };
}
