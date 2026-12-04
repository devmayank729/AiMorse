# ◆ AiMoRSE

Free, privacy-first AI workflows for coding agents (Claude Code, Cursor, Codex, Antigravity, Gemini CLI, VS Code, Windsurf, Claude Desktop).

AiMoRSE is an MCP server and CLI. **By default it automates nothing and sends nothing.** It prepares reviewable packets you paste into a free AI website yourself, runs a local model on your own computer, and produces verifiable evidence that work is done. Automating consumer chat websites still exists, but it is an experimental opt-in, off by default.

Developed by Mayank Rohilla · MIT · Node ≥ 20 · no paid services, no API keys.

> **Context you send to an external website leaves your computer.** Once text, files, diffs or images reach a website (by you pasting a handoff, or by experimental browser mode), they are governed by that website's terms and retention. Deleting local files cannot recall them.

## Execution modes

| `mode` | What happens | Needs website login? |
|---|---|---|
| `manual_handoff` (**default**) | `prepare_handoff` writes a packet; **you** paste it into a free AI site; you save the answer; `import_handoff` verifies and reads it back. Nothing is transmitted by AiMoRSE. | No |
| `local_model` | Prompts go to an Ollama-style server on `127.0.0.1`. Never downloads models, never falls back to a cloud or paid service. | No |
| `experimental_browser` | Legacy automation of consumer chat websites through a dedicated browser profile. Disabled by default; use only where the provider's terms allow automation. Never solves CAPTCHAs. | Yes (attended) |

Consumer AI websites are not automatically permitted automation interfaces. Read the provider's terms before enabling `experimental_browser`.

## Quick start (no account, no login)

```bash
npm install -g aimorse          # no install scripts run; no browser is launched
aimorse setup                   # checks your system and connects your coding agents
aimorse preflight               # local readiness report (no network, no browser)
aimorse handoff "Review this change for bugs" -f src --criteria "no behavior change"
# → prints a packet folder; review prompt.md, paste it into a free AI site, save the answer inside the project
aimorse import-handoff <id> answer.md
```

From an agent, call the MCP tools `prepare_handoff` and `import_handoff`. The imported answer is **untrusted advice**: AiMoRSE never executes commands found in it.

## Features

