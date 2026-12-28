/** DETERMINISTIC or INTERACTIVE, by the same rules as skills/intent-map/core/classify.py. */

const HARNESS = new Set(['api', 'config']);
const KNOWN = new Set(['api', 'config', 'ui', 'display', 'badge', 'console', 'message']);

// \b in Python treats every letter as part of a word; JavaScript's does not, so it is spelled out.
const WORD = '[\\p{L}\\p{N}_]';
const EYES_TEXT = new RegExp([
  'status badge', '\\bbadge\\b', '\\brendered\\b', 'refusal message',
  '\\bconsole\\s+(?:display|output|view|screen|ui|switcher)\\b', '\\bbrowser\\s+console\\b',
  '\\bopen\\s+the\\b[^\\n]{0,40}\\b(?:console|page|app|ui|screen|view|dashboard|browser|portal)\\b',
  '\\b(?:is|are)\\s+shown\\b', '\\bdisplayed\\s+(?:on|in)\\b', '\\bvisible\\s+(?:on|in)\\b',
  '\\bon screen\\b', '\\bclick\\b', '\\bbutton\\b', '\\bform\\b', 'human eyes', '\\bfor a person\\b', '\\ba person\\b',
].join('|').replaceAll('\\b', `(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`), 'iu');

export const INTERACTIVE_RULES = {
  human: 'A human-driven action is INTERACTIVE.',
  eyes: 'Any step whose input or output is meant for human eyes is INTERACTIVE.',
  gray: 'Any gray area between DETERMINISTIC and INTERACTIVE is INTERACTIVE.',
  harness: 'An action a harness runs end to end through an API or configuration is DETERMINISTIC.',
};

export function classifyAction(action: Record<string, unknown>): { execution: 'DETERMINISTIC' | 'INTERACTIVE'; why: string } {
  const surfaces = Array.isArray(action.surfaces) ? action.surfaces : [];
  const summary = typeof action.summary === 'string' ? action.summary : '';
  const interactive = (why: string) => ({ execution: 'INTERACTIVE' as const, why });
  if (action.driver === 'human-driven' || action.intervention === 'person') return interactive(INTERACTIVE_RULES.human);
  if (action.human_eyes === true || EYES_TEXT.test(summary) || surfaces.some((s) => KNOWN.has(s) && !HARNESS.has(s))) {
    return interactive(INTERACTIVE_RULES.eyes);
  }
  if (action.driver !== 'harness-driven' || action.intervention !== 'none' || action.ambiguous === true
    || !surfaces.length || surfaces.some((s) => !HARNESS.has(s)) || [...summary.trim()].length < 10) {
    return interactive(INTERACTIVE_RULES.gray);
  }
  return { execution: 'DETERMINISTIC', why: INTERACTIVE_RULES.harness };
}
