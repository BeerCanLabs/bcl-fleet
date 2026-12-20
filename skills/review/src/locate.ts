import type { HelperEnded, RoundRecord } from './types.ts';

/** A helper wake finds its pull request from the event pointer and confirms it against the round record. */
export function locateRound(event: HelperEnded, records: RoundRecord[]): { record: RoundRecord | null; reposRead: string[] } {
  if (!event.repo || !event.pr) return { record: null, reposRead: [] };
  const reposRead = [event.repo];
  const record = records.find((r) => r.repo === event.repo && r.pr === event.pr) ?? null;
  if (!record) return { record: null, reposRead };
  if (event.head_sha && event.head_sha !== record.head_sha) return { record: null, reposRead };
  if (event.helper_run && !record.pass1_runs.includes(event.helper_run) && !record.pass2_runs.includes(event.helper_run)) {
    return { record: null, reposRead };
  }
  return { record, reposRead };
}
