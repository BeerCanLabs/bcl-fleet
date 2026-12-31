/** USER_FACING or SYSTEM, by the same rules as skills/intent-map/core/classify.py. */

export type Execution = 'USER_FACING' | 'SYSTEM';

/** What maps made before the skill's v0.7.0 call the same two kinds. */
const EARLIER: Record<string, Execution> = { INTERACTIVE: 'USER_FACING', DETERMINISTIC: 'SYSTEM' };

/** The kind an execution value names, by its name now or its earlier one. */
export function executionKind(value: unknown): Execution | undefined {
  return value === 'USER_FACING' || value === 'SYSTEM' ? value : EARLIER[String(value)];
}

const HARNESS = new Set(['api', 'config']);
const EARLIER_FIELDS = ['driver', 'surfaces', 'intervention', 'ambiguous', 'human_eyes'];

// \b in Python treats every letter as part of a word; JavaScript's does not, so it is spelled out.
const WORD = '[\\p{L}\\p{N}_]';
const PERSON_TEXT = new RegExp([
  'status badge', '\\bbadge\\b', '\\brendered\\b', 'refusal message',
  '\\bconsole\\s+(?:display|output|view|screen|ui|switcher)\\b', '\\bbrowser\\s+console\\b',
  '\\bopen\\s+the\\b[^\\n]{0,40}\\b(?:console|page|app|ui|screen|view|dashboard|browser|portal)\\b',
  '\\b(?:is|are)\\s+shown\\b', '\\bdisplayed\\s+(?:on|in)\\b', '\\bvisible\\s+(?:on|in)\\b',
  '\\bon screen\\b', '\\bclick\\b', '\\bbutton\\b', 'human eyes', '\\bfor a person\\b', '\\ba person\\b',
  '\\blooks\\b', '\\blook(?:s|ed|ing)?\\s+(?:right|correct|good|ok|okay|fine|proper)\\b', '\\breview(?:s|ed|ing)?\\b',
  '\\bdecid(?:e|es|ed|ing)\\b', '\\bapprovers?\\b', '\\bhuman judgment\\b', '\\bjudg(?:e|es|ed|ing)\\b',
].join('|').replaceAll('\\b', `(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`), 'iu');

export const USER_FACING_RULE = 'Someone using the product normally would see or experience this result (user_facing: true).';
export const SYSTEM_RULE = 'The result happens behind the scenes and is not seen or experienced in normal use of the product (user_facing: false).';
export const EARLIER_RULE = 'It has the classification fields from before v0.7.0; set user_facing on it to say which it is.';

/** Undefined for an action that says neither user_facing nor any of the earlier fields. */
export function classifyAction(action: Record<string, unknown>): { execution: Execution; why: string } | undefined {
  if (typeof action.user_facing === 'boolean') {
    return action.user_facing ? { execution: 'USER_FACING', why: USER_FACING_RULE } : { execution: 'SYSTEM', why: SYSTEM_RULE };
  }
  if (!EARLIER_FIELDS.some((f) => f in action)) return undefined;
  const surfaces = Array.isArray(action.surfaces) ? action.surfaces : [];
  const summary = typeof action.summary === 'string' ? action.summary : '';
  const system = action.driver === 'harness-driven' && action.intervention === 'none' && action.ambiguous !== true && action.human_eyes !== true
    && surfaces.length > 0 && surfaces.every((s) => HARNESS.has(s)) && [...summary.trim()].length >= 10 && !PERSON_TEXT.test(summary);
  return system ? { execution: 'SYSTEM', why: SYSTEM_RULE } : { execution: 'USER_FACING', why: EARLIER_RULE };
}
