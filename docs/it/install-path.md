# The one fleet install path

This page defines the single install path that puts the BCL Fleet on a BCL Agent Factory. It is the intent the
installer code is built to match, under the GA intent in [ga.md](ga.md): one install path, the six fleet agents
running with access to LLMs, each with its own GitHub App, and Chuck Finley confirmed as available from the
factory house staff.

## The one command

```sh
node installer/src/cli.ts fleet install --url <factory-url> --answers <file>
```

[install.md](install.md) has the steps: the answers, the plan, the install and the approval. The factory URL is
`https`, or `http` to a loopback address for a local factory. `node fleet/cli.ts <factory-url>` is a short form of the same
install: it takes only the factory URL, asks nothing and uses the defaults.

It works the same way whether the factory runs in AWS or in GCP. It uses only the factory's HTTP API, discovered
from the factory URL. It never calls a cloud provider, never needs cloud credentials, and assumes nothing about
where the factory runs. (Installing the factory itself on GCP is tracked separately.)

Sign-in: the command discovers how the factory authenticates. It uses a session already held
(`FACTORY_TOKEN` or `FACTORY_OPERATOR_TOKEN`), or signs in interactively as a factory admin. The signed-in
person must be allowed to admit agents. If not, the command says so and writes nothing.

**Interactive sign-in registers its client first (intent, December 22, 2026, [#181](https://github.com/BeerCanLabs/bcl-fleet/issues/181)).**
`node fleet/cli.ts` used to sign in with a device code under a fixed client id, `fleet-install`, that no factory
registers, so the factory answered `invalid_client` (HTTP 401) and the sign-in never started. On a terminal with no
session, `node fleet/cli.ts` now signs in the same way as `node installer/src/cli.ts fleet install`: through the
browser, on a loopback address (the factory login, or OAuth with PKCE), when the factory offers it, and with a device
code only when the factory offers nothing else. The OAuth and device-code sign-ins register a client with the
factory first (its registration endpoint) and use the client id the factory gives; no fixed client id is sent. The
browser sign-in does not depend on the factory's device authorization endpoint. The session is kept where the
installer keeps it, so the next run uses it. Every sign-in request that sends a code, a client or a token (client registration, the CLI token,
the token exchange, the device authorization and the device poll) refuses to follow a redirect, so none of them is
resent to another address.

**Sign-in for `factory fleet install`, `upgrade` and `status` (intent, December 20, 2026).** These commands,
and the same commands run as `node installer/src/cli.ts fleet ...`, never block on a sign-in prompt when they
run non-interactively (no terminal on standard input, for example in a script or CI). They use, in order, the
session the factory CLI hands them, `FACTORY_TOKEN` (or `FACTORY_OPERATOR_TOKEN`), and a session saved by an
earlier sign-in. With none of these, a non-interactive run fails promptly (exit 1) with a message that says the
factory session is missing and how to provide it: set `FACTORY_TOKEN`, or sign in once from a terminal with
`node installer/src/cli.ts fleet status --url <factory>` (or `factory login --url <factory>` when running
through the factory CLI). On a terminal, with no session, they may still sign in interactively as before.

On `main` at `4fb6d93`, `factory fleet status` and `factory fleet upgrade` run as
`node installer/src/cli.ts fleet ...` ignored `FACTORY_TOKEN` and, with no saved session, started the browser
sign-in and waited (still waiting when stopped after 8 seconds), even with `FACTORY_TOKEN` set.

On `main` since [PR #136](https://github.com/BeerCanLabs/bcl-fleet/pull/136) (merged December 20, 2026, 10:47 PM MST): `factory fleet install`,
`upgrade` and `status`, run as `node installer/src/cli.ts fleet ...`, use `FACTORY_TOKEN` (or
`FACTORY_OPERATOR_TOKEN`) when set, without saving it, and otherwise a saved sign-in. With neither, a run with
no terminal on standard input fails promptly (exit 1) and says the factory session is missing and how to
provide it; a run on a terminal may still sign in interactively. `node fleet/cli.ts <factory-url>` with no
token and no terminal also fails promptly with the same kind of message. Run on December 20, 2026 at about
10:19 PM MST against a local factory fake, with no saved session and no terminal: with `FACTORY_TOKEN` set,
`status` and `upgrade` finished (exit 0 and exit 4, parked on approvals); with no token, both exited 1 at once
with "the factory session is missing". On `main` at `4fb6d93` all four were still waiting at the browser
sign-in when stopped after 8 seconds.

When these commands run through the factory CLI as a configured command module, the factory CLI checks its own
sign-in before it loads the module and hands the module its session. With no factory CLI sign-in, the factory
CLI stops with "not signed in to <factory>. Run: factory login --url <factory>" and never reads
`FACTORY_TOKEN`. That check is in the factory CLI, not in fleet code, so fleet code cannot make
`factory fleet ...` use `FACTORY_TOKEN` in that case; run the module directly as
`node installer/src/cli.ts fleet ...` with `FACTORY_TOKEN` set instead.

**A failed skill adoption says why (intent, December 20, 2026).** When a skill adoption fails and the install
stops, `node fleet/cli.ts`, `factory fleet install` and `factory fleet upgrade` print which skill failed on
which agent, and the HTTP status and the factory's error, for example "Apply: failed (skill adoption
board-ops on acme-flow failed (HTTP 500, internal_error))", and exit 1. No token or secret is printed.
On `main` at `4fb6d93`, `node fleet/cli.ts` printed only "Signed in as ..." and exited 1, because the reason
was written only to the JSON report, which the one-command install does not print.

On `main` since [PR #136](https://github.com/BeerCanLabs/bcl-fleet/pull/136) (merged December 20, 2026, 10:47 PM MST): when the apply fails,
`node fleet/cli.ts` prints the apply result and its reason, for example "Apply: failed (skill adoption
board-ops on acme-flow failed (HTTP 500, internal_error)).", and `factory fleet install` and
`factory fleet upgrade` with `--json` print it on standard error too. The reason names the factory's error
when the factory gives one. Run on December 20, 2026 at about 10:19 PM MST with `node fleet/cli.ts` against a
local factory fake that refused the `board-ops` adoption on Flo with HTTP 500 `internal_error`: on `main` at
`4fb6d93` it printed only "Signed in as user:admin; admit-agents check passed." and exited 1; on #136 it
also printed the line above and exited 1.

Review of PR #136 (December 20, 2026): the factory's error is text the factory controls, and a factory
could repeat the token the command signed in with. Before the factory's error is put in the failure reason,
the token in use (`FACTORY_TOKEN`, `FACTORY_OPERATOR_TOKEN`, a saved sign-in, or the token `node fleet/cli.ts`
signed in with) is replaced with `[redacted:token]`, and so is any secret-shaped value. The same applies to the
factory's error in an open step for a refused `cloud-deploy` adoption. Before this fix, a local factory fake
that refused `board-ops` with HTTP 500 and an error naming the token printed that token in the failure reason
from `node fleet/cli.ts` and from `factory fleet install`, in text and `--json` output.

**Saved sign-in for `node fleet/cli.ts` (intent, December 21, 2026).** `node fleet/cli.ts <factory-url>` is the one install command, and a person who has already signed in with `factory login`, or with an earlier fleet sign-in, should not have to set `FACTORY_TOKEN` or sign in again to run it. When `FACTORY_TOKEN` and `FACTORY_OPERATOR_TOKEN` are not set, it uses a saved sign-in for that factory, in this order:

1. the session an earlier fleet sign-in saved for that factory (`session.json` in the fleet's own config folder for that factory, which `factory fleet install`, `upgrade` and `status` already use);
2. the key `factory login` saved for that factory in `~/.config/factory-cli/credentials.json` (or `$XDG_CONFIG_HOME/factory-cli/credentials.json`). The file maps each factory address to its key, and the factory address is matched by its origin (scheme and host, ignoring a trailing slash or path).

A token in the environment still comes first and is used as is. A saved sign-in is only read, never written, copied or printed, and a missing, unreadable or malformed file, or a file with no key for that factory, counts as no saved sign-in. With no token and no saved sign-in, the command behaves as before: on a terminal it signs in interactively, and with no terminal it fails promptly (exit 1) saying the factory session is missing. The message for a missing session also names the saved sign-in. When a skill adoption fails and the factory's error repeats the saved key, the key is replaced with `[redacted:token]`, as for the other tokens in use. On macOS, `factory login` keeps the key in the Keychain rather than in that file; reading the Keychain is not part of this change.

Review (December 21, 2026): `factory login` saves each key with the prefix `fk1:` in front of it (`fk1:` followed by the `fk_` key the factory issued), and the factory CLI removes that prefix before it sends the key as `Authorization: Bearer <key>`. The factory accepts a key only when it starts with `fk_`. `node fleet/cli.ts` must remove the `fk1:` prefix the same way before it uses a saved `factory login` key. An entry for that factory that does not start with `fk1:`, such as a Cloudflare Access sign-in kept in the same file, is not a `factory login` key and counts as no saved sign-in. A saved `session.json` holds the key without that prefix and is used as it is.

On #142 before its review fix, at `6f790eb`, run on December 21, 2026 at about 12:36 AM MST against a local factory fake behind a local proxy that, like the factory, refuses a Bearer key that does not start with `fk_`, with no `FACTORY_TOKEN`, no terminal, and a separate home folder: with only a `factory-cli/credentials.json` holding the `fk1:`-prefixed key for the fake, in the format `factory login` writes, `node fleet/cli.ts <fake-url>` sent the key with its prefix and exited 1 with "fleet install: whoami failed (HTTP 401)". With the same key saved without the prefix, it installed the fleet (exit 4, parked on approvals). The branch's own tests saved keys without the prefix, and the fake factory in the tests accepts any Bearer value, so they passed.

After this review fix, run on December 21, 2026 at about 12:38 AM MST in the same way: with only the `fk1:`-prefixed `factory login` key for the fake, `node fleet/cli.ts <fake-url>` sent the key without its prefix, signed in, and installed the fleet (exit 4, parked on approvals), without printing the key or copying it to `session.json`. When the fake refused the `board-ops` adoption with an error naming the saved key, both with and without its prefix, the failure reason showed `[redacted:token]` in place of the key. A credentials entry for the fake without the `fk1:` prefix, and an entry that is only `fk1:`, counted as no saved sign-in (exit 1, the factory session is missing). The saved `session.json`, the order of precedence, matching by origin, and the missing-session failure with no saved sign-in behaved as before this fix.

On `main` at `7201f71`, run on December 21, 2026 at about 12:27 AM MST against a local factory fake, with no `FACTORY_TOKEN`, no terminal, and a separate home folder: with only a `factory-cli/credentials.json` holding a key for the fake, and with only a saved `session.json` for the fake, `node fleet/cli.ts <fake-url>` exited 1 at once with "The factory session is missing ... no FACTORY_TOKEN is set." In the same homes, `node installer/src/cli.ts fleet install` used the saved `session.json` (exit 4, parked on approvals) but not the `factory-cli/credentials.json` key (exit 1, the factory session is missing).

On #142, run on December 21, 2026 at about 12:32 AM MST in the same way: with only the `factory-cli/credentials.json` key for the fake, and with only the saved `session.json` for the fake, `node fleet/cli.ts <fake-url>` signed in with the saved sign-in, installed the fleet (exit 4, parked on approvals), and did not print the key or copy it to `session.json`. With neither saved sign-in, it exited 1 at once with "The factory session is missing ... no FACTORY_TOKEN is set and no saved sign-in was found." When a local factory fake refused the `board-ops` adoption with an error naming the saved key, the failure reason showed `[redacted:token]` in place of that key.

**#142 is on `main`.** [PR #142](https://github.com/BeerCanLabs/bcl-fleet/pull/142) was merged on December 21, 2026 at 12:41 AM MST (reviewed head `4f70cbe`, merge commit `dac369f`). Since then, on `main`, `node fleet/cli.ts <factory-url>` uses a saved sign-in for that factory as described above.

**Saved sign-in for `node installer/src/cli.ts fleet ...` (intent, December 21, 2026).** `factory fleet install`, `upgrade` and `status`, run directly as `node installer/src/cli.ts fleet ...`, are the same install path as `node fleet/cli.ts`. A person who has signed in with `factory login` should not have to set `FACTORY_TOKEN` to run them either. When `FACTORY_TOKEN` and `FACTORY_OPERATOR_TOKEN` are not set, they use a saved sign-in for that factory in the same order as `node fleet/cli.ts` since #142:

1. the session an earlier fleet sign-in saved for that factory (`session.json`);
2. the key `factory login` saved for that factory in `~/.config/factory-cli/credentials.json` (or `$XDG_CONFIG_HOME/factory-cli/credentials.json`), matched by the factory's origin, with its `fk1:` prefix removed the same way the factory CLI removes it. An entry that does not start with `fk1:`, or that is only `fk1:`, is not a `factory login` key and counts as no saved sign-in.

A token in the environment still comes first and is used as is. A saved sign-in is only read, never written, copied or printed. A missing, unreadable or malformed file, or a file with no key for that factory, counts as no saved sign-in. With no token and no saved sign-in, the commands behave as before: on a terminal they sign in interactively, and with no terminal they fail promptly (exit 1) saying the factory session is missing. When a skill adoption fails and the factory's error repeats the saved key, with or without its `fk1:` prefix, the key is replaced with `[redacted:token]`. On macOS, `factory login` keeps the key in the Keychain rather than in that file; reading the Keychain is not part of this change. When these commands run through the factory CLI as `factory fleet ...`, the factory CLI still checks its own sign-in first, as described above.

On `main` at `dac369f`, run on December 21, 2026 at about 12:42 AM MST against a local factory fake behind a local proxy that, like the factory, refuses a Bearer key that does not start with `fk_`, with no `FACTORY_TOKEN`, no terminal, a separate home folder and `--yes`: with only the `fk1:`-prefixed `factory login` key for the fake in `factory-cli/credentials.json`, `node installer/src/cli.ts fleet install --url <fake-url> --yes` sent no request and exited 1 with "the factory session is missing ... no FACTORY_TOKEN is set and no saved sign-in was found." In the same homes, with only a saved `session.json` for the fake, it signed in and installed the fleet (exit 4, parked on approvals), and `node fleet/cli.ts <fake-url>` with only the `fk1:`-prefixed key signed in and installed the fleet (exit 4).

On #143, run on December 21, 2026 at about 12:45 AM MST in the same way, with `--yes`: with only the `fk1:`-prefixed `factory login` key for the fake, `node installer/src/cli.ts fleet install --url <fake-url> --yes` sent the key without its prefix, signed in, and installed the fleet (exit 4, parked on approvals), without printing the key or copying it to `session.json`. The same held when the credentials entry was saved with a trailing slash on the factory address. With only a saved `session.json` it still installed (exit 4). With neither saved sign-in it still exited 1 at once with "the factory session is missing". A credentials entry without the `fk1:` prefix counted as no saved sign-in (exit 1). `FACTORY_TOKEN` still came first. When the fake refused the `board-ops` adoption with an error naming the saved key, with and without its prefix, the failure reason showed `[redacted:token]` in place of the key ("failed for key fk1:[redacted:token] and [redacted:token]"). `node installer/src/cli.ts fleet upgrade` and `status` use the same saved sign-in, because all three commands sign in through the same code. The installer tests cover these cases (14 new tests).


Review (December 21, 2026): a saved sign-in must never be printed by `node installer/src/cli.ts fleet install`, `upgrade` or `status`, in any output, including `--json`. When the factory repeats the saved sign-in in something these commands print, every occurrence is replaced with `[redacted:token]`, not only the first one in each piece of output and not only in a failed skill adoption. This covers the saved `session.json` token and the `factory login` key, with or without its `fk1:` prefix.

On #143 before its review fix, at `49cafb7`, run on December 21, 2026 at about 12:53 AM MST against a local factory fake behind a local proxy that, like the factory, refuses a Bearer key that does not start with `fk_`, with no `FACTORY_TOKEN`, no terminal and a separate home folder: the proxy returned the agent list with each agent's state set to the key the request signed in with. With only the `fk1:`-prefixed `factory login` key for the fake, `node installer/src/cli.ts fleet status --url <fake-url>` signed in with the saved key and printed it 17 times in its output (the general output redaction replaces only the first factory key in each piece of output, and `status` did not remove the saved sign-in itself); with `--json` it printed it 12 times. The same held when the state held the key with its `fk1:` prefix. With a saved `session.json` holding a token that is not shaped like a factory key, `status` printed that token too, as it did on `main`. `install` and `upgrade` printed the Finley line with the state redacted in these runs.


After this review fix, run on December 21, 2026 at about 1:00 AM MST in the same way: in the same situation, `node installer/src/cli.ts fleet status --url <fake-url>` printed no occurrence of the saved key, with or without its `fk1:` prefix, and showed `[redacted:token]` in its place, and the same held with `--json`, and when the saved sign-in was a `session.json` token, including one not shaped like a factory key. `install` and `upgrade` printed no occurrence either. `node fleet/cli.ts <fake-url>` printed the Finley line with the repeated key before this fix, because it prints its summary through its own output; after this fix it shows `[redacted:token]` there too. Sign-in order, address matching, the `fk1:` rules, the malformed-session fallback and the missing-session failure behaved as before this fix (64 scenarios gave the same exit codes and keys sent). The installer tests add 6 cases for this (20 in the saved sign-in test file).

**#143 is on `main`.** [PR #143](https://github.com/BeerCanLabs/bcl-fleet/pull/143) was merged on December 21, 2026 at 1:03 AM MST (reviewed head `d23634a`, merge commit `29b04e2`). Since then, on `main`, `node installer/src/cli.ts fleet install`, `upgrade` and `status` use a saved sign-in for that factory as described above, and these commands and `node fleet/cli.ts` replace every occurrence of a saved sign-in the factory repeats with `[redacted:token]`.

**Saved sign-in in the macOS Keychain (intent, December 21, 2026).** On macOS, the factory CLI keeps what `factory login` saved in the macOS Keychain instead of in `factory-cli/credentials.json` (`defaultStore()` in the factory CLI returns its Keychain store on `darwin` and its file store elsewhere; checked in `BeerCanLabs/agent-factory` `packages/cli/src/credentials.ts` on `main` at `37c5eea6`, December 21, 2026). The factory CLI reads the entry with `security find-generic-password -s com.beercanlabs.factory-cli -a <factory origin> -w`, where the account is the factory's origin, and `factory login` stores `fk1:` followed by the `fk_` key there, as in the file. Dale's machines are Macs, so on them neither #142 nor #143 finds the key `factory login` saved.

On macOS, when `FACTORY_TOKEN` and `FACTORY_OPERATOR_TOKEN` are not set, `node fleet/cli.ts` and `node installer/src/cli.ts fleet install`, `upgrade` and `status` use a saved sign-in for that factory in this order:

1. the session an earlier fleet sign-in saved for that factory (`session.json`), as today;
2. the key `factory login` saved for that factory in `factory-cli/credentials.json`, as today (#142 and #143);
3. the key `factory login` saved for that factory in the macOS Keychain, read the same way the factory CLI reads it: `security find-generic-password -s com.beercanlabs.factory-cli -a <factory origin> -w`, with the factory's origin as the account.

The Keychain entry follows the same rules as the `credentials.json` entry: only an entry that starts with `fk1:` is a `factory login` key, the prefix is removed before the key is sent, and an entry that does not start with `fk1:` (such as an `oidc1:` sign-in or a Cloudflare Access sign-in), or that is only `fk1:`, counts as no saved sign-in. The key is only read, never written, copied or printed, and it is never put on a command line or in a file. When `security` is missing, fails, times out, or finds no entry for that factory, that counts as no saved sign-in, and the commands behave as before: on a terminal they sign in interactively, and with no terminal they fail promptly (exit 1) saying the factory session is missing. On machines other than macOS the Keychain is not read, so nothing changes there. Every occurrence of the Keychain key, with or without its `fk1:` prefix, that the factory repeats in anything these commands print, including `status` and `--json`, is replaced with `[redacted:token]`.

On `main` at `29b04e2`, run on December 21, 2026 at about 1:09 AM MST against a local factory fake behind a local proxy that, like the factory, refuses a Bearer key that does not start with `fk_`, with no `FACTORY_TOKEN`, no terminal, a separate home folder and `--yes`, with a fake `security` first on PATH standing in for the macOS Keychain and the commands run as if on macOS (a preload sets `process.platform` to `darwin`; this build machine is Linux): with only the `fk1:`-prefixed `factory login` key for the fake in that Keychain, `node fleet/cli.ts <fake-url>` and `node installer/src/cli.ts fleet install --url <fake-url> --yes` sent no request and exited 1 with "the factory session is missing ... no FACTORY_TOKEN is set and no saved sign-in was found." `upgrade` and `status` did the same.

On #144, run on December 21, 2026 at about 1:09 AM MST in the same way: with only the `fk1:`-prefixed Keychain key for the fake, `node fleet/cli.ts <fake-url>` and `node installer/src/cli.ts fleet install --url <fake-url> --yes` read the Keychain with `security find-generic-password -s com.beercanlabs.factory-cli -a <factory origin> -w`, sent the key without its prefix, signed in, and installed the fleet (exit 4, parked on approvals), without printing the key or copying it to `session.json`. `upgrade` and `status` signed in with the Keychain key too. When the proxy returned the agent list with each agent's state set to the key the request signed in with, with and without its `fk1:` prefix, `status`, `status --json` and `node fleet/cli.ts` printed no occurrence of the Keychain key and showed `[redacted:token]` in its place. Without the macOS setting, the same Keychain entry was not read and the command exited 1 as before, and `security` was not run. The Keychain is read only after `session.json` and `credentials.json`, and `FACTORY_TOKEN` still comes first. A Keychain entry without the `fk1:` prefix, one that is only `fk1:`, an `oidc1:` entry, an entry for another factory, and no entry at all each count as no saved sign-in (exit 1). The fleet tests add 16 cases for this (`fleet/test/keychain-saved-signin.test.ts`). This has not been run on a real Mac.


Review of #144 (December 21, 2026): reading the Keychain must not change what these commands do when a token from the environment or an earlier saved sign-in is already used, and a Keychain read that times out must never leave the command hanging. On #144 before its review fix, at `d5e10b1`, run on December 21, 2026 at about 1:25 AM MST in the same way, as if on macOS, with a fake `security` that did not answer for 60 seconds: each Keychain read waited for the 10-second timeout, and one run of `node fleet/cli.ts` read the Keychain up to four times (to sign in, to list the saved sign-ins that must not be printed, and to collect the tokens removed from a factory error), and `node installer/src/cli.ts fleet install` up to four times. With `FACTORY_TOKEN` set, `node fleet/cli.ts <fake-url>` signed in with that token, then waited about 30 seconds and failed with "Apply: failed (fetch failed)" (exit 1), because the waits between factory requests outlasted the fake factory's idle connection timeout; with a saved `session.json` it did the same after about 20 seconds. With only the Keychain key, `node fleet/cli.ts` took about 40 seconds to report the missing session. On `main` at `29b04e2`, the same runs with `FACTORY_TOKEN` finished in under a second (exit 4). With a fake `security` that ignores the termination signal the timeout sends, the command hung until it was killed.

The intent after this review: on macOS, one run of these commands reads the Keychain for a factory at most once, and every later use of that Keychain key in the same run (signing in, and listing the saved sign-ins that must not be printed) uses that one read. A Keychain read that does not answer within 10 seconds is stopped for certain, even if `security` ignores the termination signal, and counts as no saved sign-in. A slow or stuck Keychain can delay a run by at most that one timeout, and never makes a run that already has a token from the environment or an earlier saved sign-in fail.

After this review fix, run on December 21, 2026 at about 1:35 AM MST in the same way, as if on macOS: with a fake `security` that did not answer for 60 seconds, each run read the Keychain once. With `FACTORY_TOKEN` set, `node fleet/cli.ts <fake-url>`, `node installer/src/cli.ts fleet install --url <fake-url> --yes` and `status` waited about 10 seconds and then finished as on `main` (exit 4, exit 4 and exit 0), and so did `node fleet/cli.ts` with a saved `session.json`. With only the Keychain key and a `security` that did not answer, `node fleet/cli.ts` reported the missing session after about 10 seconds (exit 1), and with a fake `security` that ignores the termination signal it did the same instead of hanging. The earlier Keychain cases (sign-in with the Keychain key, precedence, the `fk1:` rules, other factories, missing or failing `security`, not reading the Keychain off macOS, and redaction of the repeated Keychain key in `status`, `status --json` and `node fleet/cli.ts`) behaved as before this review fix. The fleet tests add 4 cases for this (20 in `fleet/test/keychain-saved-signin.test.ts`), which fail at `d5e10b1`. This has not been run on a real Mac.

**#144 is on `main`.** [PR #144](https://github.com/BeerCanLabs/bcl-fleet/pull/144) was merged on December 21, 2026 at 1:41 AM MST (reviewed head `948aed5`, merge commit `ab2e3b9`). Since then, on `main`, on macOS, `node fleet/cli.ts` and `node installer/src/cli.ts fleet install`, `upgrade` and `status` read the key `factory login` saved for that factory in the macOS Keychain as described above. This has not been run on a real Mac.

**A saved session that the factory refuses (intent, December 21, 2026).** The saved `session.json` for a factory comes first among the saved sign-ins, and until now it is sent exactly as stored and is not tried again with another saved sign-in. Two cases then fail even though a valid key `factory login` saved for that factory is available:

- The saved session holds a token the factory no longer accepts, for example an expired sign-in or a revoked key. It is used ahead of the valid saved key, and the factory refuses it with HTTP 401.
- The saved session holds a factory key with its `fk1:` prefix still attached. The factory accepts a key only when it starts with `fk_`, so it refuses it with HTTP 401.

The intended behavior, for `node fleet/cli.ts` and for `node installer/src/cli.ts fleet install`, `upgrade` and `status`, when no `FACTORY_TOKEN` or `FACTORY_OPERATOR_TOKEN` is set:

1. A session token saved with its `fk1:` prefix is treated the same way the factory CLI treats a saved key (`packages/cli/src/login.ts` in `BeerCanLabs/agent-factory`: the prefix is removed and the rest is sent as `Authorization: Bearer <key>`). The prefix is removed before the key is sent. A session token saved without that prefix is sent as it is, as today, because an earlier fleet sign-in can save an access token that is not a factory key. A session that is only `fk1:` counts as no saved session.
2. When the factory refuses the saved session with HTTP 401, the command falls back to the next saved sign-in for that factory, in the documented order: the key `factory login` saved in `factory-cli/credentials.json`, then, on macOS, the key `factory login` saved in the macOS Keychain. A fallback key that the factory also refuses with HTTP 401 is followed by the next one. A saved sign-in that is the same as one already refused is not sent again.
3. When every saved sign-in is refused with HTTP 401, or there is no other saved sign-in, the command fails as it does today, with the factory's 401. It does not start an interactive sign-in.
4. Any answer other than 401 is not a refusal of the sign-in and causes no fallback.

The documented order does not change otherwise: a token in the environment still comes first and is used as is, with no fallback when the factory refuses it; a saved session the factory accepts is still used ahead of the `factory login` keys; and with no saved sign-in at all, the commands behave as before. Every saved sign-in is only read, never written, copied or printed, and the refused session is not replaced in `session.json`. Every occurrence of any saved sign-in for that factory, including the refused session token and a session token with its `fk1:` prefix, that the factory repeats in anything these commands print, including `status` and `--json`, is replaced with `[redacted:token]`.

On `main` at `ab2e3b9`, run on December 21, 2026 at about 1:42 AM MST against a local factory fake behind a local proxy that, like the factory, refuses a Bearer key that does not start with `fk_`, with no `FACTORY_TOKEN`, no terminal and a separate home folder: with a saved `session.json` holding a stale token that is not a factory key, and the valid `fk1:`-prefixed `factory login` key for the fake in `credentials.json`, `node fleet/cli.ts <fake-url>` sent the stale session token and exited 1 with "fleet install: whoami failed (HTTP 401)", and `node installer/src/cli.ts fleet install --url <fake-url> --yes`, `upgrade` and `status` did the same. With a saved `session.json` holding the valid key with its `fk1:` prefix still attached, `node fleet/cli.ts <fake-url>` sent the key with its prefix and exited 1 with the same 401, with or without the `credentials.json` key, and `node installer/src/cli.ts fleet install` and `status` did the same. No saved sign-in was printed or copied.

On #145, run on December 21, 2026 at about 1:44 AM MST in the same way: with a saved `session.json` holding a stale token that is not a factory key, and the valid `fk1:`-prefixed `factory login` key for the fake in `credentials.json`, `node fleet/cli.ts <fake-url>` sent the stale session token once, was refused with HTTP 401, then sent the `credentials.json` key without its prefix, signed in, and installed the fleet (exit 4, parked on approvals). `node installer/src/cli.ts fleet install --url <fake-url> --yes` and `upgrade` did the same (exit 4), and `status` did the same (exit 0). With a saved `session.json` holding the valid key with its `fk1:` prefix still attached, all four commands sent the key without its prefix and signed in. With a stale session and no other saved sign-in, the commands still failed with the 401 (exit 1). A valid saved session was still used ahead of the `credentials.json` key, and a `FACTORY_TOKEN` refused with 401 did not fall back to a saved sign-in. On macOS, simulated with a fake `security`, a stale session fell back to the Keychain key when there was no `credentials.json` key, and past a `credentials.json` key the fake refused. No saved sign-in was printed or copied, and `session.json` was not rewritten. The fleet tests add 27 cases for this (`fleet/test/stale-session-fallback.test.ts`); 15 of them fail on `main` at `ab2e3b9`.

**#145 is on `main`.** [PR #145](https://github.com/BeerCanLabs/bcl-fleet/pull/145) was merged on December 21, 2026 at 2:14 AM MST (reviewed head `332d978`, merge commit `551dfee`). Since then, on `main`, when no `FACTORY_TOKEN` or `FACTORY_OPERATOR_TOKEN` is set, `node fleet/cli.ts` and `node installer/src/cli.ts fleet install`, `upgrade` and `status` send a session token saved with its `fk1:` prefix without the prefix, and when the factory refuses a saved sign-in with HTTP 401 fall back to the next saved sign-in for that factory, as described above.

### Other commands are part of the same path

- `factory fleet install`, `factory fleet upgrade` and `factory fleet status` (the factory CLI command module
  in `installer/`, also runnable as `node installer/src/cli.ts fleet ...`) run the same install logic. They
  install the same six agents, with the same ids, names, routes, skills, GitHub App plan and Finley check. They add the plan,
  confirmation, upgrade and status features. They are not a second installer.
- The separate Tessa install path (`node installer/src/tessa-cli.ts tessa install`) is retired. Tessa is
  installed by the one command. Running the retired path prints that and changes nothing.

## What the install does

1. **Company slug.** Agent ids start with the adopting company's slug: the `company` in an optional local
   `fleet.json`, else the company the factory reports for the signed-in person, else the first label of the
   factory host. Nothing uses a publisher name.
2. **Registers the six fleet agents**, and only these six:

   | Agent | Display name | Agent id |
   |---|---|---|
   | Flo | Flo (Fleet Scrum Master) | `<company>-flow` |
   | Archie | Archie (Fleet Architect) | `<company>-archie` |
   | Cody | Cody (Fleet Software Engineer) | `<company>-cody` |
   | Rev | Rev (Fleet Code Reviewer) | `<company>-rev` |
   | Tessa | Tessa (Fleet QA Engineer) | `<company>-tessa` |
   | Thanos | Thanos (Fleet CloudOps) | `<company>-thanos` |

   Archie, Tessa and Thanos are always installed. They are not optional.
   The juror helper `<company>-juror` is registered for Rev. It is not a fleet agent.
3. **Sets each agent's routes.** The fleet supports GitHub, so every agent gets the `github` route, and every agent
   gets the `models` route (and the route of each chat surface chosen). A route needs no answer from the fleet admin.
4. **Registers the fleet's skills and adopts each agent's skills**: Flo `board-ops`, `epic-map`, `onboard-product`, `stories` and `triage`; Archie
   `triage` and `intent-map` (the intent map skill from `BeerCanLabs/intent-map`, not the fleet's `epic-map`; see "Archie and the
   intent map skill" below); Cody `board-ops` and `self-check`; Rev `review` and `tally`; Tessa `qa`, `qa-browser` and `qa-load`;
   Thanos `aws-deploy`, or `cloud-deploy` on a factory in GCP (see "Thanos's skill and GCP"). See "Each skill is
   registered first" below. Every agent also adopts `rules`, which holds its rule sheet
   ([RULE_OWNERS.md](../RULE_OWNERS.md#rule-sheets)). Adopting a skill may need a factory approval; the install reports that as an open step.
5. **Plans each agent's GitHub App** (see below) and reports which apps, installations and Keymaster
   references are still missing. Creating an app and storing its key are setup steps; the install asks nothing
   about them.
6. **Confirms Chuck Finley is available** from the factory house staff (see below).
7. **Reports** each of the six agents with its model, or "no model" with the open step "choose a model ... in guided
   setup", the GitHub App steps still open, any earlier Finley fleet agent, and the Finley availability result.
8. **Puts the Product Portal at `/fleet`** on the factory, as the factory add-on service `fleet`, and prints
   `<factory>/fleet` as the place the fleet admin signs in. See "The install puts the Portal at /fleet" below.

**Who may wake whom.** Flo may wake Cody, Rev, Tessa and Thanos, the agents she builds and deploys with
([../flow-handoff.md](../flow-handoff.md)), and Archie. Archie, Cody, Rev and Tessa may wake Flo when their part is done, and Archie may
wake Rev. When every agent wakes, verification asks Flo to confirm she
reaches Rev, Cody, Tessa and Thanos, and fails when any of the four is not reached.

**Definition versions.** A change to the fleet definition takes a new version (`DEFINITION_VERSION` in
`installer/src/definition.ts`; `0.1.0` did not let Flo wake Tessa or Thanos). See "What an upgrade notices" below.

### The install puts the Portal at /fleet (intent, December 22, 2026)

Dale's intent ([ga.md](ga.md), "What the install does, and what guided setup does";
[portal-sign-in.md](../portal-sign-in.md), "The Portal as a factory add-on service"): the factory runs the Product
Portal at `/fleet` on its own address and signs people in to it with its own sign-in, so the fleet brings no hosting
and no identity provider of its own. Map demo d11, "Install puts the Portal at /fleet"
([maps/fleet-install-portal.epic-map.json](../maps/fleet-install-portal.epic-map.json)). The factory side is
`agent-factory` `docs/design/addon-services.md` (DESIGN_AUTHORITY.md section 6.20).

- **The Portal image is an install input, not a question.** It is given with `--portal-image` on
  `node installer/src/cli.ts fleet install` or `upgrade`, or as `portalImage` in the local `fleet.json` that
  `node fleet/cli.ts` reads. It must be pinned by digest (`<repository>@sha256:<64 hex>`), the same rule the factory
  applies; an image given with a tag is refused before anything is written (exit 2).
- **With no image**, the install does not fail. On a factory that already runs the Portal, the image it runs is kept.
  Otherwise the install reports the open step "build the Portal image (docker build -f portal/Dockerfile .), push it
  to a registry the factory pulls from, and rerun with --portal-image", and exits 4.
- **The write.** The install reads `GET /api/v1/addons/fleet`, then sends `PUT /api/v1/addons/fleet` with the image,
  port `8080`, health path `/healthz`, and only the plain Portal settings it needs: `PORTAL_FLEET_COMPANY`, the company
  slug, from which the Portal finds `<company>-flow` and `<company>-archie`. No secret is sent. The factory itself
  sets `ADDON_NAME`, `ADDON_BASE_PATH`, `FACTORY_URL`, `FACTORY_PUBLIC_URL`, `ADDON_DATA_DIR` and `PORT`. A `PUT`
  replaces the whole definition, so the egress routes the record already has are sent back unchanged. The install
  writes nothing only when the factory's record has the same image, settings, port and health path and its state is
  `running` or `starting`. A record in state `failed` is sent again, because only a `PUT` makes the factory start the
  add-on's host again. A new image is an upgrade (HTTP 200, next revision); the Portal's data survives it.
- **Waiting.** After the write, the install reads the add-on until its state is `running`, for up to about
  3 minutes. A `failed` state does not end the wait: the factory reports `failed` for any 5xx from the health path,
  also while the Portal is still starting. When it runs, the install prints "The fleet admin signs in at `<factory>/fleet`".
- **What the factory answers:**
  - HTTP 501, the factory has no add-on host: an open step ("this factory has no add-on host"), exit 4.
  - HTTP 400, 401, 403 or a 5xx (502 when the add-on host could not start it): the install fails (exit 1) and prints
    the factory's reasons. The fleet agents it already registered stay.
  - Not `running` at the timeout (still `starting`, or `failed`): an open step that includes the last health text
    the factory reported, exit 4.
- **Status.** `factory fleet status` reads `GET /api/v1/addons/fleet` and reports the Portal: installed or not, its
  state and health, its image and its URL (`portal` in `--json`). It does not change the exit code.
- **Tests.** `installer/test/portal-install.test.ts`, against the add-on routes in `installer/test/fake-factory.ts`:
  a first install, a rerun with no writes, an upgrade to a new digest, a tagged image, 501, a missing image, 400,
  401, 403, 500 and 502, a Portal still starting at the timeout, one that fails until the timeout, one that reports
  `failed` while it boots and then runs, a rerun on a failed record, a record with another port or health path, the
  egress routes kept, and status. The fake validates add-on definitions with the factory's rules (`validateAddon`
  in `agent-factory` `packages/contract/src/addon.ts`, ported). All of them fail on `main`
  at `bb3c040`, where the install made no add-on write.

### The install asks nothing; guided setup asks the rest (intent, December 22, 2026)

Dale's intent ([ga.md](ga.md), "What the install does, and what guided setup does"): the install does everything that
needs no answer from the fleet admin, and guided setup in the Product Portal asks for everything that does. Map demo
d7, "Install sets everything that needs no answer" ([maps/fleet-install-portal.epic-map.json](../maps/fleet-install-portal.epic-map.json)).

- `node fleet/cli.ts <factory-url>` asks no question at all. It registers the six agents and the juror helper,
  gives each agent its routes (`github`, `models`), and registers and adopts its skills.
- **The install chooses no model.** It does not read the factory default model, does not pick a model from the
  catalog and never writes an agent's models. An agent that already runs an approved catalog model keeps it. An
  agent with no approved catalog model is an open setup step, "choose a model for `<agent>` in guided setup", which
  parks the install (exit 4) instead of failing it. The model is chosen in guided setup from the factory model
  catalog. (Before this change, the install picked the factory default model, else the first approved catalog
  model, so a factory whose default model id was not in its catalog got its first, and most expensive, model.)
- `factory fleet status` still reports an agent without an approved model as **attention** ("no model") and exits 3
  until guided setup has chosen one (see "Fleet status" below).
- The interactive `factory fleet install` (on a terminal, without `--answers`) asks only for the company slug, the
  target repos and the chat surfaces. It asks nothing about models, the fleet budget or GitHub Apps; each agent's
  GitHub App is planned for the target repos. A `models` entry in an answers file, or in an install record from an
  earlier install, is read and not used.
- **Re-running changes nothing** once everything that needs no answer is done: no agent, helper, policy, skill
  registration or adoption is written again.

### Each skill is registered first (intent, December 22, 2026, [#180](https://github.com/BeerCanLabs/bcl-fleet/issues/180))

A factory adopts only a skill that is registered in its skill catalog and approved there: adopting one that is not
registered is refused (HTTP 404 `not_found`), and one not yet approved too (HTTP 409 `skill_not_approved`). None of the
fleet's skills was a factory skill package, so `factory skill pack skills/<id>` refused each of them and no factory
catalog held them. Map demo d6, "Fleet skills register on a factory".

- **Every fleet skill is a factory skill package** (the factory's `skill.yaml`, `spec: 1`). `skills/<id>/skill.yaml`
  is the factory manifest: id, version, name, description, `language: python`, its entry module, the routes it
  needs and a smoke check. The fleet's own description of the skill (what it needs, its actions, rules and errors,
  in the format of [skills/SKILL_SPEC.md](../../skills/SKILL_SPEC.md)) moved, unchanged, to
  `skills/<id>/fleet-skill.yaml`. `skills/<id>/<id>.py` (with `-` as `_`) is the entry: its first tool,
  `<id>_instructions`, gives the agent `fleet-skill.yaml` and the skill's `SKILL.md` or `README.md`; the tools that
  do the skill's work follow it.
  `skills/<id>/tests/` holds its tests, which `python -m unittest discover` runs, as the factory's skill check does.
  This holds for `board-ops`, `epic-map`, `review`, `tally`, `qa`, `qa-browser`, `qa-load`, `rules`, `self-check`, `aws-deploy` and
  `cloud-deploy`. The intent map skill stays the unchanged `BeerCanLabs/intent-map` repository in
  `skills/intent-map`; its package is built by `node scripts/pack-intent-map.mjs`, as before.
- **The install registers each skill version the agents adopt, before it adopts it**, through the same intake as
  `factory skill register`: `POST /api/v1/registry/skills` with the gzipped package. It first reads
  `GET /api/v1/skills/<id>/versions/<version>`: a version the catalog already holds is not sent again (versions are
  immutable), and a refusal that says the version is already registered counts as registered too. Any answer to
  that read other than 200 or 404 (401, 403, 5xx) fails the install.
- A registration the factory refuses on its side (HTTP 403, not allowed; 501, the factory cannot check packages) is
  an open step, "the factory did not register the `<id>@<version>` skill package", and the install carries on.
  A 422 for a package the fleet ships means the package is wrong, so it fails the install and prints the factory's
  reasons. Any other failure (400, 401, 5xx) fails the install too.
- A skill the fleet names but has no valid package for (`skills/<id>` missing, at another version, or breaking the
  package rules) fails the install before anything is sent: it is a fleet defect, not a factory refusal.
- The `intent-map` version the install registers and Archie adopts is the version of the copy in use, so a newer
  copy (from `BCL_INTENT_MAP_SOURCE` or the update check) is registered and adopted at its own version.
- A registered version is checked by the factory and approved by a factory admin before agents can use it. Until
  then, each adoption is refused with HTTP 409 `skill_not_approved`, and the install reports it as an open step:
  "Once the factory has checked it, fleet approve lists it for a factory admin to say yes to, and puts it on the
  agent" ([install.md](install.md), "Approve what the agents may do"). The same holds for every fleet skill, not only `intent-map` and `cloud-deploy`: only an adoption
  refused with HTTP 404 naming that skill (not registered) or 409 `skill_not_approved` or `skill_retired` is an
  open step. A 409 `already_adopted` is kept. Any other failure fails the install: a 404 that does not name the
  skill (the agent is not on the factory), 400, 401, 403, 422, another 409, or a 5xx.
- The installer's test factory (`installer/test/fake-factory.ts`) refuses, like the real factory, to adopt a skill
  that is not in its catalog (404 `not_found`) or not approved (409 `skill_not_approved`). It accepts a registered
  package only when it has a `skill.yaml` with `spec: 1`, a smoke check and tests.

### Archie and the intent map skill (intent, December 21, 2026)

GA demo: Epic 3, "Give Archie the intent map skill". "Install the fleet and see Archie set up with the
intent-map skill from BeerCanLabs/intent-map." Dale said on December 20, 2026 that the fleet ships with Intent
Map as a core skill for planning with Archie, and that it should update automatically to the latest intent map.

**Intent.**

- The install gives Archie `intent-map`, the intent map skill from `BeerCanLabs/intent-map`, in place of the
  fleet's `epic-map`. Flo keeps `epic-map` for the epic map gate.
- The fleet ships the whole intent map skill, unchanged, as a core skill, and keeps it at the latest `main` of
  `BeerCanLabs/intent-map` on its own.
- The skill's text is never sent in a message; Archie uses the one adopted on him (December 31, 2026).

**Where the skill comes from.** `skills/intent-map` holds the whole `BeerCanLabs/intent-map` repository,
unchanged, vendored at tag v0.14.0 (`33b4683`, January 2, 2027). The fleet's earlier changes to it are upstream since then.
`skills/intent-map/SOURCE.md` records the commit and, when synced to one, the tag. `node scripts/sync-intent-map.mjs` replaces that copy with the
latest `main`, or with the tag or commit named by `--tag` or `--commit`. The skill's own label, `3.0.0`, is in its `adapters/github-issues/skill.yaml`. It does not change with each commit, so the
package's version is made from the commit ([archie-intent-map.md](../archie-intent-map.md), section 10).
The factory skill package for `intent-map` is built from this copy by `node scripts/pack-intent-map.mjs`.

**How the install gives Archie the skill.**

- The fleet definition lists `intent-map`, at the version of the vendored commit, as Archie's skill. A definition saved by an earlier install that
  lists `epic-map` for Archie is read with `intent-map` for Archie, the way Thanos's skill is chosen again for the
  factory's cloud, so running the one command again on a factory installed earlier moves Archie to `intent-map`.
  The installer never removes a skill, so an `epic-map` adoption left from an earlier install stays on Archie until
  a factory admin removes it.
- The install registers the `intent-map` package built from the copy in use (see "Each skill is registered first"),
  then asks the factory to adopt `intent-map` on Archie. The factory can only adopt a skill registered and
  approved in its catalog. When the factory refuses that adoption because `intent-map` is not registered, not
  approved or retired there (HTTP 404 naming the skill, or 409 `skill_not_approved` or `skill_retired`), the install
  reports it as an open step and does not fail, the same as any other refused skill adoption. Any other failure
  (401, 403, 400, 422, an unknown agent, 5xx) fails the install.
- The install reads an agent's adopted skills from the factory's answer to `GET /api/v1/agents/<id>/skills`, which a
  real factory gives as `{ agentId, adopted, requests, revoked, available }`, and plans an adoption only for a skill
  the agent does not have.
- The install does not replace a newer `intent-map` on Archie with an older copy when the latest cannot be read.
- The install, upgrade and status print one line naming the intent map skill in use, its version, commit and upstream label, and whether it is
  the latest on `main`.

**The factory catalog, checked December 21, 2026 at about 6:15 PM MST (read only).** The deployed factory's skill
catalog (`factory skills`, signed in as `dale.sackrider`) lists 32 skills and no `intent-map`. The factory's skill
check, run on this machine from the factory repository at `acd51db`, refuses the unchanged package built by
`scripts/pack-intent-map.mjs`: `schemas/epic-map-v3.schema.json`, `schemas/initiative-map-v1.schema.json` and
`schemas/map-theme-v1.schema.json` name `json-schema.org`, and `render/svg.py` names `www.w3.org`. So on the
deployed factory today, Archie's `intent-map` adoption is an open step. Registering and approving it needs the
check to accept the unchanged skill, which is a change in `BeerCanLabs/intent-map` or in the factory's check, and a
factory admin's approval. The fleet does not change either.

**Until the skill is adopted, the portal does not start Archie.** The page says to run `factory fleet upgrade` and approve `intent-map` in the
skill catalog. Before December 31, 2026 the portal sent him the skill's text instead ([archie-intent-map.md](../archie-intent-map.md), section 10).

**How it updates automatically.**

1. The running Product Portal, when a factory is configured, checks the latest `main` of
   `BeerCanLabs/intent-map` at start and every `PORTAL_INTENT_MAP_CHECK_MINUTES` (default 5). When `main` has a
   newer commit, it downloads that commit into the fleet's local state folder, logs it, and says on the product page when
   Archie's version is older. It does not change what Archie has: `factory fleet upgrade` does, after a factory admin's approval.
2. The install, upgrade and status look up the latest `main` the same way and use it for the line they print and
   for the factory package they build.
3. `node scripts/sync-intent-map.mjs` updates the vendored copy in the repository when someone runs it.

**When the source is unavailable.** When the latest `main` cannot be read or downloaded (no network, GitHub
refuses, or the download is not that commit), the fleet uses the newest copy it already holds: a copy downloaded
by an earlier run, or else the vendored copy. It says so in the line it prints and keeps working. A copy
downloaded by an earlier run is used only while the vendored copy has not been synced since that download.
The lookup and the download together take at most 45 seconds. `BCL_INTENT_MAP_UPDATE=off` turns the lookup off and uses the vendored copy.

**Draft PR #122.** Draft [PR #122](https://github.com/BeerCanLabs/bcl-fleet/pull/122) built this on December 20,
2026, and was held because the factory could not adopt `intent-map`. `main` has changed since then in the same
files, so this change starts from `main` and carries #122's design forward.

**Built on this branch, December 21, 2026.** Code commit `21917a0`, 6:21 PM MST.

Run at 6:21 PM MST against a local factory fake that answers skill routes like a real factory
(`GET /api/v1/agents/<id>/skills` returns `adopted`; adopting a skill that is not registered answers 404), with
the one install command:

- On `main` at `794cbcb`, Archie ended with `epic-map` 0.2.0, and the install printed nothing about the intent map skill.
- On this branch, with `intent-map` 3.0.0 registered on the fake, Archie ended with `intent-map` 3.0.0. Flo kept
  `board-ops` and `epic-map`. The install printed "Intent Map skill (Archie): intent-map 3.0.0 from the intent-map
  repository at 1525ddb (latest on main; the vendored copy)" and the factory package it built.
- On this branch, with `intent-map` not registered on the fake, as on the deployed factory, Archie ended with no
  adopted skill, the install did not fail, and it printed "Open step: the factory refused the intent-map skill
  adoption on acme-archie (HTTP 404, not_found)".

Suites run one after another on this branch, 6:16 PM to 6:21 PM MST: portal 743 of 743, installer 137 of 137,
fleet 73 of 73, QA 30 of 30, Thanos 31 of 31, and the portal, installer and QA typechecks passed. The new
installer tests (`installer/test/archie-intent-map-skill.test.ts`, `installer/test/intent-map-auto-update.test.ts`)
and portal tests (`portal/test/intent-map-background.test.ts`) fail on `main` at `794cbcb`.

Still open: on the deployed factory, Archie's `intent-map` adoption stays an open step until `intent-map` is
registered, passes the factory's skill check and is approved. No install has run on the deployed factory.

### Fleet status: each agent's state and model, without waking anyone

`factory fleet status` (without `--verify`) confirms whether the six fleet agents are set up to run, and it wakes no agent.

- **Where the state comes from.** The factory lists its agents at `GET /api/v1/registry/agents` (privilege `agents.read`). Each entry has the agent's `state`, as the factory reports it. A sleeping agent is listed as `SLEEPING`; an agent with a run in progress is listed as `RUNNING`. Other states include `PAUSED`, `ISOLATED`, `ERROR`, `PENDING_DEPLOY`, `BLOCKED_FOR_HUMAN`, `RETIRED_PENDING_PURGE` and `PURGED`. The status reads this list once and reports each fleet agent's state exactly as the list gives it. It does not wake, resume or change any agent.
- **What it reports for each of the six** (Flo, Archie, Cody, Rev, Tessa, Thanos): the agent id, its state as the factory's agent list reports it, and its model. An agent has a model when the model set for it is an approved model in the factory model catalog (`GET /api/v1/models`).
- **Results per agent:**
  - **ok**: the agent is listed, its state is one in which it can run (`SLEEPING`, `IDLE`, `RUNNING`, `WORKING` or `TRAINING`), and it has an approved model.
  - **attention**: the agent is listed, but its state stops it from running (`PAUSED`, `ISOLATED`, `ERROR`, `PENDING_BUDGET`, `PENDING_DEPLOY`, `DEPLOYING`, `BLOCKED_FOR_HUMAN`, `DRAFT` or another state), or it is retired (`RETIRED_PENDING_PURGE`, `PURGED`, or marked retired), or it has no model, or its model is not an approved catalog model. The line says which.
  - **missing**: the agent is not in the factory's agent list.
  - **unknown**: the factory's agent list could not be read, so the state is not known. This covers a refused or failed read (the reason gives the HTTP status, and a 401 or 403 says the signed-in person may not be allowed to read agents; another status does not blame permissions) and an answer that is not an agent list: a list is a JSON array, as the factory returns, or an object whose `items` or `agents` is an array. An answer of another shape is not read as an empty list, so the six are **unknown**, not **missing**.
- **The older sections agree.** The sections printed above the new one (the agent list that marks each present agent `ok`, and the line `Healthy.`) describe whether each agent is present, not its state. When any of the six is not **ok** in the new section, the status does not print `Healthy.`; it says the fleet is not healthy and points to the new section. The older per-agent `ok` means the agent is present.
- **Summary.** The status ends with one line: all six are set up to run with a model, or which agents need attention and why. When any of the six is not **ok**, `factory fleet status` exits with code 3 (check), the same code it uses when an agent is missing.
- **`--json`** adds `agentsRunning` with each agent's id, name, state, model, whether that model is approved, the result and the reason.
- **`--verify` is separate.** `factory fleet status --verify` wakes every agent (and asks first, or needs `--yes`). It stays the way to prove that each agent answers with its model. Plain `factory fleet status` never wakes an agent. With `--verify`, the new section is still printed, but its heading does not say that no agent is woken, because `--verify` woke them, and the new check does not change `--verify`'s exit code, which stays what verification and the older checks decide.

### A slow or failing factory

- Within one command each thing is read from the factory once, up to 8 reads at a time, until the command writes
  something.
- No request waits for ever: a read is given up after 15 seconds and a write after 60.
- A read that gets no answer, or HTTP 429, 502, 503 or 504, is tried twice more. A write is sent once and never
  retried: the message says it may or may not have been applied.
- A first install that stops part way is recorded as unfinished. `factory fleet upgrade`, or `install` again,
  finishes it without creating anything twice, and `status` says the install did not finish.

### Each agent's Portal actions

Five agents call the Product Portal, through the factory: Thanos and Tessa for environments and deployments, Rev to record an
epic's review, Flo and Archie for small work, and Flo for which stories may start. This needs a factory that supports agent calls
to add-ons. No token for agents is asked for, made or stored.

- **Declared once.** Each skill lists what it calls in `skills/<id>/skill.yaml` (`route: addon:fleet`). The fleet definition
  takes each agent's list from its skills (Flo and Archie share `triage`, and each gets only its own part), and a test checks that the Portal lets exactly that agent use each one.
- **Checked first.** The install reads the factory's API description before it writes. A factory without the feature keeps the
  skill versions it has: those skills are not registered or adopted, no actions are granted, everything else is installed,
  and the open steps say that this fleet version needs a factory that supports agent calls to add-ons. The skills are `review`,
  `stories`, `triage`, `qa`, `aws-deploy` and `cloud-deploy`; what is new in those versions is not on such a factory either. When the description
  cannot be read, nothing is guessed: it is an open step to run the command again.
- **Granted last,** after the Portal is installed, with `hold: false`. The policy is read with its revision and sent back
  whole with only `addons.fleet.actions` changed; when someone changed it in between, it is read again.
- **Safe to run again.** An agent that has exactly its actions is left alone. Removing the Portal removes its grants, and the
  next install or upgrade puts them back.
- A refusal is an open step, not a failed install. A skill that nobody has approved yet is one: approve it, then run
  `factory fleet upgrade`. `factory fleet status` shows what each agent has.
- A run that started before the grant does not have it. The agent's next run does.

### Thanos's deploy hook

A failed CI/CD deploy starts Thanos with a signed call to the factory ([thanos-environments.md](../thanos-environments.md), section
4d). The fleet definition gives him `triggers: [{type: webhook, secretRef: DEPLOY_HOOK_SECRET}]`. That is the
name of the signing secret, never the secret.

- **Set by install and upgrade,** as a change of its own after the agents are there. It needs `policy.set`, because it widens who
  can start him. A Thanos that is already installed gets it on the next upgrade, and one that has it is not written again.
- **It never fails an install** and does not change the exit code. When the factory does not know the field or refuses it, the report says so and who does
  what next. (A person without `policy.set` cannot install or upgrade a fleet at all, and is told so before anything is written.) Until it works, a failed deploy is posted on the pull request.
- **A webhook that somebody else set on him stays.** The report names it.
- **The secret is a person's to enter,** on his credentials page in the factory. The report, `factory fleet status` and fleet setup
  in the portal list the steps while it is missing. The install never asks for it, makes it or sees it.

### Flo's hook

The Product Portal wakes Flo by itself when work on an approved map stands still ([flow-handoff.md](../flow-handoff.md), "Lost wakes"). The fleet
definition gives her `triggers: [{type: webhook, secretRef: FLOW_HOOK_SECRET}]`. Install and upgrade set it like Thanos's, with the same rules.

- **The portal makes the secret,** not a person and not the install. It stores it on the factory with the rights of a signed-in admin (`credentials.agent.set`), the next
  time one saves a product, tells Flo to go, or presses **Let the portal wake Flo when work stands still** in fleet setup. The report and `factory fleet status` say so while it is missing.
- **At an existing installation:** run `factory fleet upgrade`, approve the new flow-ops skill when the factory asks for it, then press that button once.
- **The portal keeps its copy** in `flow-hook.json` in its data folder. After a restore without that file, press the button again: it makes a new one.
- A factory that cannot give an agent a webhook yet, or run checks that are turned off (`PORTAL_RUN_CHECK_SECONDS=0`), cannot do this: the work on a map then stops when an agent's run is lost, and the map's page and fleet setup say who can change that.

### Each agent's approved actions

A factory from agent-factory TSK-722 on refuses every call to a connected system, reading included, unless a skill of the
agent declares it and a person approved it. The fleet's skills declare every GitHub call the agents make
([skills/ACCESS.md](../../skills/ACCESS.md)). An older factory has no such rule and nothing here applies.

- **Who approves.** Approving a skill adoption also approves the actions of that version, when the person may set policy
  (`policy.set`). From anyone else they wait. The install approves nothing; `fleet approve` does, from a list the person read ([install.md](install.md)).
- **What waits is said.** `install` and `upgrade` list it for each agent, `status` shows it under "Approved actions" and
  exits 3, and the setup page is not Ready until it is done.
- **Upgrade the fleet before the factory.** On its first start such a factory approves, once, what the agents' skills
  already declare. Fleet releases before 0.19.0 declare nothing for GitHub, so their agents could do nothing there. If the
  factory came first, run the fleet upgrade and approve the adoptions; until then the factory setting
  `FACTORY_ENFORCE_DECLARED_ACTIONS=false` only records what it would refuse.

### Cody's workspace

A factory with workspaces (agent-factory TSK-727) gives an agent a container with git and build tools for each job. Cody builds, tests
and pushes there, and only in the repositories that his policy names (`workspace.repositories`, exact names, at most 50).

- **Once each product has its own team** ([../factory-teams.md](../factory-teams.md)), its repos count as approved for Cody on jobs of that team, and no admin does anything for a new product.
  The factory does not write them in his policy. The approval gives him a workspace when he has none yet, so that also the first product needs no admin.
  On a factory that does not take this in the approval yet, the next point stays.
- **Otherwise the portal adds a product's repos,** when somebody who may set policy (`policy.set`) tells Flo to go on it, or with one press in
  fleet setup. It never takes one away, and changes nothing else in the policy. The first repo makes the factory start Cody anew with a workspace.
- **Packages** come from `registry.npmjs.org`, `pypi.org` and `files.pythonhosted.org`. A product that needs another site has it added by a factory admin,
  in `workspace.packageSites` of Cody's policy. What an admin set there stays.
- **The factory needs** the systems `github` and `github-git` (`factory connector add github-actions`) and a workspace image (`FACTORY_WORKSPACE_IMAGE`,
  normally set by a factory release). The factory tells about a missing image only when somebody gives an agent a workspace, so fleet setup says it then.
- **Google Cloud is not proven.** A workspace there needs a network of its own for each command, and the factory has not shown yet that Cloud Run allows it. When it
  does not, Cody has no workspace there and says so.
- **Before a pull request is ready,** the fleet's own code runs the repo's tests in the workspace on the pushed commit, instead of
  believing what the agent says. They run in a new copy of that commit with an empty home folder, not in the folder Cody worked in. Beside the commit the copy
  has only the packages Cody installed (`node_modules`, `.venv`, `venv`). Tests and checks that change files of the commit do not pass. A submodule that Cody
  did not set up is left out, and so is one inside another submodule. As in any CI, the code under test can still influence its own result,
  so CI, Tessa and Rev check again.
- **One command gets at most 20 minutes.** Tests that need longer do not pass, and the pull request stays a draft. The image is Alpine
  Linux; a tool built only for glibc does not run in it. Browser tests and deploys are CI jobs.
- A workspace ends with its job, and what was not pushed is lost.

### Stories at the same time

A factory with teams (agent-factory TSK-726) runs the jobs of an agent side by side once the agent's policy names a team, and
one after the other otherwise. Install and upgrade add one team for the fleet, `<company>-fleet`, and name it in the policies of
Cody, Rev and Tessa. So two stories that do not depend on each other are built, reviewed and tested at the same time. How
many stories are in progress is still the limit of the product ([workflow.md](../../process/workflow.md)).

- **The team has no members, on purpose.** No job belongs to it, so what an agent may do and what it remembers stay as they were.
  The install creates these agents without a memory that is kept between jobs, so two jobs have none to overwrite. Where a person gave
  one a memory, the factory keeps both versions and the agent brings them together.
- **Chat channels of other teams.** An agent that serves a team no longer answers in a channel that an admin gave to another
  team. When the factory has such channels, the install does not set this and says so. Whoever gives a channel to a team later also chooses that team for
  the agents that answer there; then only members of the team are answered in it, and their jobs belong to that team.
- **Flo, Archie and Thanos stay one at a time** until each product has its own team (below).
- **It takes `groups.manage` and `policy.set`.** When the person has not got them, or the factory has no teams yet, the report says so and who does what
  next. The install goes on, and its exit code does not change.
- An agent that serves a team already is left as it is. To opt out for good, take the fleet's team off the
  agents and delete it: a deleted one is not made again, but one that is only taken off an agent is set again by the next upgrade.
- `factory fleet status` and fleet setup in the portal say whether it is set.
- **Limit of the account:** a factory puts no limit on such jobs. It warns its admins at 80% of the cloud account's limit when
  that limit is entered on the factory (`cloud_task_limit`).
- **Two jobs on the same story** do not wait for each other in the factory any more, so the fleet keeps them apart itself: the portal lets one commit
  wake Cody once, and the merge gate does not take Rev's approval while another report of the same round kept a finding.

**Each product has a team of its own** once a fleet admin has approved it in fleet setup. Then Flo, Archie and Thanos do several jobs at once too,
and Flo and Archie remember each product ([factory-teams.md](../factory-teams.md)).

### What agents cannot do on a factory yet

Every fleet agent runs in the factory's shared runtime. It has the tools of its skills and the runtime's own, such as memory
and handoff. Git and a shell come only with a workspace, and there is no general GitHub tool (read in agent-factory at `a4f35fb7`; not
tried on a running factory). So, whatever is set up:

| Agent | Cannot do yet | Waits for |
|---|---|---|
| Cody | build, test or push code, or open a pull request, on a factory without workspaces (above) | a factory with workspaces |
| Cody | leave the rethink note on a story | a tool for it in the fleet's skills |
| Tessa, Thanos | write comments, statuses or tickets on GitHub | the same |

Until then people do these steps. **Rev reviews and approves, and Flo merges, with tools of their own** (`review_run_round`,
`flow_ops_merge`; not tried on a running factory). Rev wakes Flo with the outcome. A comment of the team on GitHub starts no agent yet, so
tell Flo about it. Her check before a merge counts only an approval that Rev gave with a record of the round, so it says no to a person's approval; people can still
review and merge themselves, by the repo's own branch protection. Flo's onboarding of a new
product's repo and board has its tools, and those do write to GitHub. The actions for the missing steps are declared
already, so tools that make the same calls need no new approval of them; the new skill version is still to be adopted.
The setup page shows this as an item of its own
that is not Ready, and no other step waits for it. The text is in `access/factory-limits.ts`.

**Tessa's checks and Thanos's commands** run as GitHub Actions jobs of the product's repository
([agent-ci-jobs.md](../agent-ci-jobs.md); not tried on a running factory). It needs a factory that can start CI jobs (agent-factory from pull request 1456 on),
**Actions (write)** on both agents' GitHub Apps, and for deploys access to [AWS](cloud-access-for-ci-jobs-aws.md) or [Google Cloud](cloud-access-for-ci-jobs-gcp.md). The setup page item
"Tessa and Thanos may start their CI jobs" says what is missing. Not supported: a product whose CI is not GitHub Actions. There a
person still does these steps.

**Chat.** The factory answers on Discord for every agent. On Slack and Microsoft Teams nothing in the fleet or the shared
runtime reads or answers, so the installer does not offer them. A fleet that chose one before keeps the choice, and the
installer and the setup page say that it does not work yet.

### Wake lists added by hand

The install writes each agent's `wakeAgents` from the definition. When an upgrade would remove an entry the installer
did not write, the plan has a `warn wake-list` check naming it, and `node fleet/cli.ts` and `--json` runs print the
warning before they write. Add the entry again on the factory after the upgrade.

### The reviewer's GitHub login

Two agents need to know who the reviewer is: Flo's merge gate accepts an approval only from that login, and Rev
records an epic review only from a report by it. Each reads `SDLC_REVIEWER_LOGIN` on its own agent, or
`review.reviewer_login` in a repo's `sdlc.yaml`. With neither, Flo holds every merge and Rev records nothing. The
login is usually that of Rev's GitHub App, such as `acme-rev[bot]`, which is known once the app exists.

- Give it with `--reviewer-login` on `factory fleet install` or `upgrade`, as `reviewerLogin` in an `--answers` file,
  or as `reviewerLogin` in the optional `fleet.json` for `node fleet/cli.ts`. The installer asks no question for it
  and never works it out.
- A login given to a run is set on both agents and replaces what is there. Otherwise what an agent has is left as it
  is.
- While either has none, the plan has a `warn reviewer-login` check for that agent, and the install, upgrade, status
  and verification reports say so. The installer cannot read a repo's `sdlc.yaml`, and this does not change the exit
  code.

### Regenerating the content lock after a version bump

`installer/artifacts/content-lock.json` records what the definition and each fleet skill held at each version, and the
SHA-256 of each skill's package as the factory gets it, by which `fleet approve` and the Portal know the fleet's own. A package
is the same bytes every time it is packed. After
a skill changes:

1. Raise `version` in its `skill.yaml` (and in its `fleet-skill.yaml`).
2. Raise `DEFINITION_VERSION` in `installer/src/definition.ts`, because the definition lists skill versions.
3. Run `node installer/src/definition-cli.ts`. It adds the new versions to the lock and writes the new artifact.
4. Run the installer tests.

A version that has not reached `main` yet is not published, so its content may still change: delete its line from the lock,
then run the command again. Never do that for a version that is on `main`.

`installer/src/tessa-definition.ts` and `installer/artifacts/tessa-definition.json` list Tessa's skill versions too
and are edited by hand. The command
refuses when content changed under a version already recorded.

### Budgets need the runs' costs

A budget holds only when the Portal knows what each run cost. It reads that from the factory's ledger, with a token of its
own or else with the sign-in of someone of a product's team, for an install and for an upgrade alike:

- **A Portal you host yourself:** give it `PORTAL_FACTORY_SERVICE_TOKEN_FILE` (or `PORTAL_FACTORY_SERVICE_TOKEN`), a factory
  token that may do `runs.read` and `ledger.read` and nothing else, and `PORTAL_FLEET_COMPANY`. A token from before this
  upgrade may have only `runs.read`; give it `ledger.read` too.
- **A Portal on the factory (`/fleet`):** the factory refuses a setting that holds a token, so this Portal reads the ledger
  with the sign-in of someone of a product's team, and needs nothing set up. That person needs `runs.read` and `ledger.read` in the
  factory, which every viewer has. While nobody is signed in nothing is read; it is caught up with when somebody is.
  Runs from before this worked are not counted.

While the ledger is not read, budgets count only the costs Flo reports, so a phase or round cap can be passed unnoticed. The hard stop is then
the factory's own monthly budget for each agent, which fleet setup sets
([guided-setup.md](../guided-setup.md), "Guided setup sets the fleet budget"): the factory itself stops an agent that has
spent it, whatever the Portal knows. It is one amount for all products together. Fleet setup says so to the fleet
admin, in the readiness item **Run costs**.

### What an upgrade notices

- **The definition.** `upgrade` and `status` use the definition published with the installer, also when its version
  is the one installed before. An install given its own with `--definition` keeps using that one, as does a saved
  definition newer than the installer's.
- **Soul text.** An agent whose soul text is what the installer last wrote gets the definition's text. A soul
  edited on the factory is left as it is and reported as an open step.
- **Skill content.** The installer records a content hash of each skill version it first registers or adopts. A
  skill whose content changed under the same version is reported as an open step until it has a new version: the
  factory's catalog keeps the version it has. A fleet installed before this has no recorded hashes, so its first
  upgrade records what the installer ships then.

**Re-running is safe.** A second run creates nothing that exists, writes no model, registers no skill version the
catalog holds, and reports the same state.

### Earlier installs

- The earlier one-command install registered agents as `<company>-conductor`, `<company>-architect`,
  `<company>-coder`, `<company>-pr-reviewer`, `<company>-qa` and `<company>-ops-leader`. The one install
  leaves those agents alone and lists any it finds, so an admin can decide what to do with them.
- It never deletes an agent.
- An earlier `factory fleet install` could leave out Archie, and its separate Tessa path installed Tessa on her own. The one
  install adds any of the six that are missing, with the same ids (`<company>-flow`, `-archie`, `-cody`, `-rev`,
  `-tessa`, `-thanos`).
- The agents of an earlier one-command install keep running under their old ids, with their old display names and no
  model set by this install. Nothing moves their GitHub Apps, skills or history to the new ids. An admin decides
  whether to retire them.

## Chuck Finley: factory house staff, not a fleet agent

Chuck Finley handles budget governance as factory house staff. The fleet does not install him.

- **The install does not register Finley.** It does not create `<company>-finops` or any other Finley agent.
- **Earlier Finley fleet agent.** If an earlier install registered `<company>-finops` ("Finley (Fleet FinOps)"),
  the install leaves it in place, does not rename it, and reports it as an earlier fleet FinOps agent that is not
  the house staff Chuck Finley.
- **Availability check.** The factory lists its agents at `GET /api/v1/registry/agents` (privilege
  `agents.read`). A house-staff agent is marked `houseStaff: true` in that list. The factory's house staff
  Chuck Finley has the agent id `finley`.

  **A factory that does not report the house staff mark.** A read-only check of the deployed factory at
  `factory-dashboard.dalesackrider.com` on December 20, 2026, 11:10 to 11:14 PM MST, found that neither its
  agent list nor its registry returns `houseStaff` for any agent, although Chuck Finley (`finley`, "Chuck Finley")
  is registered there and placed at the Treasurer station in the treasury. On such a factory the check above would
  call him "not marked as factory house staff" and report him not available, although he is.

  The factory itself decides house staff by the agent id: its house-staff ids are `factory-manager`,
  `agent-builder`, `skill-builder`, `personal-trainer` and `finley`, and it marks an agent `houseStaff: true`
  exactly when its id is one of those. The id `finley` is reserved for house staff: an ordinary agent
  registration under that id is refused with `reserved_house_staff_id`, and only the factory's one-action
  Chuck Finley admission creates it.

  Intended (December 20, 2026): when no agent in the list carries `houseStaff: true`, the factory does not
  report the house staff mark, and the check recognises the house staff Chuck Finley by his reserved id
  `finley` together with his name "Chuck Finley". When any agent in the list carries `houseStaff: true`, the
  factory does report the mark, and `finley` must be marked `houseStaff: true`, as before. A `finley` with
  another name, such as "Finley (Fleet FinOps)", on a factory that does not report the mark stays not
  available, and so does a `finley` the factory marks `houseStaff: false`. The state checks (ERROR, retired, paused, isolated) apply in both cases. An earlier
  `<company>-finops` agent is never taken for him.

  The install reports one of these results:
  - **available**: `finley` is in the list, is marked house staff, and is not in the `ERROR` state, retired,
    `PAUSED` or `ISOLATED`.
  - **not available**: `finley` is not registered. The report says a factory admin admits Chuck Finley with the
    factory's one-action Chuck Finley admission.
  - **not available**: `finley` is registered but is not marked as house staff.
  - **not available**: `finley` is in the `ERROR` state.
  - **not available**: `finley` is retired (state `RETIRED_PENDING_PURGE` or `PURGED`, or marked retired). A retired agent
    stays in the list until it is purged. The report says a factory admin admits him again.
  - **not available**: `finley` is `PAUSED` or `ISOLATED`.
  - **unknown**: the list could not be read (for example, the signed-in person may not read agents). The report
    says so.

  Chuck Finley does not need a model of his own for his budget jobs, so a missing model does not make him unavailable.

  An unavailable or unknown Finley is reported. It does not undo the agent install. The install exits non-zero,
  because setup is not complete until Chuck Finley is confirmed available.

## GitHub App for each fleet agent

Each of the six fleet agents has its own GitHub App, with the minimum permissions for its job. An instance may add
permissions, never remove these. Secret references are names only (`github-app-<agent>-id` and
`github-app-<agent>-private-key`), stored in the factory Keymaster.

| Agent | Minimum permissions | Why |
|---|---|---|
| Flo | metadata read, contents write, pull requests write, issues write, checks read, statuses read, organization projects write, workflows write, administration write | Moves work, updates issues and the board, merges when the gate passes; creates a brand-new product's repo and its default branch ruleset (administration) and its board (organization projects), and adds the starter workflow to that repo (workflows) |
| Archie | metadata read, contents read, issues write | Reads the repo, writes epic and story issues |
| Cody | metadata read, contents write, pull requests write, issues write | Pushes code and opens pull requests; writes the rethink note on the story |
| Rev | metadata read, contents read, pull requests write, issues write, checks read, statuses read | Reviews and approves, posts the report of a round on an epic; never writes code |
| Tessa | metadata read, contents read, pull requests write, issues read, checks read, statuses read | Posts QA results; never merges or deploys |
| Thanos | metadata read, contents read, pull requests read, issues write, checks read, statuses read, statuses write, actions read | Reads the merged code he deploys and the pull request it came from; reads check runs, commit statuses and workflow runs to watch deploys; writes a commit status to record a deploy result; opens and updates issues when he diagnoses a problem and files a ticket |

**Flo's app and Administration (write).** It is one of Flo's normal permissions and her app keeps it (the owner's decision,
2026-12-31). An organization owner accepts it once, with the app's other permissions. With it Flo creates a new product's
repo, sets its topics and protects its default branch. It also allows changing a repo's settings and the rules that stop an
agent from merging its own work. How a new repo gets the agents is in [github-repo-setup.md](../github-repo-setup.md).

- **On a factory**, Flo's token has every permission her app has. An app without Administration is reported by the
  installer's `status` and the portal's GitHub Apps step like any missing permission, and creating a repo stops with a
  plain reason. Everything else works.
- **On any other harness**, `access/` gives it only to the token that creates a repo, ends that token right after, and
  refuses it for every token of a product's repo.

**Flo's app and Workflows (write).** Apps created from now on ask for it. An app that already exists does not get it by
itself, and neither the factory nor the installer can add it:

1. The person who manages Flo's app opens its settings on GitHub, then **Permissions & events**, sets **Workflows** to
   **Read and write**, and saves.
2. An owner of each organization that has the app accepts the request GitHub sends (**Settings, GitHub Apps, Review
   request**).

Until then the installer, readiness and the repo check report `workflows:write` as missing for Flo, and a repo she creates
gets no starter workflow.

**Rev's and Cody's apps and Issues (write).** Since fleet release 0.20.0 it is part of their minimum. Apps that exist already
need one change each: [accept-app-permissions.md](accept-app-permissions.md).

Thanos's app cannot push code, approve, merge or change workflows: it has no contents write, no pull requests
write, no workflows write and no administration. His cloud credentials are separate from his GitHub App and are
tracked separately.

The installer plans Thanos's app like the other five. The Product Portal's per-repo green check includes Thanos
with the other fleet agents, and shows whether his app is installed with these permissions on each product repo.

### The install and status compare each GitHub App's permissions with the agent's minimum (intent, December 21, 2026)

GA needs each fleet agent to have its own GitHub App, with the permission levels correct for its job ([ga.md](../ga.md), gap 4). The installer reads each agent's GitHub App from
`GET /api/v1/keymaster/agents/<id>/github-app/installations`, which reports the app's permissions, but on `main` at `6bfc7c3` it uses only whether the app is configured and which repos it is installed on.

Checked on December 21, 2026 at about 2:38 AM MST on `main` at `6bfc7c3` against a local factory fake that answers Keymaster in the shapes the real factory returns, with a fake key, a separate home folder and no terminal: the fleet was installed with `node fleet/cli.ts`, and each of the six agents' GitHub Apps was then installed on `acme/web` with only `metadata: read`, below every agent's minimum. `node installer/src/cli.ts fleet status --url <fake-url>` listed each of the six apps as installed on `acme/web`, said "Healthy." and exited 0, and `--json` listed only the installed repos. `node installer/src/cli.ts fleet upgrade --url <fake-url> --plan-only` planned "0 create(s), 0 update(s), 0 approval(s)", and running `node fleet/cli.ts` again said "Setup checks passed." (exit 0). None of them named a missing permission.

The intended behavior:

1. For each of the six fleet agents whose GitHub App the factory reports as configured, `node installer/src/cli.ts fleet install`, `upgrade` and `status`, and `node fleet/cli.ts`, compare the permissions the factory reports for that app with that agent's minimum permissions (the table above; write satisfies read). An instance may add permissions, so extra permissions are not a problem.
2. An app missing a minimum permission is reported with the missing permissions named, as an open step for the person who manages that GitHub App on GitHub. The installer never changes a GitHub App's permissions itself and makes no factory write for this.
3. When the factory reports the app as configured but does not report its permissions, the check says the permissions could not be confirmed, and does not say they are missing or that they meet the minimum.
4. An agent whose app is not configured keeps the existing "create the GitHub App" step, and its permissions are not compared.
5. The permissions come from the same read the installer already makes, so no new factory request is added. The report names permission levels only, never a key.
6. `factory fleet status` exits 3 when any configured app is missing a minimum permission, and does not exit 3 only because permissions could not be confirmed. The install and upgrade exit codes do not change for this.

On #147, run on December 21, 2026 at about 2:48 AM MST in the same way: `node installer/src/cli.ts fleet status --url <fake-url>` added a "GitHub App permissions" section naming, for each of the six apps, the minimum permissions it is missing (for example `acme-thanos: GitHub App is missing minimum permissions contents:read, pull_requests:read, issues:write, checks:read, statuses:write, actions:read; open step for the person who manages acme-thanos's GitHub App on GitHub`), said "Not healthy: a GitHub App is missing minimum permissions" and exited 3; `--json` listed the same under `githubAppPermissions`. `node installer/src/cli.ts fleet upgrade --url <fake-url> --plan-only`, with and without `--json`, listed the same section, and running `node fleet/cli.ts` again listed it and ended with "Setup is not complete: a GitHub App is missing minimum permissions" (exit 0, unchanged). No factory write was made for this. The installer tests add 10 cases (`installer/test/app-permissions.test.ts`); 9 of them fail on `main` at `6bfc7c3`. The test factory fake's `grantApp` now gives each agent's app that agent's minimum permissions; before, it gave every app Flo's permissions, which lack Thanos's `statuses:write` and `actions:read`.

**#147 is on `main`.** [PR #147](https://github.com/BeerCanLabs/bcl-fleet/pull/147) was merged on December 21, 2026 at 3:03 AM MST (reviewed head `495f826`, merge commit `dd30eea`). Since then, on `main`, the install, upgrade and status commands, and `node fleet/cli.ts`, compare each configured fleet agent's GitHub App permissions with that agent's minimum as described above.

### A GitHub App read the factory refuses or cannot answer (intent, December 21, 2026)

The review of [#147](https://github.com/BeerCanLabs/bcl-fleet/pull/147) noted that, when the factory refuses the installations read, the "GitHub App permissions" section says "no GitHub App is configured". The installer reads each agent's GitHub App from `GET /api/v1/keymaster/agents/<id>/github-app/installations` and treats every answer other than 200, and a 200 that reports the app not configured, the same way: as no app.

Checked on December 21, 2026 at about 3:45 AM MST on `main` at `ed89467`, with a fake key, a separate home folder and no terminal: the fleet was installed with `node fleet/cli.ts` on a local factory fake that answers Keymaster in the shapes the real factory returns, each of the six agents was given its GitHub App installed on `acme/web` with that agent's minimum permissions, and a local proxy in front of the fake then answered every installations read with HTTP 403 (and, in a separate run, HTTP 500). `node installer/src/cli.ts fleet status --url <proxy-url>` said, for each of the six, "none  acme-<role>: no GitHub App is configured", said "Healthy." and exited 0. `node installer/src/cli.ts fleet upgrade --url <proxy-url> --plan-only` and running `node fleet/cli.ts` again said the same in their "GitHub App permissions" section, and listed "create the GitHub App for acme-<role>" for each of the six, although each app was configured. With the apps really removed, the same commands printed the same lines, so a refused read cannot be told apart from a missing app. For comparison, with the reads allowed, `status` said each app "has its minimum permissions".

The intended behavior:

1. When the installations read for a fleet agent is refused or fails (HTTP 401, 403, 5xx or any other answer other than 200 or 404, or no answer), the "GitHub App permissions" section of `node installer/src/cli.ts fleet install`, `upgrade` and `status`, and of `node fleet/cli.ts`, says that agent's GitHub App could not be confirmed and gives the HTTP status (or that the factory did not answer), and does not say no GitHub App is configured.
2. A 404 on the installations read means no GitHub App is configured only when the installer found that agent on the factory (the same rule the portal uses, [guided-setup.md](../guided-setup.md), "Readiness checks each fleet agent's GitHub App from the factory"). A 404 while the agent could not be found is could not be confirmed.
3. An answer of 200 that reports the app not configured, or a 404 while the agent is on the factory, keeps saying "no GitHub App is configured", and the existing "create the GitHub App" step stays.
4. For an agent whose app could not be confirmed, the plan does not present "create the GitHub App" as a known open step; it says instead that the GitHub App could not be read, so whether it exists is not known. The installer makes no factory write for this and never creates a GitHub App itself.
5. An app that could not be confirmed does not count as missing minimum permissions: `factory fleet status` does not exit 3 only for this, and the status, install and upgrade exit codes do not change for it.
6. No new factory request is added beyond reading whether the agent is on the factory when the installations read answers 404. The report names agent ids and HTTP statuses only, never a key or token.

Review of #150 (December 21, 2026): on `install` and `upgrade`, the installer reads the factory before it applies the plan, so on a first install the six agents are not on the factory yet, and a factory that answers the installations read with 404 for an agent that does not exist yet makes every app look unconfirmed. Checked on the reviewed head `e3e298c` at about 3:57 AM MST with a local factory fake, a fake key and a separate home folder: a first `node installer/src/cli.ts fleet install --url <fake-url> --yes`, and a first `node fleet/cli.ts <fake-url>`, with every read allowed, listed "read acme-<role>'s GitHub App again: the factory did not report it (HTTP 404, and the agent was not found on the factory)" for each of the six instead of "create the GitHub App for acme-<role>", and the "GitHub App permissions" section said each app could not be confirmed. On `main` at `ed89467` the same first install listed "create the GitHub App" for each of the six.

The intent for that case: when `install` or `upgrade` plans to create a fleet agent (the factory answered that the agent is not there), that agent has no GitHub App yet, so a 404 on its installations read keeps "no GitHub App is configured" and the "create the GitHub App" step, as on `main`. `status` does not create agents, so for `status` a 404 while the agent is not on the factory stays could not be confirmed (rule 2). When the agent read itself was refused or failed, the agent is not known to be missing, so the install or upgrade plan does not treat it as one it creates.

After the review fix, run on December 21, 2026 at about 3:59 AM MST in the same way: a first `node installer/src/cli.ts fleet install --url <fake-url> --yes` and a first `node fleet/cli.ts <fake-url>`, with every read allowed, listed "create the GitHub App for acme-<role>" for each of the six and said "no GitHub App is configured", as on `main`, with both Keymaster answer shapes, and exited 4 (parked), as on `main`. With every installations read answered 403 or 500, or dropped, a first install still says each app could not be confirmed and lists "read acme-<role>'s GitHub App again". When `upgrade` recreates an agent the factory answered is not there, it lists "create the GitHub App" for that agent, as on `main`; `status` for that agent still says could not be confirmed. The installer tests add 5 cases for this; all 5 fail on the reviewed head `e3e298c`.

On #150, run on December 21, 2026 at about 3:47 AM MST in the same way, with the proxy answering every installations read with HTTP 403 (and, separately, HTTP 500): `node installer/src/cli.ts fleet status --url <proxy-url>` said, for each of the six, "unknown  acme-<role>: the factory did not report the GitHub App (HTTP 403, refused), so whether it is configured could not be confirmed", followed by "6 GitHub App(s) that could not be confirmed, because the factory did not report them.", said "Healthy." and exited 0. `node installer/src/cli.ts fleet upgrade --url <proxy-url> --plan-only` and running `node fleet/cli.ts` again said the same in their "GitHub App permissions" section, and instead of "create the GitHub App for acme-<role>" listed "read acme-<role>'s GitHub App again: the factory did not report it (HTTP 403, refused), so whether it exists is not known". With the apps really removed and the reads allowed, the section still said "no GitHub App is configured" and the plan still listed "create the GitHub App". With the legacy answer shape, a 404 for an agent that is on the factory still means no app is configured. No GitHub App write was made.

## Installing on a factory in GCP or in AWS (#107)

GA means the fleet installs on a BCL Agent Factory that runs in either AWS or GCP ([ga.md](../ga.md)).
This section says how a factory on GCP differs from one on AWS, and what the one install path does about it.

### What differs between the two clouds, and what does not

Read in `BeerCanLabs/agent-factory` at `50cf1694` (December 20, 2026):

| Concern | Factory on AWS | Factory on GCP | Source |
|---|---|---|---|
| Where secrets are stored | AWS Secrets Manager, names under a prefix | GCP Secret Manager, names under a prefix | `docs/adopting/aws-gcp-mapping.md`, "Data, secrets and identity" |
| How the factory reaches its secret store | `FACTORY_SECRETS_AWS_PREFIX` turns on the AWS Secrets Manager provider | `FACTORY_SECRETS_GCP_PROJECT` turns on the GCP Secret Manager provider (`FACTORY_SECRETS_GCP_PREFIX` is its prefix) | `packages/secrets-bind/src/index.ts`, `providersFromEnv` |
| Secret names in the store | The logical name as it is | A GCP secret id allows only letters, digits, `_` and `-`, so each `/` in a logical name becomes `---` | `packages/secrets-bind/src/index.ts`, `toGcpSecretId` |
| How an operator or tool handles a secret | Through **Keymaster**, the factory credentials API, by name. A value can be written and is never read back. | The same Keymaster API and the same names | `packages/control-plane/src/credentials.ts`; [access/secrets.md](../../access/secrets.md) |
| Names of an agent's GitHub App secrets | `GITHUB_APP_<AGENT_ID>_ID`, `GITHUB_APP_<AGENT_ID>_PRIVATE_KEY` (and `_SLUG`, `_WEBHOOK_SECRET`), with the agent id upper-cased and every character that is not a letter or digit replaced by `_` | The same names | `packages/control-plane/src/github-app-names.ts`, `githubAppSecretNames` |
| Hosting | ECS Fargate services; agents are Fargate tasks | Cloud Run services; agents are Cloud Run Jobs | `docs/adopting/aws-gcp-mapping.md`, "Compute" |
| Front door | ALB, TLS from ACM | Global external Application Load Balancer, TLS from Certificate Manager | `docs/adopting/aws-gcp-mapping.md`, "Front door" |
| Telling which cloud the factory runs on | `GET /api/v1/models/cloud-providers` lists AWS Bedrock and Google Vertex AI; the cloud the factory runs on is first and marked `native: true`. Needs `models.manage` (held by an admin). | The same route | `packages/executive/src/cloud-models.ts`, `detectCloudProviders`; `packages/control-plane/src/route-registry.ts` |
| Local install record of the factory installer | `~/.config/beercanlabs-factory/deployments/<id>.json` records `cloud: aws` and the `api.` host name | The same file records `cloud: gcp` and the `api.` host name | `docs/adopting/aws-gcp-mapping.md`, opening paragraph |

The factory's HTTP API (sign-in discovery, registry, agents, models, skills, Keymaster) is the same code on both
clouds. `GET /api/v1/health` returns only `status` and `privateHealthPort`, so it does not say which cloud.

### What the one install path does

- **Same command on both clouds.** `node fleet/cli.ts <factory-url>` works the same on a factory in GCP and on one
  in AWS. It uses only the factory's HTTP API, never calls a cloud provider and never needs cloud credentials.
- **Cloud detection.** After sign-in, the install finds out which cloud the factory runs on, in this order:
  1. The cloud given by the operator: `--cloud gcp` or `--cloud aws` on `factory fleet install`, `upgrade` and
     `status`. The one command takes only the factory URL, so it has no such option.
  2. `GET /api/v1/models/cloud-providers`: the provider marked `native: true` names the cloud.
  3. A local factory installer deployment record under `~/.config/beercanlabs-factory/deployments/` whose `api.`
     host name is the factory host. Only the `cloud` field and the host names are read.
  4. Otherwise the cloud is reported as **unknown**. The install still runs, because nothing it does depends on
     the cloud.

  The cloud the operator gives comes before the local deployment record: when the factory does not say which cloud
  it runs on, `--cloud` is used even if a local deployment record names another cloud, and the install notes the
  difference. When the operator gives a cloud and the factory reports a different one, the install says so and uses
  the cloud the factory reports.
- **Secrets by reference, never by value.** The fleet agents' credentials are referenced by their Keymaster names.
  The install never reads, writes or prints a secret value, and never calls AWS Secrets Manager or GCP Secret
  Manager itself. On a factory in GCP the report says the references are kept in GCP Secret Manager behind
  Keymaster; on AWS, in AWS Secrets Manager behind Keymaster.
- **GitHub App credential references.** The factory keeps an agent's GitHub App id and private key under
  `GITHUB_APP_<AGENT_ID>_ID` and `GITHUB_APP_<AGENT_ID>_PRIVATE_KEY`. The install checks those names for each
  fleet agent's own id (for example `GITHUB_APP_ACME_FLOW_ID` for `acme-flow`), and also accepts the fleet
  definition's names `github-app-<agent>-id` and `github-app-<agent>-private-key`. The plan and the report show
  the fleet name, the factory name it maps to, and whether the reference is present.
- **Presence.** `GET /api/v1/keymaster/agents/<id>/credentials` answers
  `{ agentId, summary, credentials: [...] }`, and each entry has a `status` (`present`, `missing`,
  `needs_consent`, `missing_scopes` or `needs_reconsent`). A reference counts as present only when its status is
  `present`. A factory that lists only present names counts each listed name as present.
  The factory lists only the credentials an agent declares, and an agent's GitHub App secrets
  (`GITHUB_APP_<AGENT_ID>_ID`, `_PRIVATE_KEY`, `_SLUG`) are stored by the factory's GitHub App setup without being
  declared, so on a real factory they do not appear in that list. The install therefore also counts an agent's
  GitHub App id and private key references as present when
  `GET /api/v1/keymaster/agents/<id>/github-app/installations` answers `configured: true`, which the factory does
  when the agent's app slug is stored (the slug is stored together with the app id and private key).
- **GitHub App state.** `GET /api/v1/keymaster/agents/<id>/github-app/installations` answers
  `{ agentId, configured, owners: [{ org, installed, repositories, permissions }] }`. The app counts as created
  when `configured` is true, and the installed repos are the repos listed under each owner. The older answer
  shape `{ repositories, permissions }` is still read.
- **Report.** The install, and `factory fleet status`, report the factory cloud, how it was found, and the secret
  store behind Keymaster.

### Thanos's skill and GCP

GA means the fleet can be installed on a BCL Agent Factory that runs in either AWS or GCP, and Thanos must be
able to create cloud infrastructure in the factory's cloud. So Thanos's skill must fit the cloud the factory
runs on.

- **AWS.** The install gives Thanos the skill `aws-deploy`, whose contract is "Deploy a merged head SHA to an
  AWS target" (`skills/aws-deploy/fleet-skill.yaml`).
- **GCP.** The install gives Thanos the skill `cloud-deploy` (`skills/cloud-deploy/fleet-skill.yaml`) instead of
  `aws-deploy`. `cloud-deploy` is cloud-neutral: it tells Thanos to provision, deploy, record and destroy a
  product's infrastructure with the `thanos/` commands in the product's recorded environment, on AWS or GCP,
  and never to assume AWS ([thanos-environments.md](../thanos-environments.md)). The install plan asks to
  adopt `cloud-deploy` on Thanos and never asks to adopt `aws-deploy`. The report says Thanos is given
  `cloud-deploy`. If Thanos already has `aws-deploy` from an earlier install, the install does not remove it,
  because the installer never deletes; the report names it and says a factory admin can remove it.
- **Cloud unknown.** The install keeps `aws-deploy`, as before, and the report says `--cloud aws` or
  `--cloud gcp` chooses Thanos's skill for the factory's cloud.
- **Upgrade.** `factory fleet upgrade` on a factory in GCP asks to adopt `cloud-deploy` on a Thanos that does
  not have it yet.
- **Factory catalog.** Like the other fleet skills, the install only asks the factory to adopt the skill by id
  and version. The factory can adopt only a skill registered in its catalog, so `cloud-deploy` must be
  registered and approved on the factory before Thanos can adopt it.
  - When the factory refuses the `cloud-deploy` adoption because the skill is not in its catalog or not usable
    there (HTTP 404 naming the skill, not registered; 409 `skill_not_approved` or `skill_retired`), the install
    does not fail: `node fleet/cli.ts`, `factory fleet install` and
    `factory fleet upgrade` report the refusal, its HTTP status and the factory's reason as an open step, and
    Thanos's cloud-neutral provisioning and deploy stay the `thanos/` commands.
  - Any other failure of the `cloud-deploy` adoption fails the install, as for the other skills: 401 (not signed
    in), 403 (not allowed, or a private skill), 400, 422, an unknown agent, 5xx, or a 409 whose reason is not a
    skill refusal. A 409
    `already_adopted` means Thanos already has it and is kept.
- **Saved definition.** The install saves the fleet definition it used. On a factory in GCP that saved
  definition lists `cloud-deploy` for Thanos. The choice of Thanos's skill is made again from the factory's
  cloud on every install, upgrade and status, in both directions: on AWS, or when the cloud is unknown, a saved
  `cloud-deploy` is read as `aws-deploy`, so the plan and the report agree.

### What is not verified

No install has run on a deployed factory in GCP or in AWS. The GCP test factory recorded on the build machine
(`gcp-test`, `api.gcp.dalesackrider.com`) did not answer on December 20, 2026: the TLS handshake failed and the
project listed no Cloud Run services. The GCP path is tested against a local factory fake that answers like a
factory whose secrets are in GCP Secret Manager.
