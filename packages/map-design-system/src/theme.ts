import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface MapTheme {
  kind: 'map-theme';
  template: 'map-theme-v1';
  name: string;
  colors: {
    background: string;
    text: string;
    phaseHeaderInk: string;
    arrow: string;
    boxFill: string;
    lanes: { slice: string[]; track: string[]; merge: string };
    badges: {
      INTERACTIVE: { fill: string; ink: string; icon: string };
      DETERMINISTIC: { fill: string; ink: string; icon: string };
    };
  };
  shapes: {
    boxRadius: number;
    borderWidth: number;
    mergeBarDash: string;
    phaseHeaderWeight: number;
  };
}

const DEFAULT_PATH = fileURLToPath(new URL('../themes/default.json', import.meta.url));

export function defaultTheme(): MapTheme {
  return JSON.parse(readFileSync(DEFAULT_PATH, 'utf8')) as MapTheme;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function merge(base: unknown, over: unknown): unknown {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in base ? merge(base[k], v) : v;
  return out;
}

/** Resolve a theme object, a JSON string, or omit for the default. Missing tokens fill from the default. */
export function resolveTheme(theme?: unknown): MapTheme {
  const base = defaultTheme();
  if (theme == null) return base;
  const raw = typeof theme === 'string' ? JSON.parse(theme) as unknown : theme;
  if (!isObj(raw)) throw new Error('theme must be an object');
  return merge(base, raw) as MapTheme;
}

/** Canonical theme JSON so the same tokens always stringify the same way. */
export function canonicalTheme(theme: MapTheme): string {
  return JSON.stringify(theme);
}
