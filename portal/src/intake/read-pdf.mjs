// Reads the text of one PDF, for prd-file.ts: node read-pdf.mjs <the most characters of text>, with the file on stdin.
// Answers one JSON object: {"text", "unread"}, or {"refused": <why>}, like read-office.py. The caller limits the time and
// the memory and lets this process read nothing but itself and PDF.js, write nothing and start nothing. It could use the
// network, which nothing here does: PDF.js gets the whole file as data and opens no address in it.
//
// PDF.js (pdfjs-dist, Apache-2.0) is Mozilla's, the PDF reader of Firefox. It comes by npm, so the lock file pins it by hash
// and the audit of the lock files covers it, and it needs no other package for text.
//
// A PDF says where each piece of text stands, not what it is. Headings are lines in larger type, and a table is lines with
// wide gaps; the caller tells the person so.

import { readFileSync } from 'node:fs';

const answer = (a) => { process.stdout.write(JSON.stringify(a)); };
// PDF.js writes its warnings there, such as that it has nothing to draw pictures with.
console.log = console.warn = console.info = () => {};

const MOST_PAGES = 1_000;
const most = Number(process.argv[2]);
const bytes = readFileSync(0);
const { getDocument, AnnotationType } = await import('pdfjs-dist/legacy/build/pdf.mjs');
// PDF.js would only load this once it has a file, and a part of the portal that is missing would look like a damaged file.
globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');

/** Pictures in the file. Their headers are never packed, so they are counted without unpacking one. The mask of a picture is none by itself. */
function pictures() {
  const raw = bytes.toString('latin1');
  const all = raw.match(/\/Subtype\s*\/Image\b/g)?.length ?? 0;
  const masks = new Set(raw.match(/\/SMask\s+\d+\s+\d+\s+R/g));
  return Math.max(0, all - masks.size);
}

/** The lines of a page in the order the file has them, each with its cells and the size of its type. */
function linesOf(items) {
  const lines = [];
  let line = null, last = null;
  for (const it of items) {
    if (typeof it.str !== 'string') continue;
    const [, , c, d, x, y] = it.transform, size = Math.hypot(c, d) || it.height || 1;
    if (!it.str.trim()) { if (line && it.str) line.space = true; if (it.hasEOL) last = null; continue; }
    const same = line && last && Math.abs(y - last.y) < size * 0.5 && x >= last.end - size;
    const gap = same ? x - last.end : 0;
    if (!same) lines.push(line = { cells: [''], size: 0, chars: 0, x, y, space: false });
    else if (gap > size * 1.5) line.cells.push('');
    else if (line.space || gap > size * 0.15) line.cells[line.cells.length - 1] += ' ';
    line.space = false;
    line.cells[line.cells.length - 1] += it.str;
    // The size most of the line is in.
    if (it.str.length > line.chars) Object.assign(line, { chars: it.str.length, size });
    last = { y, end: x + it.width };
  }
  return lines;
}

// A dash in front of a number is a minus.
const BULLET = /^(?:[•◦▪▫●○■□‣⁃∙·\uf0b7\uf0a7\uf0d8]|–(?!\s*[\d.,]))\s*/;
// Signs that mean nothing without their font.
const ODD = /[\p{Co}\p{Cn}\p{Cc}\ufffd]/gu;
const clean = (s) => s.replace(/\s+/g, ' ').trim();

/** Joins lines to paragraphs. `body`: the size most of the text is in. */
function blocks(lines, body) {
  const out = [];
  let before = null, text = '', kind = '';
  const end = () => { if (text) out.push(text); text = ''; kind = ''; };
  for (const line of lines) {
    const cells = line.cells.map(clean).filter(Boolean), one = cells.join(' ');
    if (!one) continue;
    const gap = before ? before.y - line.y : 0;
    const near = before && gap > 0 && gap < Math.max(before.size, line.size) * 1.8;
    const bullet = BULLET.exec(one), row = cells.length > 1 && !bullet && !/^(\d{1,3}|[a-z])[.)]$/i.test(cells[0]);
    const heading = !row && !bullet && line.size >= body * 1.15 && one.length <= 200 ? (line.size >= body * 1.6 ? '#' : line.size >= body * 1.3 ? '##' : '###') : '';
    if (row) {
      const said = `| ${cells.map((c) => c.replace(/\|/g, '\\|')).join(' | ')} |`;
      if (kind !== 'row') end();
      text += (text ? '\n' : '') + said;
      kind = 'row';
    } else if (heading) {
      if (kind === heading && near) text += ` ${one}`; else { end(); text = `${heading} ${one}`; }
      kind = heading;
    } else if (bullet || /^(\d{1,3}|[a-z])[.)]\s/i.test(one)) {
      if (kind !== 'list') end();
      text += `${text ? '\n' : ''}${bullet ? `- ${one.slice(bullet[0].length)}` : one}`;
      kind = 'list';
    } else if (text && near && (kind === 'text' || kind === 'list')) {
      // A word that is parted at the end of a line stays parted: nobody can tell it from one with a hyphen.
      text += ` ${one}`;
    } else {
      end();
      text = one;
      kind = 'text';
    }
    before = line;
  }
  end();
  return out;
}

