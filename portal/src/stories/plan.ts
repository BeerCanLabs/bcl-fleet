// Which stories may start now (process/workflow.md, step 7). Plain code, no model: independent stories start side by
// side up to `stories.max_parallel`, and a story that needs another one waits until that one is done.

export interface PlannedStory {
  story: string;
  dependsOn: string[];
}

export interface StoryPlan {
  start: string[];
  waiting: Array<{ story: string; reason: string }>;
}

/** `12` is shown as `#12`; a story of a product with several repos keeps its repo, `acme/shop#12`. */
export const storyName = (story: string): string => (story.includes('#') ? story : `#${story}`);

/** Stories that wait for each other in a circle, in order, or null. None of them could ever start. */
export function findLoop(stories: PlannedStory[]): string[] | null {
  const needs = new Map(stories.map((s) => [s.story, s.dependsOn]));
  const clear = new Set<string>();
  for (const { story } of stories) {
    const path: string[] = [];
    const walk = [{ story, next: 0 }];
    while (walk.length) {
      const at = walk.at(-1)!;
      if (at.next === 0) path.push(at.story);
      const need = needs.get(at.story)?.[at.next++];
      if (need === undefined) { clear.add(at.story); path.pop(); walk.pop(); continue; }
      if (path.includes(need)) return path.slice(path.indexOf(need));
      if (!clear.has(need)) walk.push({ story: need, next: 0 });
    }
  }
  return null;
}

const names = (list: string[]): string => list.map(storyName).join(', ');

/**
 * Plans in the order given. `running` counts every story in progress for the product, also ones not in the list.
 * `hold` is a reason that keeps every new story waiting.
 */
export function planStories(input: {
  stories: PlannedStory[];
  done: ReadonlySet<string>;
  running: ReadonlySet<string>;
  limit: number;
  hold?: string | null;
}): StoryPlan {
  const plan: StoryPlan = { start: [], waiting: [] };
  for (const { story, dependsOn } of input.stories) {
    if (input.done.has(story) || input.running.has(story)) continue;
    const open = dependsOn.filter((d) => !input.done.has(d));
    const inProgress = input.running.size + plan.start.length;
    if (open.length) plan.waiting.push({ story, reason: `waits for ${names(open)}, not known to be done` });
    else if (input.hold) plan.waiting.push({ story, reason: input.hold });
    else if (inProgress >= input.limit) {
      plan.waiting.push({ story, reason: `${inProgress} ${inProgress === 1 ? 'story is' : 'stories are'} in progress, and the limit (stories.max_parallel) is ${input.limit}` });
    } else plan.start.push(story);
  }
  return plan;
}
