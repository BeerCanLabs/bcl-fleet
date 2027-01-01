// A PRD sent as a file: what is read of it, what the person is told, and what is refused. The files are made here
// (scripts/make-prd-files.ts), and read by the same programs as in the portal's image.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { deflateSync } from 'node:zlib';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { FairUse, PERSON_LIMITS } from '../src/fair-use.ts';
import { MAX_PRD_FILE_BYTES, PrdFileError, PrdFileReader, prdFiles } from '../src/intake/prd-file.ts';
import { ArchieIntakeStore, MAX_PRD_CHARS } from '../src/intake/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { MemorySessionStore } from '../src/session.ts';
import { docx, p, part, pdf, pptx, shape, zip, type Link } from '../scripts/make-prd-files.ts';

const read = async (name: string, bytes: Buffer, by = prdFiles) => by.read({ name, bytes });
const refusal = async (name: string, bytes: Buffer, by = prdFiles): Promise<string> => {
  try { await read(name, bytes, by); } catch (err) {
    assert.ok(err instanceof PrdFileError, String(err));
    assert.match(err.errors[0]!, /paste the text|a part of it|Try again in a minute/i, 'says what to do');
    return `${err.code}: ${err.errors[0]}`;
  }
  throw new Error(`${name} was read`);
};

const PICTURE = '<w:p><w:r><w:drawing><a:graphic><a:graphicData><pic:pic/></a:graphicData></a:graphic></w:drawing></w:r></w:p>';
const CHART = '<w:p><w:r><w:drawing><a:graphic><a:graphicData><c:chart r:id="c1"/></a:graphicData></a:graphic></w:drawing></w:r></w:p>';
const STYLES: Link = ['s', 'styles', 'styles.xml'], LISTS: Link = ['n', 'numbering', 'numbering.xml'];
const styles = part('word/styles.xml', 'w:styles', [
  ['T', 'Title', ''], ['H1', 'heading 1', ''], ['H2', 'heading 2', ''], ['Mine', 'Our heading', '<w:basedOn w:val="H2"/>'], ['LB2', 'List Bullet 2', '<w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr>'],
].map(([id, name, more]) => `<w:style w:styleId="${id}"><w:name w:val="${name}"/>${more}</w:style>`).join(''));
const numbering = part('word/numbering.xml', 'w:numbering', ['bullet', 'decimal'].map((f, n) => `<w:abstractNum w:abstractNumId="${n}">${[0, 1].map((l) => `<w:lvl w:ilvl="${l}"><w:start w:val="1"/><w:numFmt w:val="${f}"/></w:lvl>`).join('')}</w:abstractNum>`).join('')
  + '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>');
const li = (text: string, list: number, level = 0) => p(text, '', `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${list}"/></w:numPr>`);
const row = (...cells: string[]) => `<w:tr>${cells.map((c) => `<w:tc>${c}</w:tc>`).join('')}</w:tr>`;

test('a Word file keeps its headings, lists, tables and links in the order they are read', async () => {
  const file = docx([
    p('Order tracking', 'T'), p('Goals', 'H1'), p('People see &amp; follow their orders.'), li('One', 1), li('Inside', 1, 1), p('By style', 'LB2'), li('First', 2), li('Second', 2), li('Deeper', 2, 1), li('Third', 2),
    p('Scope', 'Mine'), `<w:tbl>${row(p('Who'), p('What | why'))}${row(p('Pat') + p('Lee'), p('Orders'))}</w:tbl>`,
    '<w:p><w:r><w:t xml:space="preserve">See </w:t></w:r><w:hyperlink r:id="l"><w:r><w:t>the design</w:t></w:r></w:hyperlink><w:r><w:t xml:space="preserve"> and a note</w:t></w:r><w:r><w:footnoteReference w:id="4"/></w:r></w:p>',
  ].join(''), {
    links: [STYLES, LISTS, ['l', 'hyperlink', 'https://design.example/x', true], ['f', 'footnotes', 'footnotes.xml']],
    parts: [styles, numbering, part('word/footnotes.xml', 'w:footnotes', `<w:footnote w:id="4">${p('Only in May.')}</w:footnote>`)],
  });
  const { text, note } = await read('C:\\Users\\pat\\Order PRD.docx', file);
  assert.equal(text, `# Order tracking

# Goals

People see & follow their orders.

- One
  - Inside
  - By style
1. First
2. Second
  1. Deeper
3. Third

## Scope

| Who | What \\| why |
| --- | --- |
| Pat / Lee | Orders |

See [the design](https://design.example/x) and a note[^4]

[^4]: Only in May.`);
  assert.deepEqual(note, { name: 'Order PRD.docx', kind: 'docx', characters: text.length, words: note.words, notes: [] });
  assert.ok(note.words > 25 && note.words < 45, String(note.words));
});

