# qa-load

Tessa's smoke, load and performance checks. This slice of epic #21 runs HTTP checks against a
preview endpoint and posts a pull-request summary with p95 latency and error rate against the
thresholds.

The QA result contract (`qa-result`) is owned by the contract slice. This skill consumes that
name and emits a load-check fragment that maps into it.

Reference implementation: `portal/src/qa-load`. CLI:

```bash
node portal/src/qa-load/cli.ts suite --url http://127.0.0.1:PORT/health --allow-host 127.0.0.1
```

Defaults and hard caps live in `process/tunables.md` under `qa.load.*`. A target host that is not
on the preview allow-list is refused and no request is sent.
