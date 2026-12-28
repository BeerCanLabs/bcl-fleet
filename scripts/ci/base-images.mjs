// Every image the Dockerfiles in a folder pull, for scripts/ci/scan.sh and scripts/test/ci-config.test.ts.
//   node base-images.mjs <folder>   one line each, tab separated: unpinned|ships <Dockerfile> <image>
// "ships" is the base the last stage is built on, followed through earlier stages.
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const PINNED = /^[^@\s]+@sha256:[0-9a-f]{64}$/;

/** By name (Dockerfile, Dockerfile.x, x.dockerfile, Containerfile) and by holding a FROM line. */
export function isDockerfile(path) {
  const name = basename(path).toLowerCase();
  return /^(docker|container)file([.-].*)?$|\.dockerfile$/.test(name) && !name.endsWith('.dockerignore') && /^\s*FROM\s/im.test(readFileSync(path, 'utf8'));
}

export function dockerfilesIn(folder, dir = folder) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === '.git' ? [] : dockerfilesIn(folder, path);
    return e.isFile() && isDockerfile(path) ? [relative(folder, path)] : [];
  }).sort();
}

/** `pulls`: every image named. `ships`: the image under the last stage. */
export function imagesOf(text) {
  const stages = new Map();
  const pulls = new Set();
  let count = 0;
  let ships;
  // A name that is an earlier stage, by name or number, is not an image.
  const resolve = (name) => stages.get(name.toLowerCase());
  for (const line of text.replace(/\\\r?\n/g, ' ').split('\n')) {
    const syntax = /^#\s*syntax\s*=\s*(\S+)/i.exec(line);
    if (syntax) pulls.add(syntax[1]);
    const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      const base = resolve(from[1]) ?? from[1];
      if (!resolve(from[1]) && base.toLowerCase() !== 'scratch') pulls.add(base);
      stages.set(String(count++), base);
      if (from[2]) stages.set(from[2].toLowerCase(), base);
      ships = base;
      continue;
    }
    if (/^\s*(COPY|ADD|RUN)\s/i.test(line)) for (const [, name] of line.matchAll(/--(?:from=|mount=\S*?\bfrom=)([^\s,]+)/gi)) if (!resolve(name)) pulls.add(name);
  }
  return { pulls: [...pulls], ships };
}

export const isPinned = (image) => PINNED.test(image);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folder = process.argv[2];
  const files = dockerfilesIn(folder);
  if (!files.length) {
    console.error('scan: not read: there is no Dockerfile here');
    process.exit(2);
  }
  for (const file of files) {
    const { pulls, ships } = imagesOf(readFileSync(join(folder, file), 'utf8'));
    for (const image of pulls.filter((i) => !isPinned(i))) console.log(`unpinned\t${file}\t${image}`);
    if (isPinned(ships)) console.log(`ships\t${file}\t${ships}`);
  }
}