test('a Word file: what is not read is said, and a text box is read once', async () => {
  const box = '<w:p><w:r><mc:AlternateContent><mc:Choice><w:drawing><w:txbxContent>' + p('In a box') + '</w:txbxContent></w:drawing></mc:Choice><mc:Fallback><w:pict><w:txbxContent>' + p('In a box') + '</w:txbxContent></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>';
  const changed = '<w:p><w:del><w:r><w:delText>gone</w:delText></w:r></w:del><w:ins><w:r><w:t>new</w:t></w:r></w:ins><w:r><w:rPr><w:vanish/></w:rPr><w:t>unseen</w:t></w:r><w:r><w:rPr><w:strike/></w:rPr><w:t>dropped</w:t></w:r></w:p>';
  const { text, note } = await read('a.docx', docx(p('Goal') + PICTURE + PICTURE + CHART + box + changed, {
    links: [['h', 'header', 'header1.xml'], ['c', 'comments', 'comments.xml']],
    parts: [part('word/header1.xml', 'w:hdr', p('Secret plan')), part('word/comments.xml', 'w:comments', `<w:comment>${p('Really?')}</w:comment>`)],
  }));
  assert.equal(text, 'Goal\n\nIn a box\n\nnew~~dropped~~');
  assert.deepEqual(note.notes, [
    'The file has 2 pictures and 1 chart, which were not read. If Archie needs what they show, write it in the PRD.', '1 comment in the margin was not read.',
    'The header and footer of the pages were not read.', 'Hidden text was not read.', 'The file has tracked changes. It was read as if they were all accepted.',
  ]);
});

test('a PowerPoint file: each slide with its title, points, table and speaker notes, in the order of the show', async () => {
  const table = '<p:graphicFrame><a:graphic><a:graphicData><a:tbl>' + [['Who', 'What'], ['Pat', 'Orders']].map((r) => `<a:tr>${r.map((c) => `<a:tc><a:txBody><a:p><a:r><a:t>${c}</a:t></a:r></a:p></a:txBody></a:tc>`).join('')}</a:tr>`).join('') + '</a:tbl></a:graphicData></a:graphic></p:graphicFrame>';
  const { text, note } = await read('deck.PPTX', pptx([
    { shapes: shape('Ends the day', 'type="body"') + shape('Why', 'type="ctrTitle"') + shape('12', 'type="sldNum"') + shape('Beside it'), notes: 'Say it slowly.' },
    { shapes: shape('What', 'type="title"') + shape('Track\n\tOn a phone', 'idx="1"') + `<p:grpSp>${table}</p:grpSp><p:pic/>`, hidden: true },
  ]));
  assert.equal(text, `## Slide 1: Why

- Ends the day

Beside it

Speaker notes:

Say it slowly.

## Slide 2: What (hidden)

- Track
  - On a phone

| Who | What |
| --- | --- |
| Pat | Orders |`);
  assert.deepEqual(note.notes, ['The file has 1 picture, which was not read. If Archie needs what it shows, write it in the PRD.']);
});

test('a PDF: headings by their size, joined lines, lists and rows, and the pages without text are named', async () => {
  const { text, note } = await read('a.pdf', pdf([
    [{ text: 'Order tracking', y: 720, size: 24 }, { text: 'People want to see where', y: 680 }, { text: 'their orders are.', y: 666 }, { text: '\x95 One', y: 640 }, { text: '\x95 Two', y: 626 },
      { text: 'Who', y: 600 }, { text: 'What', x: 300, y: 600 }, { text: 'Pat', y: 586 }, { text: 'Orders (all)', x: 300, y: 586 }],
    [], [{ text: 'The last page.', y: 700 }],
  ], { pictures: 1 }));
  assert.equal(text, '# Order tracking\n\nPeople want to see where their orders are.\n\n- One\n- Two\n\n| Who | What |\n| Pat | Orders (all) |\n\nThe last page.');
  assert.match(note.notes.join('\n'), /^The file has 1 picture, which was not read.*\nThere is no text that can be read on page 2\. It may be scanned\.\nA PDF does not say what is a heading/);
});

