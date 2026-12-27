// CPU time this process spends on some work, in milliseconds: the best of several runs. Unlike wall-clock time it does
// not count waiting for a processor, so tests that check speed also hold when many suites run at once.
export function cpuTime(work: () => void, runs = 5): number {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const start = process.cpuUsage();
    work();
    const used = process.cpuUsage(start);
    best = Math.min(best, (used.user + used.system) / 1000);
  }
  return best;
}
