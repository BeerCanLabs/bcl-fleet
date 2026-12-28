// One line of JSON for each request and each server error, on standard error. A line never holds what a person sent or
// who they are: the address is written as the access table names it, without ids or a query, and an error is written by
// its name, its code and the places in the code it came through, without its message, which can quote a request or a path.

export type LogEntry = { event: string } & Record<string, string | number | string[] | undefined>;

export function writeLog(entry: LogEntry): void {
  process.stderr.write(JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
}

export function errorEntry(err: unknown, request: { id: string; method: string; route: string }): LogEntry {
  const e = err as { name?: unknown; code?: unknown; syscall?: unknown; stack?: unknown };
  const word = (v: unknown) => (typeof v === 'string' && /^[\w.-]{1,80}$/.test(v) ? v : undefined);
  // Only the frames, by file name: the lines before them repeat the message.
  const frames = String(e?.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 8)
    .map((l) => l.trim().replace(/\(?(?:file:\/\/)?\/\S*\/([^/\s]+?)\)?$/, '$1'));
  return { event: 'error', ...request, error: word(e?.name), code: word(e?.code), syscall: word(e?.syscall), frames };
}