test('Markdown and plain text stay as they are, also as Windows writes them', async () => {
  const md = '---\nkind: prd\n---\n# Größe\n\n- one';
  assert.equal((await read('a.md', Buffer.from('\ufeff' + md))).text, md);
  assert.equal((await read('a.txt', Buffer.from('\ufeff' + md.replaceAll('\n', '\r\n'), 'utf16le'))).text, md);
  assert.match(await refusal('a.txt', Buffer.from('Gr\xf6\xdfe', 'latin1')), /^prd_file_type: .*choose the encoding UTF-8/);
});

test('each file that cannot be read is refused with the reason and what to do', async () => {
  const good = docx(p('Goal')), ole = Buffer.from('d0cf11e0a1b11ae1', 'hex'), cases: Array<[string, Buffer, RegExp]> = [
    ['a.doc', ole, /^prd_file_old_format: .*Save it as \.docx in Word/],
    ['a.ppt', ole, /^prd_file_old_format: .*Save it as \.pptx in PowerPoint/],
    ['a.docx', Buffer.concat([ole, Buffer.from('EncryptedPackage', 'utf16le')]), /^prd_file_locked: .*without the password/],
    ['a.pdf', pdf([[{ text: 'x', y: 1 }]], { encrypt: true }), /^prd_file_locked/],
    ['a.docx', zip([{ name: 'word/document.xml', data: 'x', flags: 1 }]), /^prd_file_locked/],
    ['a.pdf', pdf([[], []], { pictures: 2 }), /^prd_file_no_text: .*probably a scan/],
    ['a.docx', docx(PICTURE), /^prd_file_no_text/],
    ['a.pptx', pptx([{ shapes: '<p:pic/>' }]), /^prd_file_no_text/],
    ['a.txt', Buffer.alloc(0), /^prd_file_no_text: The file is empty/],
    ['a.xlsx', good, /^prd_file_type: .*this is a \.xlsx file/],
    ['prd', good, /^prd_file_type: .*without such an ending/],
    ['a.pdf', good, /^prd_file_type: .*named \.pdf, but it is another kind/],
    ['a.docx', pdf([]), /^prd_file_type: .*but it is a PDF/],
    ['a.pptx', good, /^prd_file_type: .*it is no PowerPoint file/],
    ['a.docx', zip([{ name: 'a.txt', data: 'hello' }]), /^prd_file_type: .*it is no Word file/],
    ['a.docx', docx(p('Goal'), { type: 'vnd.ms-word.document.macroEnabled' }), /^prd_file_type: .*holds macros/],
    ['a.txt', Buffer.from('a\0b'), /^prd_file_type/],
    ['a.docx', good.subarray(0, good.length - 60), /^prd_file_damaged: .*none of it was sent/],
    ['a.docx', Buffer.from('not a file'), /^prd_file_damaged/],
    ['a.docx', docx('<w:p><w:r>'), /^prd_file_damaged/],
    ['a.pdf', Buffer.from('%PDF-1.4\nnothing'), /^prd_file_damaged/],
    ['a.txt', Buffer.from('x'.repeat(MAX_PRD_CHARS + 1)), /^prd_file_too_long: .*400,000 characters/],
    ['a.docx', docx(p('word '.repeat(100_000))), /^prd_file_too_long/],
    ['a.pdf', pdf(Array.from({ length: 110 }, () => Array.from({ length: 40 }, (_, i) => ({ text: 'x'.repeat(100), y: 700 - i * 14 })))), /^prd_file_too_long/],
    ['a.txt', Buffer.alloc(MAX_PRD_FILE_BYTES + 1, 'x'), /^prd_file_too_large: .*10 MB/],
  ];
  for (const [name, bytes, says] of cases) assert.match(await refusal(name, bytes), says);
});