| Feature | Tool / command | Needs login | Notes |
|---|---|---|---|
| Portable handoff | `prepare_handoff`, `import_handoff` / `aimorse handoff`, `import-handoff` | No | Manifest with SHA-256 per file taken from the **same bytes** put in the prompt; stale sources, tampering, duplicate imports and cross-project imports are rejected. |
| Evidence ledger | `evidence_ledger` / `aimorse evidence spec.json` | No | Requirement → check mapping. States: `verified`, `failed`, `skipped`, `unknown`. Only allowlisted commands (no shell) run. An AI's claim is never evidence. JSON + Markdown. |
| Bug reproduction | `reproduce_bug` / `aimorse repro spec.json --phase before\|after` | No | Local dev server only (loopback). Clean temporary profile. Sanitized console errors / failed requests. Exports an editable Playwright test. |
| Design workbench | `design_capture`, `design_export` / `aimorse design` | No | One element per reference site, with your reason. Exports coherent tokens + an implementation brief (responsive and accessibility checks). Not a site copier. |
| Local model | `ask_ai`, `ask_council`, `second_opinion`, `local_model_check` | No | `mode: local_model`. Loopback only, no redirects, no downloads, cancellable. |
| Website automation | `ask_ai`, `ask_council`, `second_opinion`, `generate_image`, `generate_images_batch` | Yes | `mode: experimental_browser` only. See [limitations](#limitations). |
| Readiness | `readiness` / `aimorse preflight` | No | Instant, structured, local-only. |

Evidence ledger spec example:

```json
{
  "title": "Login fix",
  "requirements": [{ "id": "R1", "text": "Unit tests pass", "checks": ["unit"] }, { "id": "R2", "text": "Works on Safari", "claim": "The AI says it works" }],
  "checks": [{ "id": "unit", "command": "npm", "args": ["test"] }]
}
```

`R1` is `verified` only if `npm test` actually exited 0 and the source did not change while it ran. `R2` is `unknown`: no check is linked, and the claim is recorded but is not evidence.

## Privacy and file safety

One policy covers prompts, bundles, git diffs, attachments, image references, manifests and outputs.

- Paths are resolved with `realpath` (symlinks and junctions followed) and must stay inside the approved project root. Paths outside it, devices, credential files (`.env`, keys, `.git` internals, cloud/SSH config) and AiMoRSE's own data folder are refused.
- `.gitignore` and an optional `.aimorseignore` (gitignore syntax) are respected.
- Secret detection reports the **rule and line only**, never the value. It is heuristic: it can miss novel formats (false negatives) and flag test fixtures or hashes (false positives). Review packets before pasting them anywhere.
- Limits are enforced before reading; directory walks and prompt sizes are bounded. Binary files are handled separately from text; image metadata (EXIF/GPS) is stripped from uploads.
- Outputs are written atomically inside the project, never through symlinks, never overwriting without `--overwrite`; images are validated by their real content (magic bytes and dimensions), not the file name.
- Logs redact tokens and signed URLs. Debug screenshots are **off by default** (`safety.debugArtifacts`).
- Data folder (`~/.aimorse`, or `AIMORSE_HOME`) is private to your OS user: mode `0700`/`0600` on macOS/Linux; on Windows AiMoRSE applies a restrictive ACL with `icacls` (not exercised in this repository's CI environment, see [limitations](#limitations)).
- `aimorse privacy` shows what is stored and its age; `aimorse privacy clean` applies `privacy.retentionDays` (default 30) to handoffs, evidence, jobs, logs and temp files. Accounts and browser profiles are only removed explicitly (below).

## Experimental browser mode

Opt in deliberately: set `"mode": "experimental_browser"` in `~/.aimorse/config.json` (`aimorse config --init` writes a commented template).

**Free-only policy** (`safety.freeOnly`, default on): only accounts you explicitly registered as free are used (`aimorse accounts add chatgpt --plan free`). Accounts with unknown plans are excluded, including implicit ones. This applies to pinned accounts, heavy requests, planning, councils, images and batches.

**One admission layer** checks mode, approved roots, disclosure (`--share` is required whenever project content would leave the computer), capability, account readiness, the free policy and cooldowns **before any side effect**.

**Sign-in is attended.** `aimorse login <account>` opens a normal browser window for *you* to sign in (Google / email / passkey / MFA). AiMoRSE never sees passwords, never extracts cookies, never launches a browser from `npm install`, and refuses to open a sign-in window with no interactive terminal or display. `aimorse setup` in browser mode requires a completed sign-in before it writes any agent configuration. Incomplete login is reported as incomplete.

**Sessions.** Each account window uses a dedicated browser profile in your data folder, bound to your OS user. The debugging port is only a transport endpoint: on every reconnect the endpoint is rediscovered from the profile and validated (stale `DevToolsActivePort` markers are ignored). The browser sandbox stays on; security-weakening flags (`--no-sandbox`, `--disable-web-security`, remote-debugging on non-loopback, …) are rejected. When your agent host exits, transient handles and leases are released but the browser profile and its sign-ins persist. Sessions expire when the provider says so; "sign in with Google/SSO" lasts as long as the identity provider and website keep it.

**Expired login or CAPTCHA** pauses with `NEEDS_AUTH` / `NEEDS_HUMAN` (CLI exit codes 3 / 5) and an exact resume command. There are no repeated surprise login windows and CAPTCHAs are never solved.

**Logout and profile removal are separate and explicit:**

```bash
aimorse logout chatgpt-1               # clears that provider's browser storage; cooldowns are preserved
aimorse profile remove 1 --yes         # deletes a whole dedicated profile (all its sign-ins)
```

### Rate limits

- A limit is recognised **only from trusted provider signals**: HTTP 429 (with `Retry-After`) from the provider origin, or text in a site error banner/toast. Words in an assistant's answer are never scanned, because a model can discuss rate limits without being limited.
- Relative ("in 3 hours"), absolute (ISO with offset), time-zone-ambiguous, localized (French, German and Spanish phrasings are tested) and daily/weekly wording are parsed. Uncertainty is reported: if no reset time is known, AiMoRSE rests the account for `pacing.limitCooldownMin` as a **precaution, not a quota reading**.
- Cooldowns are persisted per account across clients and restarts, and can only be **extended**. `aimorse rate-limit <account> <ISO-time-with-zone>` (or the `report_rate_limit` tool) records a reset you read in the provider's own UI; it cannot shorten an active cooldown.
- AiMoRSE **never sends trial prompts to discover quota** and never reports estimated capacity as live quota. Planning numbers are labelled rough guesses.
- **No rotation to evade limits.** A limited or failing account/provider never triggers a fallback to another.

### Interrupted jobs and possible sends

Every request is recorded as `unsent` or `possibly_submitted` before the site is touched. After a possible send (timeout, crash, closed host) AiMoRSE does **not** retry, resume or fall back automatically, for text, images and background jobs alike. Inspect the existing conversation first (`aimorse submissions` shows the link), then `aimorse submissions resolve <id> --received|--not-sent`. A job whose process died is reported as failed/interrupted.

### Concurrency and lock recovery

Accounts are protected by cross-process leases (an atomic directory with an owner record: pid, host, token). State files are updated under a protected transaction, and pacing is persisted. Queues are bounded and abortable. `aimorse locks` diagnoses locks:

- `held`: owner process is running (or on another host); never touched.
- `orphan`: owner is on this host and provably dead; recovered automatically on next acquisition or with `aimorse locks --recover`.
- `ambiguous`: owner record missing/unreadable; **never** taken automatically. Only `--force-ambiguous` removes it, and only if you are sure nothing is running.

## Local model

```jsonc
{ "mode": "local_model", "localModel": { "endpoint": "http://127.0.0.1:11434", "model": "llama3.2", "numCtx": 8192 } }
```

`aimorse local check` validates the endpoint is loopback (hostnames like `127.0.0.1.evil.test`, private LAN addresses and URL credentials are rejected), that the model is already installed (it never pulls), and reports context and hardware limits. Prompts larger than `localModel.maxPromptChars` are refused before sending.

## MCP tools

`readiness`, `prepare_handoff`, `import_handoff`, `report_rate_limit`, `local_model_check`, `ask_ai`, `ask_council`, `second_opinion`, `generate_image`, `generate_images_batch`, `job_status`, `cancel_job`, `list_providers`, `account_setup`, `plan_work`, `evidence_ledger`, `reproduce_bug`, `design_capture`, `design_export`.

The server starts instantly with no browser and no login, writes protocol messages only to stdout (logs go to stderr/files), and annotates each tool: `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` reflect whether it writes local files and whether content can leave the computer.

## Configuration

`aimorse config --init` writes a commented template; `aimorse config` shows the effective, validated config. Invalid values and unsafe settings (for example browser flags that weaken the sandbox) are rejected with the offending key. Corrupted state files are preserved as `*.corrupt-<time>` and never silently overwritten.

## Limitations

- **Website automation is fragile and may violate a provider's terms.** Selectors break when sites change; use your own judgment.
- **Windows:** file permissions rely on `icacls`; ACL behaviour and junction handling are implemented but were **not run on Windows** in this repository's validation. Linux and other Node versions were likewise not run locally (the CI workflow is configured for Ubuntu/Windows/macOS × Node 20/22 but has not been run).
- Secret scanning and the prompt-injection note on imported answers reduce risk; they cannot guarantee it.
- Quota is unknown by design; reset-time parsing covers common phrasings, not every language.
- The design workbench records coarse observations of pages you choose; respect each site's terms and copyright. It exports tokens and a brief, not their code or assets.
- Bug reproduction visits loopback URLs only.

## Development

```bash
npm ci --ignore-scripts
npm run typecheck && npm run build
npm run test:unit      # security, state, handoff, ledger, local-model, design, real multi-process concurrency
npm run test:e2e       # headless Chrome against a local mock chat site (no real accounts)
npm run check:package  # what npm would publish
```

Tests never use real accounts, secrets or paid services. See `docs/AI_MORSE_ENGINEERING_REVIEW.md` for the architecture, threat model and validation record, and `docs/CLAUDE_CODE_IMPLEMENTATION_PROMPT.md` for the implementation brief.

## License

MIT
