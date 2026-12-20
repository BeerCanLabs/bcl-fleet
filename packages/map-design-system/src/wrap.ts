/** Deterministic text helpers. Same input always produces the same wrapped lines. */

export const FONT = "ui-sans-serif, 'Segoe UI', Helvetica, Arial, sans-serif";

export const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const charW = (size: number, bold = false) => size * (bold ? 0.62 : 0.56);

/** Greedy wrap. Long tokens split so a title never overflows its card. */
export function wrap(text: string, widthPx: number, size: number, bold = false): string[] {
  const max = Math.max(4, Math.floor(widthPx / charW(size, bold)));
  const lines: string[] = [];
  const pushWord = (word: string, cur: string): string => {
    if (!word) return cur;
    if (word.length > max) {
      if (cur) lines.push(cur);
      for (let i = 0; i < word.length; i += max) {
        const chunk = word.slice(i, i + max);
        if (i + max < word.length) lines.push(chunk);
        else return chunk;
      }
      return '';
    }
    if (!cur) return word;
    if ((cur + ' ' + word).length <= max) return cur + ' ' + word;
    lines.push(cur);
    return word;
  };
  let cur = '';
  for (const word of text.split(/\s+/).filter(Boolean)) cur = pushWord(word, cur);
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

export function textBlockHeight(lines: string[], lineH: number): number {
  return Math.max(1, lines.length) * lineH;
}
