// The epic gate for an intent map (epic-map-v3, or v2): the map Archie draws and the team approves on its page
// (docs/flow-handoff.md, "Stories of an approved intent map"). It is approved before the epic and its stories have
// issues, so it cannot list them: the epic lists its stories, and each story names its demo.

import { checkMap } from '../../../packages/map-design-system/src/validate.ts';

export interface IntentMap {
  version: number;
  demos: Array<{ id: string; lane_id: string }>;
}

export function isIntentMap(map: unknown): map is IntentMap {
  const template = (map as { template?: unknown } | null)?.template;
  return template === 'epic-map-v4' || template === 'epic-map-v3' || template === 'epic-map-v2';
}

/** What is wrong with a map, by the rules it was approved under: rules made later don't take an approved map's stories back. Worked out once for each: many stories can share a large one. */
const checked = new WeakMap<object, string[]>();
function mapErrors(map: IntentMap): string[] {
  let errors = checked.get(map);
  if (!errors) checked.set(map, errors = checkMap(map, { stored: true }).errors.map((x) => `epic map: ${x}`));
  return [...errors];
}

/** What keeps a map from being used, and, for a story, its place on the map. */
export function checkIntentMap(map: IntentMap, epic: Record<string, unknown>, story: Record<string, unknown> | null): string[] {
  const errors = mapErrors(map);
  if (errors.length || !story) return errors;
  if (typeof story.map !== 'string') errors.push('map is missing: the story names the approved epic map it is on, by its id in the portal');
  const ref = typeof story.ref === 'string' ? story.ref : '(none)';
  if (!(Array.isArray(epic.stories) && epic.stories.includes(ref))) errors.push(`story ${ref} is not one of the epic's stories`);
  const demo = map.demos.find((d) => d.id === story.demo);
  if (story.demo === undefined) errors.push('demo is missing: the story names the demo of the epic map it is for');
  else if (!demo) errors.push(`story is for demo ${typeof story.demo === 'string' ? story.demo : '(none)'}, which is not on the epic map`);
  else if (demo.lane_id !== story.slice) errors.push(`demo ${demo.id} is in slice ${demo.lane_id} of the epic map, not ${typeof story.slice === 'string' ? story.slice : '(none)'}`);
  return errors;
}
