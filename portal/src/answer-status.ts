// The status of an answer that says why something did not work. A proxy in front of the factory, such as Cloudflare, replaces
// the body of every 502 and 504 with its own text, so the reason would be lost (docs/calls.md, "When a call did not work").

/** What is sent for it: never a status whose body a proxy throws away. */
export const sentStatus = (status: number): number => (status === 502 || status === 504 ? 503 : status);

/** 503 when trying again later can help, which the reason says itself; else 409: a person has to change something first. */
export function whyStatus(reason = ''): 409 | 503 {
  if (/\bHTTP 4(?!08|29)\d\d\b/.test(reason)) return 409;
  return /\b(did not answer|no answer|did not say|could not be (?:read|reached)|in a moment|try again later|HTTP (?:408|429|5\d\d))\b/i.test(reason) ? 503 : 409;
}
