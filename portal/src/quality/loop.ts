// Quality loop Ready check: each story is judged against its own product's Definition of Ready.
// Ready signatures use the same identity rules as grooming approvals (process/approval.md).

import { type ProductConfig, DEFAULTS } from '../config/schema.ts';
import { type TeamMember } from '../approval/count.ts';
import type { YamlBudget } from '../limited-yaml.ts';
import {
  checkStory,
  parseFrontMatter,
  type DorResult,
  type EpicContext,
} from '../dor/validate.ts';

export interface ProductReadyRules {
  productId: string;
  config: ProductConfig;
  team: TeamMember[];
}

export interface StoryToCheck {
  /** Story or epic markdown, or a parsed header. */
  markdown?: string;
  header?: Record<string, unknown>;
  ctx?: EpicContext;
  /** Why the story could not be read. It is then not ready, for this reason. */
  unreadable?: string;
}

export interface StoryReadyResult {
  ref: string;
  productId: string;
  ready: boolean;
  errors: string[];
  warnings: string[];
}

function refOf(header: Record<string, unknown> | undefined, fallback: string): string {
  if (!header) return fallback;
  if (typeof header.ref === 'string' && header.ref) return header.ref;
  if (header.kind === 'epic' && header.number !== undefined) return `#${String(header.number)}`;
  return fallback;
}

/** Check one story against this product's Ready rules. */
export function checkStoryForProduct(
  story: StoryToCheck,
  product: ProductReadyRules,
  budget?: YamlBudget,
): StoryReadyResult {
  const ctx: EpicContext = {
    ...(story.ctx ?? {}),
    team: product.team,
    productId: product.productId,
  };
  let result: DorResult;
  let header = story.header;
  if (story.unreadable !== undefined) {
    result = { ready: false, errors: [story.unreadable], warnings: [] };
  } else if (story.markdown !== undefined) {
    try {
      header = parseFrontMatter(story.markdown, budget);
      result = checkStory(header, product.config, ctx);
    } catch (err) {
      result = { ready: false, errors: [(err as Error).message], warnings: [] };
    }
  } else if (story.header) {
    result = checkStory(story.header, product.config, ctx);
  } else {
    result = { ready: false, errors: ['story markdown or header is required'], warnings: [] };
  }
  return {
    ref: refOf(header, story.markdown ? '(story)' : '(missing)'),
    productId: product.productId,
    ready: result.ready,
    errors: result.errors,
    warnings: result.warnings,
  };
}

/**
 * Quality loop: check each story against the product's own Ready rules.
 * A product with no overrides uses the fleet defaults.
 */
export function checkStories(
  stories: StoryToCheck[],
  product: ProductReadyRules = { productId: '', config: DEFAULTS, team: [] },
  budget?: YamlBudget,
): StoryReadyResult[] {
  return stories.map((story, i) => {
    const checked = checkStoryForProduct(story, product, budget);
    if (checked.ref === '(story)' || checked.ref === '(missing)')
      return { ...checked, ref: `(story ${i + 1})` };
    return checked;
  });
}
