// Surfaces an adopting company sees: installer output, registration records, adopter docs.
// Publisher and instance names stay in this product repo's own README and layering notes.

export const ADOPTER_DOC_PATHS = [
  'docs/it/README.md',
  'docs/it/install.md',
  'docs/product-teams/README.md',
  'docs/onboarding.md',
  'process/roles.md',
  'fleet/README.md',
] as const;

const FORBIDDEN = [
  /beercanlabs/i,
  /beer can labs/i,
  /beercanlabs-juror/i,
  /bcl-juror/i,
];

export function adopterVisibleHits(text: string): string[] {
  return FORBIDDEN.filter((re) => re.test(text)).map((re) => re.source);
}

export function assertAdopterVisible(text: string, where: string): void {
  const hits = adopterVisibleHits(text);
  if (hits.length) throw new Error(`${where} names a publisher or a hard-coded publisher id`);
}