test('a small file that unpacks to a very large one is refused, whatever it says its size is', async () => {
  const started = Date.now(), huge = p('x') + ' '.repeat(40_000_000);
  assert.match(await refusal('a.docx', docx(huge)), /^prd_file_damaged: Unpacked/);
  const lies = zip([...['[Content_Types].xml', '_rels/.rels', 'word/document.xml'].map((name) => ({ name, data: huge, says: 100 }))]);
  assert.match(await refusal('a.docx', lies), /^prd_file_damaged/);
  assert.match(await refusal('a.docx', docx(p('x'), { parts: Array.from({ length: 5_001 }, (_, i) => ({ name: `m${i}`, data: '' })) })), /^prd_file_damaged: Unpacked/);
  assert.match(await refusal('a.docx', docx(p('x'), { parts: Array.from({ length: 6 }, (_, i) => ({ name: `m${i}`, data: Buffer.alloc(40_000_000) })) })), /^prd_file_damaged: Unpacked/);
  assert.match(await refusal('a.docx', docx('<w:sdt><w:sdtContent>'.repeat(50_000) + '</w:sdtContent></w:sdt>'.repeat(50_000))), /^prd_file_damaged/);
  // A PDF is unpacked by PDF.js, which keeps no count: the memory it may use ends it.
  const bomb = deflateSync(Buffer.alloc(1_500_000_000, ' '));
  assert.match(await refusal('a.pdf', pdf([{ raw: bomb }])), /^prd_file_(too_slow|damaged)/);
  assert.ok(Date.now() - started < 60_000);
});

test('XML with a document type is refused, so no entity grows and no file or address is read by one', async () => {
  for (const before of ['<!DOCTYPE x [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;">]>', '<!DOCTYPE x [<!ENTITY b SYSTEM "file:///etc/passwd">]>', '<!DOCTYPE x SYSTEM "http://127.0.0.1:1/x.dtd">']) {
    assert.match(await refusal('a.docx', docx(p(before.includes('ENTITY') ? '&b;' : 'x'), { before })), /^prd_file_damaged/, before);
  }
});

test('a part that is named like a way out of the folder is only looked up in the file', async () => {
  const { text } = await read('a.docx', docx(p('Goal'), { links: [['f', 'footnotes', '../../../../etc/passwd'], ['h', 'header', '/etc/passwd']], parts: [{ name: '../../escape.txt', data: 'x' }] }));
  assert.equal(text, 'Goal');
});

test('a reader that takes too long or too much memory is ended, and gets none of the portal\'s settings', async () => {
  const by = (code: string, o: object = {}) => new PrdFileReader({ command: () => ['python3', '-I', '-c', code], ...o }), file = docx(p('x'));
  const started = Date.now();
  assert.match(await refusal('a.docx', file, by('import time; time.sleep(60)', { timeoutMs: 400 })), /^prd_file_too_slow/);
  assert.ok(Date.now() - started < 10_000);
  if (process.platform === 'linux') {
    assert.match(await refusal('a.docx', file, by('x = bytearray(400_000_000); print("{\\"text\\": \\"ok\\"}")', { memoryKb: 200_000 })), /^prd_file_too_slow/);
    assert.match(await refusal('a.docx', file, by('open("/tmp/prd-file-test", "w").write("x" * 9999); print("{\\"text\\": \\"ok\\"}")')), /^prd_file_too_slow/);
  }
  process.env.PORTAL_TEST_SECRET = 'do-not-tell';
  try { assert.doesNotMatch((await read('a.docx', file, by('import json, os; print(json.dumps({"text": "x " + str(dict(os.environ))}))'))).text, /do-not-tell|PORTAL/); } finally { delete process.env.PORTAL_TEST_SECRET; }
  assert.match(await refusal('a.docx', file, new PrdFileReader({ command: () => ['/no/such/program'] })), /^prd_file_unreadable: .*Paste the text instead/);
});

