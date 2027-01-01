// Stops a build of the image that could not read a PRD sent as a file (portal/Dockerfile): one small file of each kind is read
// as the portal reads it, with the same limits. No network is needed.

import { prdFiles } from '../src/intake/prd-file.ts';
import { docx, p, pdf, pptx, shape } from './make-prd-files.ts';

for (const [name, bytes] of [
  ['a.docx', docx(p('Orders can be tracked'))], ['a.pptx', pptx([{ shapes: shape('Orders can be tracked', 'type="title"') }])], ['a.pdf', pdf([[{ text: 'Orders can be tracked', y: 700 }]])],
] as const) {
  const { text } = await prdFiles.read({ name, bytes });
  if (!text.includes('Orders can be tracked')) throw new Error(`${name} was read as: ${text}`);
}
console.log('check: Word, PowerPoint and PDF files are read');
