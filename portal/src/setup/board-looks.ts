// When Flo looks again at her pull request with sdlc.yaml that waits for a person or for its checks (docs/guided-setup.md, "The
// board of an existing product"). Only she can see a repo's files, so the portal wakes her for each look, by her webhook.

import type { BoardPull } from '../registry/product.ts';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** After the pull request was first seen: 5, 15, 30 and 60 minutes, then hourly for a day, then daily for a week. One that a person closed: only daily for a week. */
export const LOOKS: readonly number[] = [
  ...[5, 15, 30, 60].map((m) => m * MINUTE),
  ...Array.from({ length: 24 }, (_, i) => HOUR + (i + 1) * HOUR),
  ...Array.from({ length: 7 }, (_, i) => HOUR + DAY + (i + 1) * DAY),
];

const DAILY: readonly number[] = Array.from({ length: 7 }, (_, i) => (i + 1) * DAY);
const looksOf = (pull: BoardPull): readonly number[] => (pull.closed ? DAILY : LOOKS);

/** When she looks next, or undefined when that is over. */
export function nextLook(pull: BoardPull): number | undefined {
  const after = looksOf(pull)[pull.looks];
  return after === undefined ? undefined : Date.parse(pull.since) + after;
}

/** The look that is due now: how many are behind her with it. Looks that were missed are one. Undefined when none is due. */
export function dueLook(pull: BoardPull, now: number): number | undefined {
  const behind = looksOf(pull).filter((after) => Date.parse(pull.since) + after <= now).length;
  return behind > pull.looks ? behind : undefined;
}

/** What is known about her next look. `off`: the portal cannot wake her here. No `at`: the looks are over. */
export interface BoardLook { off?: true; at?: number; now?: number }

export function nextLookText(pull: BoardPull, look: BoardLook): string {
  const trouble = pull.trouble ? ` She could not be woken for the last look: ${pull.trouble}.` : '';
  if (look.off) return 'Here the portal cannot wake Flo by itself, so she looks again only when somebody presses "Look now". A fleet admin changes that in fleet setup.';
  if (look.at === undefined) return `Flo looked for a week and does not look again by herself. Press "Look now" when ${pull.removed ? 'the file is there' : 'it is merged'}.${trouble}`;
  const when = look.at <= (look.now ?? 0) ? 'in the next minutes' : `on ${new Date(look.at).toISOString().slice(0, 16).replace('T', ' at ')} UTC`;
  return `Flo looks again ${when} and goes on by herself when ${pull.removed ? 'the file is there' : 'it is merged'}. "Look now" makes her look at once.${trouble}`;
}

/** What Flo does in the repo of a product that was there before. Said wherever such a product is connected or she is started, because that is the yes for it. */
export const boardConsent = (repo: string): string =>
  `If ${repo} has no sdlc.yaml, Flo creates a board for the product and adds that one file to it: she opens a pull request and merges it when the repo's own rules let her. An sdlc.yaml that is there stays as it is.`;