test('only so many files are read at the same time, and more than may wait are told to try again', async () => {
  const by = new PrdFileReader({ command: () => ['python3', '-I', '-c', 'import time; time.sleep(0.5); print("{\\"text\\": \\"ok\\"}")'], atOnce: 1, maxWaiting: 1 });
  const all = await Promise.allSettled(['a', 'b', 'c'].map((n) => read(`${n}.docx`, docx(p('x')), by)));
  assert.deepEqual(all.map((r) => r.status), ['fulfilled', 'fulfilled', 'rejected']);
  assert.match(String((all[2] as PromiseRejectedResult).reason), /prd_file_busy/);
  assert.equal((await read('d.docx', docx(p('x')), by)).text, 'ok');
});

// ---- Through the portal.

const PRD_MD = readFileSync(new URL('../../process/templates/examples/prd.example.md', import.meta.url), 'utf8');

async function portal(o: { basePath?: string; fairUse?: FairUse } = {}) {
  const intake = new ArchieIntakeStore(), registry = new InMemoryProductRegistry();
  const server = createPortal({ registry, configs: new InMemoryConfigStore(), adminSettings: new InMemoryAdminSettingsStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'tester', sessions: new MemorySessionStore(), intake, isAdmin: () => false, ...o });
  await new Promise<void>((r) => { server.listen(0, r); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${o.basePath ?? ''}`;
  const signIn = async (principal: string) => (await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ principal, returnTo: '/ui/products' }), redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
  const cookie = await signIn('pat.po');
  const made = await fetch(base + '/api/products', { method: 'POST', headers: { cookie }, body: JSON.stringify({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl.lee', pm: 'pat.po', team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }] }) });
  assert.equal(made.status, 201);
  const form = (prd: string, name?: string, bytes?: Buffer) => { const f = new FormData(); f.set('prd', prd); f.set('file', new Blob([new Uint8Array(bytes ?? Buffer.alloc(0))]), name ?? ''); return f; };
  return {
    base, intake, signIn, cookie, form, close: () => server.close(),
    page: (body: FormData, headers: Record<string, string> = {}) => fetch(base + '/ui/products/widget-shop/prd', { method: 'POST', headers: { cookie, ...headers }, body, redirect: 'manual' }),
    call: async (body: unknown) => { const r = await fetch(base + '/portal-api/products/widget-shop/prd', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; },
  };
}
const wordPrd = docx(p('Goal'));

test('on the page: a file or text, with what was read shown after it, below a base path too', async () => {
  for (const basePath of ['', '/fleet']) {
    const w = await portal({ basePath });
    try {
      const product = await (await fetch(w.base + '/ui/products/widget-shop', { headers: { cookie: w.cookie } })).text();
      assert.match(product, new RegExp(`action="${basePath}/ui/products/widget-shop/prd" enctype="multipart/form-data"`));
      assert.match(product, /<label for="prd-file">[^<]+<input type="file" id="prd-file" name="file" accept="\.docx,\.pptx,\.pdf,\.md,\.txt" aria-describedby="prd-file-hint">/);
      assert.match(product, /id="prd-file-hint">Word \(\.docx\), PowerPoint \(\.pptx\), PDF, \.md or \.txt, up to 10 MB/);
      assert.doesNotMatch(product, /<textarea[^>]* required/, 'the file alone is enough');

      const sent = await w.page(w.form('', '<b>plan</b>.md', Buffer.from(PRD_MD)));
      assert.equal(sent.status, 303);
      const opened = await (await fetch(new URL(sent.headers.get('location')!, w.base), { headers: { cookie: w.cookie } })).text();
      assert.match(opened, /id="prd-read".*[\d,]+ words \([\d,]+ characters\) were read from b&gt;\.md, a Markdown file/s);
      assert.match(opened, /Customers can self-serve their orders/);
      assert.equal((await w.page(w.form(PRD_MD))).status, 303, 'only text');
    } finally { w.close(); }
  }
});

test('on the page: a refusal is on the page, and the pasted text is still there', async () => {
  const w = await portal();
  try {
    for (const [body, status, says] of [
      [w.form('my text', 'a.docx', wordPrd), 400, /role="alert">There is a file and pasted text.*>my text<\/textarea>/s],
      [w.form('', 'a.doc', Buffer.from('d0cf11e0', 'hex')), 400, /role="alert">This is a file of the old kind/],
      [w.form(''), 400, /role="alert">paste a PRD or choose a file/],
      [w.form('', 'a.docx', Buffer.alloc(MAX_PRD_FILE_BYTES + 1, 1)), 413, /role="alert">The file is larger than 10 MB/],
      [w.form('', 'a.docx', Buffer.alloc(16_000_000, 1)), 413, /role="alert">The file is larger than 10 MB/],
    ] as const) {
      const r = await w.page(body), text = await r.text();
      assert.equal(r.status, status, text.slice(0, 300));
      assert.match(text, says);
    }
    assert.equal((await w.page(w.form(PRD_MD), { origin: 'https://elsewhere.example' })).status, 403, 'from another site');
    assert.deepEqual(w.intake.listForProduct('widget-shop', 'pat.po'), []);
  } finally { w.close(); }
});

test('by a call: the text that was read is what is stored, and a refusal has a code', async () => {
  const w = await portal();
  try {
    const file = (name: string, bytes: Buffer) => ({ file: { name, contentBase64: bytes.toString('base64') } });
    const md = await w.call(file('prd.md', Buffer.from(PRD_MD)));
    assert.equal(md.status, 201);
    assert.equal(md.body.session.prd, PRD_MD.trim());
    assert.deepEqual(Object.keys(md.body.session.file), ['name', 'kind', 'characters', 'words', 'notes']);
    for (const [body, status, error] of [
      [{ ...file('a.docx', wordPrd), prd: 'x' }, 400, 'prd_file_and_text'], [{ file: 'x' }, 400, 'prd_file_invalid'], [{ file: { name: 'a.docx', contentBase64: 'no base64!' } }, 400, 'prd_file_invalid'],
      [file('a.docx', Buffer.alloc(MAX_PRD_FILE_BYTES + 1)), 413, 'prd_file_too_large'], [{ file: { name: 'a.docx', contentBase64: 'A'.repeat(16_000_000) } }, 413, 'prd_file_too_large'],
      [{}, 400, 'prd_required'], [{ prd: 'x'.repeat(600_000) }, 413, 'body_too_large'], [file('a.txt', Buffer.from('token ghp_' + 'A'.repeat(36))), 400, 'secret_rejected'],
    ] as const) {
      const r = await w.call(body);
      assert.deepEqual([r.status, r.body.error], [status, error], JSON.stringify(r.body));
    }
    // A file close to the limit arrives.
    const big = await w.call(file('a.docx', docx(PICTURE, { parts: [{ name: 'word/media/a.png', data: randomBytes(9_900_000) }] })));
    assert.deepEqual([big.status, big.body.error], [400, 'prd_file_no_text']);
  } finally { w.close(); }
});

test('somebody who is not on the team is refused before the file is read, and no other call takes a larger body', async () => {
  const w = await portal();
  try {
    const cookie = await w.signIn('someone.else');
    for (const path of ['/portal-api/products/widget-shop/prd', '/ui/products/widget-shop/prd', '/portal-api/products/none/prd']) {
      // The body is announced and never sent: an answer means that nobody waited for it.
      const status = await new Promise((done, fail) => {
        const req = request(w.base + path, { method: 'POST', headers: { cookie, 'content-type': path.startsWith('/ui') ? 'multipart/form-data; boundary=x' : 'application/json', 'content-length': '12000000' } }, (res) => { done(res.statusCode); req.destroy(); });
        req.on('error', fail); req.flushHeaders();
      });
      assert.equal(status, 404, path);
    }
    const other = await fetch(w.base + '/portal-api/products/widget-shop/repo', { method: 'POST', headers: { cookie: w.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'x'.repeat(600_000) }) });
    assert.equal(other.status, 413);
  } finally { w.close(); }
});

test('files have an allowance of their own, so that they do not use up a person\'s day', async () => {
  const w = await portal({ fairUse: new FairUse({ person: { ...PERSON_LIMITS, files: { size: 20_000_000, perSecond: 0.001 } } }, () => 0) });
  try {
    const seen = [];
    for (let i = 0; i < 3; i++) seen.push((await w.page(w.form('', 'a.docx', Buffer.alloc(9_000_000, 1)))).status);
    assert.deepEqual(seen, [400, 400, 429]);
    assert.equal((await w.page(w.form(PRD_MD))).status, 303, 'text still goes');
  } finally { w.close(); }
});
