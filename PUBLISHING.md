# Publishing AiMoRSE

**Nothing in this repository publishes automatically, and the engineering-hardening work did not publish anything.** Publishing is a deliberate, manual step by the maintainer.

## 1. Pre-flight (local, free)

```bash
npm ci --ignore-scripts
npm run typecheck
npm run build
npm run test:unit            # security, state, handoff, ledger, local model, design, multi-process concurrency
npm run test:e2e             # headless Chrome vs a local mock site; no real accounts
npm run check:package        # verifies the tarball contents (see below)
npm pack --dry-run           # inspect the exact file list
```

`check:package` fails if the tarball would contain tests, sources, profiles, `.env`/key files, accounts, debug screenshots, source maps or archives; if required files (`dist/cli.js`, README, LICENSE, CHANGELOG, the two documents in `docs/`) are missing; or if any install-time lifecycle script (`preinstall`, `install`, `postinstall`, `prepare`) exists. AiMoRSE must never run code or launch a browser during `npm install`.

## 2. Manual review checklist

- [ ] `CHANGELOG.md` updated; version bumped (`npm version <patch|minor|major>`).
- [ ] README states: manual handoff is the default; consumer-site automation is experimental and off by default; context sent to an external website leaves the computer; quota is never live data.
- [ ] No real account, cookie or token was used in any test, fixture or log. Search the diff for secrets.
- [ ] Replace the placeholder repository URLs if your GitHub path differs: `package.json` (`repository`, `homepage`, `bugs`) and `src/core/constants.ts` (`REPO_URL`).
- [ ] Optional smoke test with **your own** free account, in `experimental_browser` mode, only if that provider's terms allow automation. This is the only step that touches a real site and it is not part of CI.

## 3. Publish (maintainer only)

```bash
npm login
npm publish --access public      # prepublishOnly re-runs typecheck, build, unit tests, check:package
npx -y aimorse@latest --version  # verify
```

The `release.yml` workflow can publish a `v*` tag with npm provenance when an automation token is stored as the `NPM_TOKEN` repository secret. It runs typecheck, build, unit tests, mock-browser tests and the package check first. Do not add the secret until you intend to release.

## 4. Positioning notes

Describe AiMoRSE honestly: free, local-first workflows (handoff, local model, evidence, reproduction, design brief) with an experimental, opt-in browser mode. Do not market it as a way to get around provider limits or terms, do not claim to be the first of its kind, and do not obfuscate the code: it drives browser sessions, so users must be able to read it.
