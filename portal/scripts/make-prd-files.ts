// Makes small Word, PowerPoint and PDF files, for the check of the image (check-prd-files.ts) and the tests.

import { crc32, deflateRawSync } from 'node:zlib';

export interface Part { name: string; data: Buffer | string; /** What the archive says its size is, when that is not so. */ says?: number; flags?: number }

export function zip(parts: Part[]): Buffer {
  const files: Buffer[] = [], list: Buffer[] = [];
  let at = 0;
  for (const p of parts) {
    const data = Buffer.from(p.data as string), packed = deflateRawSync(data), name = Buffer.from(p.name);
    const head = Buffer.alloc(26);
    head.writeUInt16LE(20, 0); head.writeUInt16LE(p.flags ?? 0, 2); head.writeUInt16LE(8, 4); head.writeUInt32LE(0x21, 6);
    head.writeUInt32LE(crc32(data), 10); head.writeUInt32LE(packed.length, 14); head.writeUInt32LE(p.says ?? data.length, 18); head.writeUInt16LE(name.length, 22);
    files.push(Buffer.from('PK\x03\x04', 'latin1'), head, name, packed);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    list.push(Buffer.from('PK\x01\x02\x14\0', 'latin1'), head, tail, name);
    at += 30 + name.length + packed.length;
  }
  const end = Buffer.alloc(18);
  end.writeUInt16LE(parts.length, 4); end.writeUInt16LE(parts.length, 6); end.writeUInt32LE(Buffer.concat(list).length, 8); end.writeUInt32LE(at, 12);
  return Buffer.concat([...files, ...list, Buffer.from('PK\x05\x06', 'latin1'), end]);
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const OFFICE = 'http://schemas.openxmlformats.org';
const NAMES = `xmlns:w="${OFFICE}/wordprocessingml/2006/main" xmlns:p="${OFFICE}/presentationml/2006/main" xmlns:a="${OFFICE}/drawingml/2006/main" xmlns:r="${OFFICE}/officeDocument/2006/relationships" xmlns:pic="${OFFICE}/drawingml/2006/picture" xmlns:c="${OFFICE}/drawingml/2006/chart" xmlns:m="${OFFICE}/officeDocument/2006/math" xmlns:mc="${OFFICE}/markup-compatibility/2006" xmlns:v="urn:schemas-microsoft-com:vml"`;

/** An XML part with the names Word and PowerPoint use. */
export const part = (name: string, root: string, inside: string, before = ''): Part => ({ name, data: `${XML}${before}<${root} ${NAMES}>${inside}</${root}>` });
/** [id, kind, where, is it outside the file] */
export type Link = [string, string, string, boolean?];
export const links = (of: string, all: Link[]): Part => ({
  name: of.replace(/([^/]*)$/, '_rels/$1.rels'),
  data: `${XML}<Relationships xmlns="${OFFICE}/package/2006/relationships">${all.map(([id, kind, to, outside]) => `<Relationship Id="${id}" Type="${OFFICE}/officeDocument/2006/relationships/${kind}" Target="${to}"${outside ? ' TargetMode="External"' : ''}/>`).join('')}</Relationships>`,
});
const types = (main: string, type: string): Part => ({ name: '[Content_Types].xml', data: `${XML}<Types xmlns="${OFFICE}/package/2006/content-types"><Override PartName="/${main}" ContentType="application/${type}.main+xml"/></Types>` });

const TYPES = { docx: 'vnd.openxmlformats-officedocument.wordprocessingml.document', pptx: 'vnd.openxmlformats-officedocument.presentationml.presentation' };

/** A Word file with this body. */
export function docx(body: string, o: { links?: Link[]; parts?: Part[]; type?: string; before?: string } = {}): Buffer {
  return zip([types('word/document.xml', o.type ?? TYPES.docx), links('', [['r1', 'officeDocument', 'word/document.xml']]), links('word/document.xml', o.links ?? []), part('word/document.xml', 'w:document', `<w:body>${body}</w:body>`, o.before), ...(o.parts ?? [])]);
}
export const p = (text: string, style = '', more = ''): string => `<w:p>${style || more ? `<w:pPr>${style && `<w:pStyle w:val="${style}"/>`}${more}</w:pPr>` : ''}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

/** A PowerPoint file: what is on each slide, and its speaker notes. */
export function pptx(slides: Array<{ shapes: string; notes?: string; hidden?: true }>): Buffer {
  return zip([
    types('ppt/presentation.xml', TYPES.pptx), links('', [['r1', 'officeDocument', 'ppt/presentation.xml']]),
    // The order is the one the presentation says, not the one of the names.
    part('ppt/presentation.xml', 'p:presentation', `<p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="s${i}"/>`).join('')}</p:sldIdLst>`),
    links('ppt/presentation.xml', slides.map((_, i) => [`s${i}`, 'slide', `slides/slide${slides.length - i}.xml`])),
    ...slides.flatMap((s, i) => {
      const name = `ppt/slides/slide${slides.length - i}.xml`, slide = part(name, 'p:sld', `<p:cSld><p:spTree>${s.shapes}</p:spTree></p:cSld>`);
      if (s.hidden) slide.data = String(slide.data).replace('<p:sld ', '<p:sld show="0" ');
      return [slide, links(name, s.notes ? [['n', 'notesSlide', `../notesSlides/n${i}.xml`]] : []), ...(s.notes ? [part(`ppt/notesSlides/n${i}.xml`, 'p:notes', `<p:cSld><p:spTree>${shape(s.notes, 'type="body"')}${shape('7', 'type="sldNum"')}</p:spTree></p:cSld>`)] : [])];
    }),
  ]);
}
/** `place`: what a placeholder is for. Lines that begin with a tab are one level down. */
export const shape = (text: string, place?: string): string => `<p:sp><p:nvSpPr><p:nvPr>${place === undefined ? '' : `<p:ph ${place}/>`}</p:nvPr></p:nvSpPr><p:txBody>${text.split('\n').map((l) => `<a:p>${l.startsWith('\t') ? '<a:pPr lvl="1"/>' : ''}<a:r><a:t>${l.trim()}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp>`;

export interface Line { text: string; x?: number; y: number; size?: number }

/** A PDF with lines of text at places. `pictures`: how many it has. `marks`: what is written onto its first page, as PDF has it.
 * `unknown`: a letter whose sign only the font knows. `raw`: a page's content as it is, already packed. */
export function pdf(pages: Array<Line[] | { raw: Buffer }>, o: { pictures?: number; encrypt?: boolean; marks?: string; unknown?: string } = {}): Buffer {
  const objects: Buffer[] = [], obj = (...data: Array<string | Buffer>) => objects.push(Buffer.concat(data.map((d) => Buffer.from(d as string, 'latin1'))));
  const first = 4 + (o.pictures ?? 0);
  obj('<</Type/Catalog/Pages 2 0 R>>');
  obj(`<</Type/Pages/Count ${pages.length}/Kids[${pages.map((_, i) => `${first + 2 * i} 0 R`).join(' ')}]>>`);
  obj(`<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding${o.unknown ? `/ToUnicode ${first + 2 * pages.length} 0 R` : ''}>>`);
  for (let i = 0; i < (o.pictures ?? 0); i++) obj('<</Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Length 1>>stream\n\0\nendstream');
  pages.forEach((page, i) => {
    obj(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F 3 0 R>>>>/Contents ${first + 2 * i + 1} 0 R${o.marks && !i ? `/Annots[${o.marks}]` : ''}>>`);
    const raw = 'raw' in page, data = raw ? page.raw : Buffer.from(page.map((l) => `BT /F ${l.size ?? 11} Tf ${l.x ?? 72} ${l.y} Td (${l.text.replace(/[\\()]/g, '\\$&')}) Tj ET\n`).join(''), 'latin1');
    obj(`<<${raw ? '/Filter/FlateDecode' : ''}/Length ${data.length}>>stream\n`, data, '\nendstream');
  });
  if (o.unknown) {
    const map = `begincmap\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n1 beginbfchar\n<${o.unknown.charCodeAt(0).toString(16)}> <E123>\nendbfchar\nendcmap`;
    obj(`<</Length ${map.length}>>stream\n${map}\nendstream`);
  }
  if (o.encrypt) obj(`<</Filter/Standard/V 1/R 2/P -4/O<${'41'.repeat(32)}>/U<${'42'.repeat(32)}>>>`);
  let at = 9;
  const places: number[] = [], out = [Buffer.from('%PDF-1.4\n')];
  objects.forEach((data, i) => { const all = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), data, Buffer.from('\nendobj\n')]); places.push(at); at += all.length; out.push(all); });
  out.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${places.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size ${objects.length + 1}/Root 1 0 R/ID[<00><00>]${o.encrypt ? `/Encrypt ${objects.length} 0 R` : ''}>>\nstartxref\n${at}\n%%EOF`));
  return Buffer.concat(out);
}
