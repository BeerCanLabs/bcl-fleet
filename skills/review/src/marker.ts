/**
 * The machine-readable record at the end of a fleet comment. One contract for every kind of record: the text holds
 * exactly one, alone on its last line. Whoever reads it also checks what it is about (pull request and head, or epic
 * and text). The Python twin the packaged skills run is skills/review/fleet_markers.py; keep the two alike.
 */
export const HEAD_SHA = /^[0-9a-f]{40}$/;

const OPENER = /<!--[ \t\n\r\f\v]*fleet-/gi;

/** Text somebody else wrote (a model, a file name, a heading) can never open an HTML comment in a fleet comment. */
export function escapeComments(text: string): string {
  return text.replace(/<!/g, '&lt;!');
}

/** Collapse a value to one line, so it cannot start a heading, a list item or a record of its own. */
export function oneLine(text: string): string {
  return text.replace(/[ \t\n\r\f\v\u00a0\u2028\u2029]+/g, ' ').trim();
}

export function formatMarker(name: string, body: object): string {
  const json = JSON.stringify(body).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return `<!-- ${name} ${json} -->`;
}

/** A fleet comment: the report with every comment opener escaped, then the one record on the last line. */
export function withMarker(report: string, marker: string): string {
  return `${escapeComments(report)}\n\n${marker}`;
}

/** The record named `name`, or null unless it is the text's only fleet record and stands alone on the last line. */
export function readMarker(text: string, name: string): Record<string, unknown> | null {
  if ((text.match(OPENER) ?? []).length !== 1) return null;
  const last = text.replace(/[ \t\n\r\f\v]+$/, '').split(/\r?\n/).at(-1)!;
  const open = `<!-- ${name} {`;
  if (!last.startsWith(open) || !last.endsWith('} -->')) return null;
  try {
    const value = JSON.parse(last.slice(open.length - 1, -' -->'.length)) as Record<string, unknown>;
    return value.v === 1 ? value : null;
  } catch {
    return null;
  }
}