/** What a person wrote onto a page. Text put on the page itself is part of it; comments and marks are only counted. */
async function written(page, add) {
  let all;
  try { all = await page.getAnnotations(); } catch { add('marksUnknown'); return []; }
  const texts = [], { FREETEXT, LINK, WIDGET, POPUP, FILEATTACHMENT, STRIKEOUT } = AnnotationType;
  for (const a of all) {
    const said = (a.contentsObj?.str || a.richText?.str || '').trim();
    if (a.annotationType === FREETEXT && said) texts.push(said.replace(/\r\n?/g, '\n'));
    else if (a.annotationType === FILEATTACHMENT) add('embedded');
    else {
      if (a.annotationType === STRIKEOUT) add('struck');
      // One that is grouped with another repeats the text of that one.
      if (![LINK, WIDGET, POPUP].includes(a.annotationType) && (said || a.annotationType === FREETEXT) && a.replyType !== 'Group') add('comments');
    }
  }
  return texts;
}

async function read() {
  const unread = {}, count = pictures(), add = (what, n = 1) => { unread[what] = (unread[what] ?? 0) + n; };
  const pdfjs = new URL('.', import.meta.resolve('pdfjs-dist/package.json')).pathname;
  const task = getDocument({
    data: new Uint8Array(bytes), verbosity: 0, isEvalSupported: false, enableXfa: false, useSystemFonts: false, disableFontFace: true, useWasm: false,
    cMapUrl: `${pdfjs}cmaps/`, cMapPacked: true, stopAtErrors: true,
  });
  let pdf;
  try { pdf = await task.promise; } catch (err) { return { refused: err?.name === 'PasswordException' ? 'locked' : 'damaged' }; }
  if (pdf.numPages > MOST_PAGES) return { refused: 'bomb' };
  const pages = [], empty = [], onPage = [];
  let size = 0;
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const lines = linesOf((await page.getTextContent()).items), texts = await written(page, add);
    page.cleanup();
    if (!lines.length && !texts.length) empty.push(n);
    onPage.push(texts);
    size += lines.reduce((sum, l) => sum + l.cells.join(' ').length, 0) + texts.join('').length;
    if (size > most) return { refused: 'long' };
    pages.push(lines);
  }
  const sizes = new Map();
  for (const l of pages.flat()) { const k = Math.round(l.size * 2) / 2; sizes.set(k, (sizes.get(k) ?? 0) + l.cells.join('').length); }
  const body = [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 1;
  const text = pages.flatMap((lines, i) => [...blocks(lines, body), ...onPage[i]]).join('\n\n');
  // A font that does not say which letters its shapes are gives signs that mean nothing.
  const signs = [...text.replace(/\s/g, '')], odd = signs.join('').match(ODD)?.length ?? 0;
  if (signs.length && odd > signs.length * 0.05) return { refused: 'letters' };
  if (odd) unread.signs = odd;
  if (count) unread.pictures = count;
  if (empty.length && text) unread.pages = empty;
  if (await pdf.getFieldObjects().catch(() => null)) unread.fields = 1;
  const inside = await pdf.getAttachments().catch(() => null);
  if (inside) add('embedded', inside.size ?? Object.keys(inside).length);
  return { text: text.replace(ODD, (c) => (/\s/.test(c) ? c : '\ufffd')), unread };
}

try { answer(await read()); } catch { answer({ refused: 'damaged' }); }
