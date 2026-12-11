// Epic map renderer: data file in, SVG + Markdown (table and Mermaid fallback) out. Deterministic: same input,
// same bytes, no model, no clock, no network. Only valid maps should be rendered (see validate.ts).

import { type EpicMap, type Slice, inDemoOrder } from './validate.ts';

// ---- text helpers -------------------------------------------------------------------------------------------

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const charW = (size: number, bold = false) => size * (bold ? 0.62 : 0.58);

/** Greedy word wrap using an average character width. Deterministic; slightly conservative so text stays inside boxes. */
function wrap(text: string, widthPx: number, size: number, bold = false): string[] {
  const max = Math.max(8, Math.floor(widthPx / charW(size, bold)));
  const lines: string[] = [];
  let cur = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (!cur) cur = word;
    else if ((cur + ' ' + word).length <= max) cur += ' ' + word;
    else { lines.push(cur); cur = word; }
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

export const phaseHeader = (phase: number, demos: number) => `Phase ${phase} · ${demos === 1 ? '1 demo' : `${demos} demos, in parallel`}`;
export const headline = (map: EpicMap) => `${map.slices.length} slices (demos) · ${map.phases.length} phases`;
export const storiesText = (s: Slice) => s.stories.join(', ') + (s.note ? ` (${s.note})` : '');

// ---- SVG ----------------------------------------------------------------------------------------------------

const C = { text: '#1f2328', sub: '#57606a', faint: '#6e7781', line: '#d0d7de', strong: '#8c959f', blue: '#1d4ed8', green: '#15803d', bg: '#ffffff' };
const FONT = "-apple-system, 'Segoe UI', Helvetica, Arial, sans-serif";
const M = 24, COL_W = 288, GAP = 40, PAD = 12, CARD_PAD = 10, FULL_W = 128, CARD_GAP = 10;
const CARD_W = COL_W - 2 * PAD, INNER = CARD_W - 2 * CARD_PAD;

interface CardLayout { s: Slice; h: number; name: string[]; stories: string[]; demo: string[]; chips: Array<{ id: string; x: number; y: number; w: number }>; chipRows: number }

function layoutCard(s: Slice): CardLayout {
  const name = wrap(s.name, INNER, 13, true);
  const stories = wrap(storiesText(s), INNER, 11);
  const demo = wrap(`Demo: ${s.demo_line}`, INNER, 12);
  // dependency chips flow after the "Depends on" label and wrap to new rows
  const label = s.depends_on.length ? 'Depends on' : 'No dependencies';
  let x = Math.ceil(label.length * charW(11)) + 8;
  let row = 0;
  const chips: CardLayout['chips'] = [];
  for (const id of s.depends_on) {
    const w = 14 + id.length * 7;
    if (x + w > INNER && x > 0) { row += 1; x = 0; }
    chips.push({ id, x, y: row * 22, w });
    x += w + 5;
  }
  const chipRows = row + 1;
  const h = CARD_PAD + 16 + name.length * 17 + stories.length * 15 + 4 + demo.length * 16 + 8 + chipRows * 22 + CARD_PAD - 2;
  return { s, h, name, stories, demo, chips, chipRows };
}

export function renderSvg(map: EpicMap): string {
  const phases = [...map.phases].sort((a, b) => a.phase - b.phase);
  const order = inDemoOrder(map);
  const cols = phases.map((p) => {
    const cards = order.filter((s) => s.phase === p.phase).map(layoutCard);
    const working = wrap(`Working at end of phase ${p.phase}: ${p.working}`, COL_W - 2 * PAD, 12);
    return { p, cards, working };
  });
  const n = cols.length;
  const workH = Math.max(...cols.map((c) => c.working.length)) * 16 + 14;
  const bodyH = Math.max(...cols.map((c) => c.cards.reduce((a, c2) => a + c2.h, 0) + (c.cards.length - 1) * CARD_GAP));
  const HEAD_H = 34;
  const colH = HEAD_H + bodyH + 12 + workH + PAD;
  const width = Math.max(760, 2 * M + n * COL_W + n * GAP + FULL_W);
  const top = M + 78;
  const height = top + colH + M;
  const out: string[] = [];
  const p = (s: string) => out.push(s);

  p(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="t d" font-family="${esc(FONT)}">`);
  p(`<title id="t">Epic map: ${esc(map.epic.title)} (#${map.epic.number})</title>`);
  p(`<desc id="d">${esc(headline(map))}. Phases run left to right; each slice card is one demo and lists the slices it depends on.</desc>`);
  p(`<defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="${C.sub}"/></marker></defs>`);
  p(`<rect width="${width}" height="${height}" fill="${C.bg}"/>`);
  p(`<text x="${M}" y="${M + 18}" font-size="20" font-weight="700" fill="${C.text}">${esc(`Epic map: ${map.epic.title} (#${map.epic.number})`)}</text>`);
  p(`<text x="${M}" y="${M + 46}" font-size="16" font-weight="600" fill="${C.blue}">${esc(headline(map))}</text>`);
  p(`<text x="${M}" y="${M + 64}" font-size="12" fill="${C.sub}">${esc(`Map version ${map.version}. Phases run left to right; slices in one column are independent and can run in parallel.`)}</text>`);

  cols.forEach((c, i) => {
    const x = M + i * (COL_W + GAP);
    p(`<g>`);
    p(`<rect x="${x}" y="${top}" width="${COL_W}" height="${colH}" rx="10" fill="none" stroke="${C.line}" stroke-width="1.5"/>`);
    p(`<text x="${x + PAD}" y="${top + 22}" font-size="13" font-weight="600" fill="${C.sub}">${esc(phaseHeader(c.p.phase, c.cards.length))}</text>`);
    let y = top + HEAD_H;
    for (const cd of c.cards) {
      const cx = x + PAD;
      const ix = cx + CARD_PAD;
      let ty = y + CARD_PAD + 12;
      p(`<rect x="${cx}" y="${y}" width="${CARD_W}" height="${cd.h}" rx="7" fill="${C.bg}" stroke="${C.blue}" stroke-width="1.5"/>`);
      p(`<text x="${ix}" y="${ty}" font-size="13" font-weight="600" fill="${C.blue}">Demo ${cd.s.demo}</text>`);
      p(`<text x="${cx + CARD_W - CARD_PAD}" y="${ty}" font-size="11" text-anchor="end" fill="${C.faint}">Slice ${esc(cd.s.id)}</text>`);
      ty += 4;
      for (const l of cd.name) { ty += 17; p(`<text x="${ix}" y="${ty}" font-size="13" font-weight="600" fill="${C.text}">${esc(l)}</text>`); }
      for (const l of cd.stories) { ty += 15; p(`<text x="${ix}" y="${ty}" font-size="11" fill="${C.sub}">${esc(l)}</text>`); }
      ty += 4;
      for (const l of cd.demo) { ty += 16; p(`<text x="${ix}" y="${ty}" font-size="12" fill="${C.text}">${esc(l)}</text>`); }
      const chipTop = ty + 8;
      p(`<text x="${ix}" y="${chipTop + 14}" font-size="11" fill="${C.faint}">${cd.s.depends_on.length ? 'Depends on' : 'No dependencies'}</text>`);
      for (const ch of cd.chips) {
        p(`<rect x="${ix + ch.x}" y="${chipTop + ch.y}" width="${ch.w}" height="19" rx="4" fill="none" stroke="${C.strong}"/>`);
        p(`<text x="${ix + ch.x + ch.w / 2}" y="${chipTop + ch.y + 14}" font-size="11" text-anchor="middle" fill="${C.text}">${esc(ch.id)}</text>`);
      }
      y += cd.h + CARD_GAP;
    }
    const wy = top + colH - PAD - workH + 4;
    p(`<line x1="${x + PAD}" y1="${wy}" x2="${x + COL_W - PAD}" y2="${wy}" stroke="${C.line}"/>`);
    c.working.forEach((l, li) => {
      const prefix = `Working at end of phase ${c.p.phase}:`;
      const ly = wy + 18 + li * 16;
      if (li === 0 && l.startsWith(prefix)) p(`<text x="${x + PAD}" y="${ly}" font-size="12" fill="${C.text}"><tspan font-weight="700">${esc(prefix)}</tspan>${esc(l.slice(prefix.length))}</text>`);
      else p(`<text x="${x + PAD}" y="${ly}" font-size="12" fill="${C.text}">${esc(l)}</text>`);
    });
    p(`</g>`);
    // arrow to the next column (or to the full-epic box)
    const ax = x + COL_W + 6;
    const ay = top + Math.round(colH / 2);
    p(`<line x1="${ax}" y1="${ay}" x2="${ax + GAP - 12}" y2="${ay}" stroke="${C.sub}" stroke-width="2" marker-end="url(#ah)"/>`);
  });
  const fx = M + n * (COL_W + GAP);
  const fy = top + Math.round(colH / 2) - 34;
  p(`<rect x="${fx}" y="${fy}" width="${FULL_W - 8}" height="68" rx="8" fill="none" stroke="${C.green}" stroke-width="2.5"/>`);
  p(`<text x="${fx + (FULL_W - 8) / 2}" y="${fy + 30}" font-size="14" font-weight="700" text-anchor="middle" fill="${C.text}">Full epic</text>`);
  p(`<text x="${fx + (FULL_W - 8) / 2}" y="${fy + 50}" font-size="11" text-anchor="middle" fill="${C.sub}">after ${map.slices.length} demos</text>`);
  p(`</svg>`);
  return out.join('\n') + '\n';
}

// ---- Markdown (headline, image, table, Mermaid fallback) ----------------------------------------------------

export function renderMermaid(map: EpicMap): string {
  const order = inDemoOrder(map);
  const num = new Map(order.map((s) => [s.id, s.demo]));
  const lines = ['flowchart LR'];
  for (const ph of [...map.phases].sort((a, b) => a.phase - b.phase)) {
    lines.push(`  subgraph P${ph.phase}["Phase ${ph.phase}"]`);
    for (const s of order.filter((x) => x.phase === ph.phase)) lines.push(`    D${s.demo}["Demo ${s.demo} · ${s.name}"]`);
    lines.push('  end');
  }
  for (const s of order) for (const d of s.depends_on) lines.push(`  D${num.get(d)} --> D${s.demo}`);
  return lines.join('\n');
}

export function renderMarkdown(map: EpicMap, svgFile: string): string {
  const order = inDemoOrder(map);
  const num = new Map(order.map((s) => [s.id, s.demo]));
  const phases = [...map.phases].sort((a, b) => a.phase - b.phase);
  const cell = (t: string) => t.replace(/\|/g, '/');
  const L: string[] = [];
  L.push('<!-- Generated by portal/src/epicmap from the data file next to this one. Do not edit; edit the data file and re-render. -->');
  L.push(`# Epic map: ${map.epic.title} (#${map.epic.number})`, '');
  L.push(`**${headline(map)}**  ·  map version ${map.version}`, '');
  L.push(`![Epic map: ${headline(map)}](${svgFile})`, '');
  L.push('## Working at the end of each phase', '');
  for (const p of phases) L.push(`- **Working at end of phase ${p.phase}:** ${p.working}`);
  L.push('', '## Slices', '');
  L.push('| Slice | Phase | Name | Stories | Demo | Depends on |', '|---|---|---|---|---|---|');
  for (const s of order) {
    const deps = s.depends_on.length ? s.depends_on.map((d) => `${d} (Demo ${num.get(d)})`).join(', ') : 'None';
    L.push(`| ${s.id} · Demo ${s.demo} | Phase ${s.phase} | ${cell(s.name)} | ${cell(storiesText(s))} | ${cell(s.demo_line)} | ${deps} |`);
  }
  if (map.related?.length) {
    L.push('', '## Related issues', '', 'Linked, not part of the slice count:', '');
    for (const r of map.related) L.push(`- ${r.refs.join(', ')}: ${r.about}`);
  }
  L.push('', '<details><summary>Diagram as text (Mermaid fallback)</summary>', '', '```mermaid', renderMermaid(map), '```', '', '</details>', '');
  return L.join('\n');
}

/** File names for the generated artifacts beside a data file named `<base>.yaml`. */
export const artifactNames = (base: string) => ({ svg: `${base}.svg`, md: `${base}.md` });
