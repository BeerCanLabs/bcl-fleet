// The pinned copy of the deploy tool that CI/CD deploy jobs run (docs/thanos-environments.md section 4a).
// The copy is this installation's own source. Its checksum is written into the job's definition, so a job runs
// exactly the tool it was created with, never one from a repository checkout.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const ROOT = join(import.meta.dirname, '..', '..');

export interface PackedTool { sha256: string; file: string; bytes: Buffer }

function toolFiles(): Array<{ path: string; body: Buffer }> {
  const read = (path: string) => ({ path, body: readFileSync(join(ROOT, path)) });
  const dir = (d: string) => readdirSync(join(ROOT, d)).filter((f) => f.endsWith('.ts')).sort().map((f) => read(d + '/' + f));
  return [
    { path: 'package.json', body: Buffer.from('{"private":true,"type":"module"}\n') },
    read('access/jwt.ts'), read('access/http.ts'), read('access/errors.ts'), read('access/factory-addon.ts'), read('thanos/cli.ts'), ...dir('thanos/src'), ...dir('thanos/templates'),
  ];
}

/** One ustar entry with fixed owner, mode and time, so the same source always gives the same bytes. */
function tarEntry(path: string, body: Buffer): Buffer {
  const h = Buffer.alloc(512);
  const octal = (v: number, len: number) => v.toString(8).padStart(len - 1, '0') + '\0';
  h.write(path, 0, 100);
  h.write(octal(0o644, 8), 100);
  h.write(octal(0, 8), 108);
  h.write(octal(0, 8), 116);
  h.write(octal(body.length, 12), 124);
  h.write(octal(0, 12), 136);
  h.write('        ', 148);
  h.write('0', 156);
  h.write('ustar\x0000', 257);
  h.write(octal(h.reduce((a, b) => a + b, 0), 7) + ' ', 148);
  return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

export function packTool(): PackedTool {
  const tar = Buffer.concat([...toolFiles().map((f) => tarEntry(f.path, f.body)), Buffer.alloc(1024)]);
  const bytes = gzipSync(tar, { level: 9 });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { sha256, file: toolFileName(sha256), bytes };
}

export function toolFileName(sha256: string): string { return 'thanos-' + sha256 + '.tgz'; }
