/** `--production true|false`; absent means unstated. Anything else is a usage error, not a guess. */
export function productionFlag(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === 'true') return true;
  if (value === 'false') return false;
  console.error('--production takes true or false');
  process.exit(2);
}
