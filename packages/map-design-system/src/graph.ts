/** Dependency depth shared by every map check: 1 + the deepest dependency, or 1 with none. */

/** Depth of each id, or null when the dependencies form a cycle. Edges naming an unknown id are ignored. */
export function chainDepths(ids: string[], edges: Array<{ from: string; to: string }>): Map<string, number> | null {
  const depth = new Map(ids.map((id) => [id, 1]));
  const waiting = new Map(ids.map((id) => [id, 0]));
  const next = new Map<string, string[]>();
  for (const { from, to } of edges) {
    if (!depth.has(from) || !depth.has(to)) continue;
    waiting.set(to, waiting.get(to)! + 1);
    const list = next.get(from);
    if (list) list.push(to);
    else next.set(from, [to]);
  }
  const ready = [...waiting].filter(([, n]) => n === 0).map(([id]) => id);
  let done = 0;
  while (ready.length) {
    const id = ready.pop()!;
    done += 1;
    for (const to of next.get(id) ?? []) {
      depth.set(to, Math.max(depth.get(to)!, depth.get(id)! + 1));
      waiting.set(to, waiting.get(to)! - 1);
      if (waiting.get(to) === 0) ready.push(to);
    }
  }
  return done === depth.size ? depth : null;
}
