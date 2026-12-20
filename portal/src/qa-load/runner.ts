import type { Sample } from './metrics.ts';

export interface RunRequest {
  target_url: string;
  vus: number;
  duration_seconds: number;
  rps: number;
  requests: number | null;
  timeout_ms: number;
  fetchImpl?: typeof fetch;
}

async function oneRequest(url: string, timeout_ms: number, fetchImpl: typeof fetch): Promise<Sample> {
  const start = performance.now();
  try {
    const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeout_ms) });
    const latency_ms = performance.now() - start;
    const ok = res.status >= 200 && res.status < 400;
    return { latency_ms, ok, status: res.status };
  } catch {
    return { latency_ms: performance.now() - start, ok: false, status: 0 };
  }
}

class RateGate {
  private next = 0;
  private readonly gapMs: number;
  constructor(rps: number) {
    this.gapMs = 1000 / rps;
  }
  async wait(): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.next);
    this.next = slot + this.gapMs;
    const delay = slot - now;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  }
}

/** Drive GET traffic at the preview URL. Smoke uses a fixed request count; load and performance use duration. */
export async function runTraffic(req: RunRequest): Promise<Sample[]> {
  const fetchImpl = req.fetchImpl ?? fetch;
  const samples: Sample[] = [];
  const gate = new RateGate(req.rps);

  if (req.requests !== null) {
    for (let i = 0; i < req.requests; i++) {
      await gate.wait();
      samples.push(await oneRequest(req.target_url, req.timeout_ms, fetchImpl));
    }
    return samples;
  }

  const end = Date.now() + req.duration_seconds * 1000;
  const worker = async () => {
    while (Date.now() < end) {
      await gate.wait();
      if (Date.now() >= end) break;
      samples.push(await oneRequest(req.target_url, req.timeout_ms, fetchImpl));
    }
  };
  await Promise.all(Array.from({ length: req.vus }, () => worker()));
  return samples;
}
