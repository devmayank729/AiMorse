# AiMoRSE — Engineering Review

Status of the hardening and workflow work, the architecture it produced, the threat model, and an honest list of what is and is not verified. Companion document: `CLAUDE_CODE_IMPLEMENTATION_PROMPT.md` (the brief to continue or re-do this work).

## 1. Baseline

- Source: the working tree at `tabmind/` (renamed AiMoRSE; package and CLI id `aimorse`). A previous contributor had left **partial, uncompiled, untested edits**; they were inspected, repaired and extended rather than discarded. The original ZIP (`tabmind-v1.0.0.zip`, SHA-256 `5b668474e7cdb092f2344e90095c0c44108b513189ac374fa64891cad1c5f199`) was inspected entry by entry before extraction (no traversal, absolute or Windows-drive paths, symlinks, duplicates or archive-bomb ratios), extracted to a fresh directory, hashed (SHA-256) and compared with the working tree; the working tree was backed up before changes.
- Dependencies were installed from the lockfile with scripts disabled (`npm ci --ignore-scripts`). `esbuild` (previously only transitive) is now an explicit devDependency, used by the test bundler. No dependency was unavailable.
- At baseline only 2 of 24 legacy mock tests passed, because the partial edits and the new policy changed behaviour. The legacy runner was replaced by the suites in §8.

## 2. Architecture

```
CLI (src/cli.ts)            MCP server (src/mcp/server.ts, stdio)
        \                          /
         features/ (handoff, ledger, repro, design, ask, images, batch, plan, jobs, logout, privacy, readiness)
                         |
              core/admission.ts  ← ONE gate: mode · approved roots · disclosure · capability ·
                         |         account readiness · free policy · cooldown (before any side effect)
   core/security.ts   core/storage.ts   core/accounts.ts   core/ratelimit.ts   core/submissions.ts   core/config.ts
   providers/engine.ts (browser)   providers/local.ts (loopback model)   providers/registry.ts (origin allowlist)
```

- **Modes** (`manual_handoff` default, `local_model`, `experimental_browser`) are validated config. The admission layer is the only path to side effects; manual features never need website login.
- **security.ts** is the single privacy policy used by prompts, bundles, diffs, attachments, image references, manifests and outputs: approved roots via `realpath`, sensitive-path rules, `.gitignore` + `.aimorseignore`, bounded fd reads with hashes computed from the same bytes that are embedded (and concurrent-change detection), secret scanning (rule + line, never the value), redaction, exact-origin URL checks, image magic-byte/dimension inspection with metadata stripping, and race-safe atomic output writes (no symlink traversal, no overwrite races).
- **storage.ts**: atomic private JSON writes (0600, fsync, rename), corrupt-store preservation (`*.corrupt-<time>` copy, never overwritten silently), cross-process leases (directory + `owner.json` with pid/host/token), diagnosis (`free | held | orphan | ambiguous`), conservative recovery, protected state transactions, Windows ACL hardening.
- **accounts / ratelimit**: accounts carry an explicit tier; implicit accounts are `unknown`, hence excluded under free-only. Cooldowns are persisted in the account store and only extend.
- **submissions.ts**: durable ledger `unsent → possibly_submitted → completed | resolved_*`, keyed by a hash of provider + prompt + attachments + output scope.
- **Engine**: dedicated Chrome profile via CDP. The debugging endpoint is rediscovered and validated on every reconnect; sandbox preserved; `rejectUnsafeBrowserArgs` rejects `--no-sandbox`, `--disable-web-security`, non-loopback debugging, etc. Navigation is checked against the provider's exact origin before and after every redirect, rejecting URL credentials and https→http downgrades.

## 3. Threat model

| Asset | Threat | Control |
|---|---|---|
| Source and secrets | Exfiltration to a website via an agent | Default mode sends nothing; explicit `--share`/`shareContext`; sensitive-path and secret scanner; ignore files; approved roots; reviewable packet |
| Filesystem | Traversal, symlink/junction escape, device files, output races | `realpath` + root containment, device/FIFO rejection, atomic temp+rename with `O_EXCL`-style checks |
| Agent | Prompt injection in imported answers or scraped pages | Imports are untrusted data, never executed; handoff packet marks embedded files as data; design/repro capture only coarse, truncated observations |
| Accounts | Credential/cookie theft, account farming | Never read passwords or cookies; attended sign-in only; dedicated profile per account |
| Providers | Terms abuse, limit evasion, CAPTCHA bypass | No rotation/failover, no CAPTCHA solving, no probing prompts, trusted-signal-only limit detection, persisted extend-only cooldowns |
| Navigation | Lookalike or redirected origins, URL credentials | Exact-origin allowlist, re-check after redirects, no embedded credentials |
| State | Corruption, concurrent writers, crash during write | Atomic writes, leases/transactions, corrupt-store preservation |
| Duplicates | Double-sending after timeout/crash | Possible-submission ledger; no automatic retry/resume/fallback |
| Local server | SSRF to non-local hosts via local-model endpoint | Loopback-only validation, no redirects, no URL credentials, no model pulls |
| Logs | Secrets and signed URLs in diagnostics | Redaction in logger/jobs/errors; screenshots off by default |

