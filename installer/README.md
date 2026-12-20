# installer/ — Tessa install path

Installs Tessa onto a factory through the factory API. This slice verifies the path against a local
factory double. It does not deploy to a live factory.

```
npm install
npm test
npm run typecheck
node src/cli.ts tessa install --url http://127.0.0.1:PORT --token double-session
```

The installer:

- admits Tessa, adopts `qa`, `qa-browser` and `qa-load`, and leaves `qa.model_tier` unset
- stores secret **reference names** only
- refuses a non-loopback factory URL unless `--allow-live` is passed
- is idempotent: a second install updates the same agent

Open decisions stay unset: where QA sits relative to review, whether a QA failure counts toward the
send-back limit, and which model Tessa runs on.
