// Test fixture: a product's own maps, stored as its draft as if Archie in the factory had published them.
// The map content is the fleet sample onboarding maps, but stored for the product, so the product serves them at its
// own map addresses `initiative` and `epic-40`. The portal no longer serves the sample maps by their own addresses
// under a product (docs/guided-setup.md, "Open only a product's own maps by address, and link a product page to its
// maps list").
import { readFileSync } from 'node:fs';
import { DraftStore } from '../../src/intake/drafts.ts';

const example = (file: string) =>
  JSON.parse(readFileSync(new URL('../../../packages/map-design-system/examples/onboarding-maps/' + file, import.meta.url), 'utf8'));

/** The product's own epic map address for the stored "engagement loop" epic map. */
export const OWN_EPIC_MAP = 'epic-40';
/** The product's own initiative map address. */
export const OWN_INITIATIVE_MAP = 'initiative';

/** Store the sample initiative map and the sample "engagement loop" epic map as the product's own draft. */
export function publishOwnMaps(drafts: DraftStore, productId: string): DraftStore {
  const initiative = example('initiative-onboarding-planning.json');
  for (const card of initiative.epics ?? []) {
    if (card.number === 40) card.epic_map = 'epic-40.json';
  }
  // The sample is the fleet's own map and names the fleet's repo. A product's map does not.
  const epic = example('epic-40-engagement-loop.json');
  delete epic.epic.repo;
  drafts.publishFromArchie({
    productId,
    sessionId: 'fixture-session',
    actor: 'fixture',
    prdTitle: 'Fixture PRD',
    runId: 'fixture-run',
    initiative,
    epics: [{ epicNumber: 40, json: epic }],
  });
  return drafts;
}

/** A draft store holding the product's own maps, to pass to `createPortal({ drafts })`. */
export function draftsWithOwnMaps(productId = 'widget-shop'): DraftStore {
  return publishOwnMaps(new DraftStore(), productId);
}