Out of scope: a malicious local user with your OS account; compromised browsers; provider-side retention.

## 4. Sessions and authentication limits

- Sign-in is attended: it requires an interactive terminal (and a display on Linux); there is **no** environment-variable bypass (one existed in legacy code and was removed during this work after a test revealed it).
- Nothing launches a browser from `npm install`; `check:package` fails the build if any lifecycle script appears.
- A profile belongs to the OS user. The port is transport only; stale `DevToolsActivePort` markers are ignored.
- Host exit releases leases and cancels jobs of that process; the browser profile and its sign-ins persist.
- SSO/Google sign-in lasts only as long as the identity provider and the website keep the session; expiry yields `NEEDS_AUTH` (exit 3) with a resume command, not a new window. CAPTCHA/verification yields `NEEDS_HUMAN` (exit 5).
- `aimorse logout <account>` clears that provider's browser storage and preserves cooldowns; `aimorse profile remove <window> --yes` deletes the whole profile. They are separate on purpose.
- MFA, guest sessions and partial sign-in are never reported as success; setup in browser mode writes no integration config until sign-in completes.

## 5. Quota uncertainty, cooldowns and scheduling

- Provider limits are detected only from HTTP 429 on the provider origin (with `Retry-After`) or text in a site error banner. Limit words in assistant prose deliberately do **not** count (covered by an e2e test).
- Parsers handle relative, absolute, ambiguous-time-zone, localized and daily/weekly wording. A reset in the message's own zone is converted using that zone's calendar date. When no reset is found the account rests for `pacing.limitCooldownMin`, and the result is flagged as a precaution, never a quota reading.
- A user-supplied reset (`report_rate_limit`) can extend but never shorten an active cooldown; status refreshes and logins cannot clear it.
- Capacity numbers in config are rough planning guesses and are labelled so everywhere.
- Scheduling: per-account leases across processes, persisted pacing gaps, bounded queues (`safety.queueTimeoutSec`) that abort on cancel.

## 6. Lock recovery

`diagnoseLease` returns `orphan` only when a readable owner record names this host and a pid that provably no longer exists. Everything else is `held` (live pid, other host, or an owner record still being written) or `ambiguous` (no owner record after a 10 s grace, not a directory). Recovery renames the lock aside, re-verifies the owner token, and restores it if a different owner appeared in between. `aimorse locks` diagnoses; `--recover` handles orphans; `--force-ambiguous` is explicit and refused for live holders.

## 7. Interrupted jobs

Background jobs are persisted with their pid. If the pid is dead the job is reported `failed (interrupted)` with the advice to check `aimorse submissions` first. Requests recorded `possibly_submitted` are never resumed, retried or sent to another provider; this applies to text, images, batches and resumed jobs. Items known to be definitely unsent (`unsent`, dead owner) may be retried.

## 8. Features and support

| Feature | Status | Notes |
|---|---|---|
| Manual handoff (`prepare_handoff`, `import_handoff`) | Implemented, tested | Hash from embedded bytes; tamper/stale/duplicate/cross-project rejection |
| Evidence ledger | Implemented, tested | Allowlist, no shell; unstable source ⇒ `unknown`; the runner strips `NODE_TEST_CONTEXT` so nested `node --test` really runs |
| Browser bug reproduction | Implemented, tested in headless Chrome against a local page | Failure before / success after; cookies, auth headers, bodies, query strings and typed secrets verified absent from the report and exported spec; foreign-origin requests blocked |
| Design workbench | Token/brief generation unit-tested; live capture tested against a local page (not a real third-party site) | One pick per site |
| Local-model adapter | Implemented, tested against a mock Ollama server | Loopback, no redirects, no pulls, abortable |
| Experimental browser mode | Implemented, tested against a local mock site only | Never run against a real provider |

## 9. Context leaves the computer

Any text, file, diff or image placed in a handoff you paste, or sent in `experimental_browser` mode, is transmitted to a third party. AiMoRSE minimizes and screens what it includes, but cannot recall it; the third party's policies apply.

## 10. Validation record

Environment: macOS (Darwin 27.2.0, arm64), Node v26.13.1, npm 11.20.0, local Chrome, headless. Command: `npm test` (= typecheck → build → `test:unit` → `test:e2e`) then `npm run check:package`.

| Check | Result |
|---|---|
| `tsc --noEmit` | pass |
| `tsup` production build | pass |
| Unit + real multi-process concurrency (`test/unit`) | **37 / 37 pass** (security 12, state 8, features 11, concurrency 6) |
| Browser tests against local mock site + local pages (`test/e2e`) | **21 / 21 pass** (mock chat site 18, bug repro + design workbench 3) |
| `check:package` (`npm pack --dry-run`) | pass: 14 files; no tests, sources, profiles, secrets, maps or lifecycle scripts |

