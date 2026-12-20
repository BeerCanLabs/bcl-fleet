// Usage:
//   node portal/src/uxoptional/cli.ts demo
// Compares a fleet with the live UX Designer against one without it.
// Exit 0 when the fleet without the role grooms and reviews a UI story as it does today,
// and the grooming path and the verdict path are skipped.

import { compareFleets } from './check.ts';

const cmd = process.argv[2];
if (cmd !== 'demo') {
  console.error('usage: node src/uxoptional/cli.ts demo');
  process.exit(2);
}

const result = compareFleets();
console.log(JSON.stringify({
  demo: result.demo,
  pass: result.pass,
  grooming_skipped_when_off: result.grooming_skipped_when_off,
  verdict_skipped_when_off: result.verdict_skipped_when_off,
  today_grooming_unchanged: result.today_grooming_unchanged,
  today_review_unchanged: result.today_review_unchanged,
  live_grooming_runs: result.live_grooming_runs,
  live_verdict_runs: result.live_verdict_runs,
  model_unset: result.model_unset,
  verdict_policy_unset: result.verdict_policy_unset,
  without: {
    ux_designer: result.without.ux_designer,
    live_woke: result.without.live.woke,
    live_skipped: result.without.live.skipped,
    groom_woke: result.without.groom.woke,
    groom_skipped: result.without.groom.skipped,
    story_unchanged: result.today_grooming_unchanged,
    ux_grooming_errors: result.without.ux_grooming_errors,
    today_story_ready: result.without.today_story_dor.ready,
    review: result.without.review,
    verdict: result.without.verdict,
    identities: result.without.identities,
    model: result.without.model,
    verdict_policy: result.without.verdict_policy,
  },
  with_live: {
    ux_designer: result.with_live.ux_designer,
    live_woke: result.with_live.live.woke,
    live_skill: result.with_live.live.skill,
    groom_woke: result.with_live.groom.woke,
    groom_criteria: result.with_live.groom.criteria.map((c) => c.id),
    mockup_request: result.with_live.groom.mockup_request,
    review: result.with_live.review,
    verdict: result.with_live.verdict,
    identities: result.with_live.identities,
    model: result.with_live.model,
    verdict_policy: result.with_live.verdict_policy,
  },
}, null, 2));
process.exit(result.pass ? 0 : 1);
