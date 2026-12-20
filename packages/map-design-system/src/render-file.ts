// Minimal renderer for this demo. The later sdlc-map CLI is a separate slice.
// Usage: node packages/map-design-system/src/render-file.ts <map.json> [theme.json] [out.html]

import { readFileSync, writeFileSync } from 'node:fs';
import { renderMapHtml } from './render.ts';

const [mapFile, themeFile, outFile] = process.argv.slice(2);
if (!mapFile) {
  console.error('usage: node packages/map-design-system/src/render-file.ts <map.json> [theme.json] [out.html]');
  process.exit(2);
}
const map = JSON.parse(readFileSync(mapFile, 'utf8')) as unknown;
const theme = themeFile && themeFile !== '-' ? JSON.parse(readFileSync(themeFile, 'utf8')) as unknown : undefined;
const html = renderMapHtml(map, theme);
if (outFile) writeFileSync(outFile, html);
else process.stdout.write(html);