### What each brief §8 edge case is actually tested by

| Edge case | Evidence | Strength |
|---|---|---|
| No TTY / display | e2e "no TTY: login refuses…", e2e "install: … unattended" (nothing written) | tested (display-less Linux branch not run) |
| Partial setup | e2e install refused unattended, config byte-identical afterwards | tested |
| Guest sessions, MFA | the attended-login gate and NEEDS_AUTH tests; **no simulated guest or MFA flow** | **not tested directly** |
| Expiry | e2e "signed-out site → NEEDS_AUTH" | tested |
| Profile reuse, stale marker, changed port | e2e "browser profile persists…" (reuses the profile after `stop`, replaces a stale `DevToolsActivePort` pointing at a dead port) | tested; a *live* browser moving to a different port is not separately simulated |
| Browser contention | cross-process lease tests | tested at lease level only |
| Paid / unknown tier exclusion | unit "implicit accounts…", "admission: browser mode…" | tested |
| Corrupted state | unit "corrupted state is preserved…" | tested |
| Localized / timezone limits | unit rate-limit parsing: French, German, Spanish relative; ISO offsets; zone-local date; ambiguous zone; daily/weekly | tested (other languages untested) |
| Cooldown persistence | unit + concurrency "cooldown recorded by one process is seen by another" + e2e rate-limit | tested |
| Two processes sharing an account, crashes, cancellation | concurrency tests (4 processes mutual exclusion, SIGKILL orphan recovery, SIGTERM release, live/foreign/ambiguous never stolen); local-model abort | tested |
| Possible acceptance before timeout, duplicate resume | e2e "possible send…", unit "submission ledger…" | tested |
| Traversal, symlink escape, ignored files, secrets | security unit tests (symlink tests skipped on Windows) | tested on macOS |
| Junction escape | **not run** (Windows only) | not tested |
| Output races | unit "output files: no overwrite, no symlink following, atomic publication" — sequential checks, **not a concurrent-writer race** | partial |
| Handoff capture race | unit "handoff capture race": a separate process rewrites the file in a loop while `prepare_handoff` reads; no accepted packet ever embeds a mixed or half-written file; stable file accepted afterwards | tested |
| Source change, tampering, duplicate import, prompt injection | unit "handoff: duplicate import, tampered…", "round trip…injection stays data" | tested |
| Redirects, origin mismatch, lookalike domains, URL credentials | e2e "redirect to a different origin is blocked"; unit "origin validation: exact origin, lookalikes, URL credentials, downgrade" (function level; lookalike hosts are not navigated in e2e) | tested |
| Evidence accuracy | unit "ledger: …derived from real exit codes", allowlist, loader/selection flags rejected, zero-test run ⇒ `unknown`, source modified by a check ⇒ `unknown` | tested |
| Capture redaction, reproducible failures | e2e "repro: failing flow…" (cookies, auth header, body, query string, typed secret, token in console absent) | tested |
| Missing local model, remote endpoint, cancellation | unit local-model tests against a mock server | tested |

### Defects found by these tests and fixed
1. Sign-in could be skipped by setting `AIMORSE_HEADLESS=1` (a legacy test hook). Removed.
2. A missing path outside the project returned "not found" instead of "outside the project", revealing whether it exists. Containment is now decided first.
3. The evidence runner inherited `NODE_TEST_CONTEXT`, so a nested `node --test` ran nothing and exited 0 (would have been `verified`). The variable is now removed for children. Related hardening: loader/selection flags (`--import`, `-r`, `--test-name-pattern`, …) are rejected, and a run that reports zero tests is `unknown`. The summary also now recognises Node's `ℹ tests N` format.
4. Self-blocked cross-origin requests were counted as application errors in reproduction, making an "after" pass impossible for apps with CDN assets.
5. `readFileBounded` could accept a file observed in the middle of a truncate-and-rewrite (empty content, unchanged metadata, hash matching the empty bytes). It now waits for the file to be quiet (≥75 ms since modification), takes two independent reads that must agree, and rejects a file that never settles. The new race test caught this.

### Not run / remaining limitations
- Windows (ACL via `icacls`, junctions, drive paths) and Linux (including the no-display branch) were **not run**; only Node v26.13.1 on macOS. CI is configured for Ubuntu/Windows/macOS × Node 20/22 but has never executed. Node 20 and 22 were not run; compatibility with `engines: >=20` is by construction (one API newer than Node 20.0 was removed from the tests) and unverified.
- No real provider site or account was used (by design). Real-site selectors are unverified; browser mode is experimental.
- Guest and MFA flows are not simulated; the gating is tested, the identity-provider flows are not.
- Output-race protection is tested sequentially (no overwrite, no symlink following, atomic rename), not with a concurrent writer.
- Secret scanning is heuristic; localized limit parsing covers the languages above only.
- Live `design_capture` was exercised on a local page only.
- Config validation rejects bad values and unsafe flags; it does not warn about unknown keys.
