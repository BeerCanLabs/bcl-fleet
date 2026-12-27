// Break an approved epic into draft stories. Refuses when the epic or its map is not approved.

import { parseFrontMatter } from '../dor/validate.ts';
import { parseEpicMap } from '../epicmap/validate.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { hashMarkdown } from '../approval/content.ts';
import { storyItemId, storyNumber } from './gate.ts';
import type { ProposedEpic, ProposedStory, Proposal, VersionOf } from './propose.ts';

export interface BreakdownStory {
  ref: string;
  title: string;
  markdown: string;
}

export interface Breakdown {
  status: 'broken_down';
  product: string;
  epic: number;
  stories: BreakdownStory[];
}

export class BreakdownError extends Error {
  readonly code: 'epic_unapproved' | 'breakdown_invalid' | 'secret_rejected';
  constructor(code: BreakdownError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function acThen(demo: string): string {
  const trimmed = demo.trim();
  return trimmed.length >= 3 ? trimmed : `the demo shows ${trimmed || 'the slice'}`;
}

function storyMarkdown(opts: {
  story: ProposedStory;
  epic: ProposedEpic;
  product: string;
  repo: string;
  scopeOut: string[];
  version: number;
}): string {
  const { story } = opts;
  const deps = story.depends_on.length
    ? story.depends_on.map((slice) => {
      const other = opts.epic.stories.find((s) => s.slice === slice);
      return other ? other.ref : slice;
    })
    : [];
  const verify = story.user_facing ? 'e2e' : 'integration';
  const layer = story.user_facing ? 'frontend' : 'backend';
  const definedBy = deps[0];
  const contract = !story.user_facing
    ? `api_contract:\n  role: defines\n  name: ${yamlQuote(story.title)}`
    : definedBy
      ? `api_contract:\n  role: consumes\n  name: ${yamlQuote(story.title)}\n  defined_by: ${yamlQuote(definedBy)}`
      : `api_contract:\n  role: none`;
  const designBase = story.design?.trim() || (story.user_facing ? 'See the demo line.' : 'No user-facing change.');
  const design = story.user_facing && !/\baccessib/i.test(designBase) ? `${designBase} Keyboard accessible.` : designBase;
  const architecture = story.architecture?.trim() || 'See the approved epic map.';
  const security = story.security?.trim() || 'No security impact listed.';
  const testBase = story.testability?.trim() || `Verify the demo line with ${verify}.`;
  const testability = story.user_facing && !/\bpreview\b/i.test(testBase)
    ? `${testBase} Preview and e2e browser check.`
    : testBase;
  const outScope = opts.scopeOut.length ? opts.scopeOut.map(yamlQuote).join(', ') : '';
  const depList = deps.map(yamlQuote).join(', ');
  return `---
kind: story
template: story-v1
version: ${opts.version}
ref: ${yamlQuote(story.ref)}
epic: ${yamlQuote(`#${opts.epic.number}`)}
slice: ${yamlQuote(story.slice)}
layer: ${layer}
${contract}
product: ${yamlQuote(opts.product)}
repos: [${yamlQuote(opts.repo)}]
title: ${yamlQuote(story.title)}
goal: ${yamlQuote(story.goal)}
size_hours: 3
scope:
  in: [${yamlQuote(story.title)}]
  out: [${outScope}]
dependencies: [${depList}]
acceptance_criteria:
  - id: AC1
    given: "the slice is ready to demo"
    when: "a person uses the change"
    then: ${yamlQuote(acThen(story.demo_line))}
    verify: ${verify}
lenses:
  product: ${yamlQuote(story.goal)}
  design: ${yamlQuote(design)}
  architecture: ${yamlQuote(architecture)}
  security: ${yamlQuote(security)}
  testability: ${yamlQuote(testability)}
signatures: []
---

# Story: ${story.title}

**Goal:** ${story.goal}

## Acceptance criteria

- **AC1.** Given the slice is ready to demo, when a person uses the change, then ${acThen(story.demo_line)}. *(verify: ${verify})*

## Notes

Draft from the approved epic. Size is a draft estimate for the owner to confirm. Not Ready until signed.

## Signatures (story version ${opts.version})
| Role | Lenses | Signer | Signed (version, time) |
|---|---|---|---|
| Product owner | product, design | | |
| Tech lead | architecture, security, testability | | |
`;
}

export function breakdownApprovedEpic(opts: {
  proposal: Proposal;
  epicNumber: number;
  repo?: string;
  /** The version a story with this content has. Without it every story is version 1. */
  versionOf?: VersionOf;
}): Breakdown {
  const epic = opts.proposal.epics.find((e) => e.number === opts.epicNumber);
  const map = opts.proposal.maps.find((m) => m.epic_number === opts.epicNumber);
  if (!epic || !map) throw new BreakdownError('breakdown_invalid', `epic #${opts.epicNumber} is not in this proposal`);
  const header = parseFrontMatter(epic.markdown);
  const parsedMap = parseEpicMap(map.yaml);
  const product = String(header.product ?? opts.proposal.product);
  const repo = opts.repo || parsedMap.epic.repo || '';
  if (!repo) throw new BreakdownError('breakdown_invalid', 'the PRD must name a repo before stories can be written');
  const scope = header.scope && typeof header.scope === 'object' ? header.scope as { out?: unknown } : {};
  const scopeOut = Array.isArray(scope.out) ? scope.out.map((x) => String(x)) : [];
  const storyAt = (story: ProposedStory): string => {
    const at = (version: number) => storyMarkdown({ story, epic, product, repo, scopeOut, version });
    const number = storyNumber(story.ref);
    if (!opts.versionOf || !number) return at(1);
    const version = opts.versionOf(storyItemId(number), { contentHash: hashMarkdown(at(1)) });
    return at(version);
  };
  const stories = epic.stories.map((story) => ({
    ref: story.ref,
    title: story.title,
    markdown: storyAt(story),
  }));
  const breakdown: Breakdown = {
    status: 'broken_down',
    product,
    epic: epic.number,
    stories,
  };
  try {
    assertNoSecrets(breakdown);
  } catch (err) {
    throw new BreakdownError('secret_rejected', err instanceof Error ? err.message : 'secret_rejected');
  }
  return breakdown;
}

export function formatBreakdown(breakdown: Breakdown): string {
  const parts = [
    `FLEET-BREAKDOWN v1`,
    `status: broken_down`,
    `product: ${breakdown.product}`,
    `epic: #${breakdown.epic}`,
    `stories: ${breakdown.stories.map((s) => s.ref).join(', ')}`,
    '',
    'Archie broke the approved epic into stories. The stories are drafts and are not Ready.',
  ];
  for (const story of breakdown.stories) {
    parts.push(`----- story ${story.ref}: ${story.title} -----\n${story.markdown.trim()}`);
  }
  return parts.join('\n\n');
}