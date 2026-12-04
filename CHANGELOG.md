# Changelog

## Unreleased — Engineering hardening (renamed from TabMind to AiMoRSE)

**Rename.** Package/CLI `aimorse`, display name AiMoRSE, data folder `~/.aimorse` (`AIMORSE_HOME`). Settings under the old `TABMIND_*` names are still read.

**Behavior changes (breaking)**
- Default mode is `manual_handoff`. Browser automation of consumer sites is `experimental_browser`, off by default.
- Free-only policy: accounts of unknown plan, including implicit ones, are excluded until you register them (`accounts add <provider> --plan free`).
- No account or provider failover on limits, expired sessions or errors. Rotation features were removed.
- Project content leaving the computer requires explicit `--share` / `shareContext`.
- Debug screenshots are off by default.
- Sign-in requires an attended terminal; there is no environment bypass.

**Added**
- `prepare_handoff` / `import_handoff` (portable, hash-verified, tamper/stale/duplicate/cross-project checks; imports are untrusted).
- Evidence ledger (`evidence_ledger`), browser bug reproduction (`reproduce_bug`), design workbench (`design_capture`, `design_export`), local-model adapter (`local_model_check`, `ask_*` in `local_model` mode), `readiness`, `report_rate_limit`.
- Admission layer; shared security policy (approved roots, realpath, ignore files, secret scanning, redaction, exact origin validation incl. redirects, image validation and metadata stripping, race-safe atomic outputs).
- Persisted cross-process cooldowns (trusted signals only; extend-only), account leases with orphan diagnosis/recovery (`aimorse locks`), persisted pacing, bounded abortable queues.
- Possible-submission ledger (`aimorse submissions`); no automatic retry/resume after a possible send.
- `aimorse logout` and `aimorse profile remove` (separate, explicit), `aimorse privacy [clean]`, `aimorse preflight`.
- Config validation and migration; corrupted stores preserved; unsafe browser flags rejected.
- Tests: unit, real multi-process concurrency, headless-browser e2e against a mock site. CI matrix: OS × Node 20/22.

**Changed**
- MCP server starts without browser or login; protocol-only stdout; corrected tool annotations.
- `package.json` `files` now ships `docs/` and `examples/`; no install-time scripts.

## 1.0.0 — 2026-12-03

First release (as TabMind): MCP server and CLI for ChatGPT, Gemini, Claude, Grok, DeepSeek and Perplexity through the browser tabs you are signed in to.
