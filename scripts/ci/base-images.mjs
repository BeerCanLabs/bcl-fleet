// Every image the Dockerfiles in a folder pull, for scripts/ci/scan.sh and scripts/test/ci-config.test.ts.
//   node base-images.mjs <folder>   one line each, tab separated: unpinned|ships <Dockerfile> <image>
// "ships" is the base the last stage is built on, followed through earlier stages.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const PINNED = /^[^@\s]+@sha256:[0-9a-f]{64}$/;

/** By name (Dockerfile, Dockerfile.x, x.dockerfile, Containerfile) and by holding a FROM line. */
export function isDockerfile(path) {
  const name = basename(path).toLowerCase();
  return /^(docker|container)file([.-].*)?$|\.dockerfile$/.test(name) && !/\.(dockerignore|py|[cm]?[jt]sx?|md|txt|sh|json|ya?ml)$/.test(name) && /^\s*FROM\s/im.test(readFileSync(path, 'utf8'));
}

export function dockerfilesIn(folder, dir = folder) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === '.git' ? [] : dockerfilesIn(folder, path);
    return (e.isFile() || (e.isSymbolicLink() && existsSync(path) && statSync(path).isFile())) && isDockerfile(path) ? [relative(folder, path)] : [];
  }).sort();
}

/** One line for each instruction: comments and the text of heredocs are dropped, continued lines joined. */
function instructions(text) {
  const out = [];
  const ends = [];
  let joined = '';
  for (const raw of text.split(/\r?\n/)) {
    if (ends.length) {
      if ((ends[0].tabs ? raw.replace(/^\t+/, '') : raw) === ends[0].word) ends.shift();
      continue;
    }
    if (/^\s*(#|$)/.test(raw)) continue;
    if (/\\\s*$/.test(raw)) { joined += `${raw.replace(/\\\s*$/, '')} `; continue; }
    const line = joined + raw;
    joined = '';
    out.push(line);
    if (!/^\s*(ONBUILD\s+)?(RUN|COPY|ADD)\s/i.test(line)) continue;
    // A heredoc is a word of its own. "<<EOF" inside quotes or a sum is not one.
    const plain = line.replace(/(?<!<<-?)(["'])(?:\\.|(?!\1).)*\1/g, '""');
    for (const [, dash, , word] of plain.matchAll(/(?<=\s)\d?<<(-?)(["']?)([A-Za-z_][\w.-]*)\2(?=\s|$)/g)) ends.push({ word, tabs: dash === '-' });
  }
  if (joined) out.push(joined);
  // What follows would be hidden, so this is not guessed at.
  if (ends.length) throw new Error(`the text that ends with ${ends[0].word} has no end`);
  return out;
}

/** `pulls`: every image named. `ships`: the image under the last stage. */
export function imagesOf(text) {
  const stages = new Map();
  const pulls = new Set();
  let count = 0;
  let ships;
  // A name that is an earlier stage, by name or number, is not an image.
  const resolve = (name) => stages.get(name.toLowerCase());
  const syntax = /^#\s*syntax\s*=\s*(\S+)/im.exec(text);
  if (syntax) pulls.add(syntax[1]);
  for (const line of instructions(text)) {
    const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      const base = resolve(from[1]) ?? from[1];
      if (!resolve(from[1]) && base.toLowerCase() !== 'scratch') pulls.add(base);
      stages.set(String(count++), base);
      if (from[2]) stages.set(from[2].toLowerCase(), base);
      ships = base;
      continue;
    }
    if (/^\s*(ONBUILD\s+)?(COPY|ADD|RUN)\s/i.test(line)) for (const [, name] of line.matchAll(/--(?:from=|mount=\S*?\bfrom=)([^\s,]+)/gi)) if (!resolve(name)) pulls.add(name);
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
    let images;
    try {
      images = imagesOf(readFileSync(join(folder, file), 'utf8'));
    } catch (e) {
      console.error(`scan: not read: ${file}: ${e.message}`);
      process.exit(2);
    }
    const { pulls, ships } = images;
    for (const image of pulls.filter((i) => !isPinned(i))) console.log(`unpinned\t${file}\t${image}`);
    if (isPinned(ships)) console.log(`ships\t${file}\t${ships}`);
  }
}
