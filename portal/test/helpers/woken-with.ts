// What an agent can read of a wake: the message, and the data written in it. Fields beside the message do not reach the model,
// so a test reads them only from here.
export function wokenWith(input: Record<string, any>): Record<string, any> {
  const [text, rest] = String(input.message).split('\n\nThe data this message names, as JSON:\n\n```json\n');
  const data = rest === undefined ? {} : JSON.parse(rest.slice(0, rest.lastIndexOf('\n```\n'))) as Record<string, any>;
  return { ...data, source: input.source, startKey: input.startKey, message: text };
}
