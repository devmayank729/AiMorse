import { accountDecision } from "../core/admission.js";
import { getAccount, inspectStore, listAccounts, recentlyVerified, recordLimit } from "../core/accounts.js";
import { loadConfig } from "../core/config.js";
import { AiMorseError } from "../core/errors.js";
import { diagnoseLease, listLocks } from "../core/storage.js";
import { listSubmissions } from "../core/submissions.js";
import { listProviders } from "../providers/registry.js";

/**
 * Local preflight only: no browser, no login prompt, no network request. Safe to call at MCP start-up, and it
 * never throws on damaged state: problems are reported as structured fields instead.
 */
export function readiness() {
  const problems: string[] = [];
  let config;
  try { config = loadConfig(); } catch (error) {
    return {
      mode: "unknown" as const, healthy: false, problems: [(error as Error).message], accounts: [] as unknown[],
      guidance: "Fix or remove the configuration file; AiMoRSE will not guess at its contents.",
    };
  }
  const store = inspectStore();
  if (!store.ok) problems.push(`accounts store: ${store.message}`);
  let accounts: unknown[] = [];
  if (store.ok && config.mode === "experimental_browser") {
    try {
      accounts = listProviders().flatMap((provider) => listAccounts(provider.id)).map((account) => {
        const decision = accountDecision(account, config);
        return {
          id: account.id, provider: account.provider, window: account.window, plan: account.tier, status: account.status,
          eligible: decision.eligible, notEligibleReason: decision.reason,
          signInVerifiedRecently: recentlyVerified(account),
          cooldownUntil: account.limitedUntil,
          cooldownSource: account.limitedUntil ? account.limitSource : undefined,
          resetTimeKnown: account.limitedUntil ? account.limitSource !== "default" : undefined,
        };
      });
    } catch (error) { problems.push((error as Error).message); }
  }
  const staleLocks = listLocks().map((file) => diagnoseLease(file)).filter((d) => d.state === "orphan" || d.state === "ambiguous");
  if (staleLocks.length) problems.push(`${staleLocks.length} stale or ambiguous lock(s): run \`aimorse locks\``);
  const unresolved = listSubmissions().filter((s) => s.state === "possibly_submitted");
  return {
    mode: config.mode,
    healthy: problems.length === 0,
    problems,
    freeOnly: config.safety.freeOnly,
    featuresAvailableWithoutWebsiteLogin: ["prepare_handoff", "import_handoff", "evidence ledger", "bug reproduction", "design workbench", config.mode === "local_model" ? "local model" : "local model (set mode: local_model)"],
    websiteAutomationEnabled: config.mode === "experimental_browser",
    accounts,
    possiblySubmittedRequests: unresolved.map((s) => ({ id: s.id, provider: s.provider, account: s.account, since: s.startedAt, conversation: s.conversationUrl })),
    quota: "unknown: AiMoRSE never reads or estimates live provider quota. A limit is only known after the provider reports it.",
    guidance: config.mode === "experimental_browser"
      ? "Sign-in must be completed in an attended session (`aimorse login <account>`) before unattended work. A saved sign-in cannot guarantee that a provider session is still valid; if it expired, work pauses with NEEDS_AUTH."
      : "No website login is needed. Use prepare_handoff, or configure mode local_model for a local model.",
  };
}

/**
 * User-assisted reset time for when the provider message could not be parsed confidently. It can only EXTEND an
 * active cooldown, never shorten one.
 */
export function reportRateLimit(accountId: string, until: string) {
  const account = getAccount(accountId);
  if (!account) throw new AiMorseError("INVALID_INPUT", "Unknown account.");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(until)) {
    throw new AiMorseError("INVALID_INPUT", "Use an ISO timestamp with an explicit timezone, for example 2026-12-04T18:00:00+05:30.");
  }
  const time = Date.parse(until);
  if (!Number.isFinite(time) || time <= Date.now() || time > Date.now() + 14 * 24 * 3600000) {
    throw new AiMorseError("INVALID_INPUT", "Reset time must be in the future and within 14 days.");
  }
  const before = account.limitedUntil;
  const saved = recordLimit(accountId, { kind: "absolute", until: new Date(time), confidence: "high", note: "reset time supplied by the user" }, "user");
  const shortened = before && Date.parse(before) > time;
  return {
    account: accountId,
    cooldownUntil: saved?.until,
    note: shortened
      ? `An existing cooldown until ${before} is longer than the time you gave, so it was kept: a reported time never shortens a known cooldown.`
      : "Saved. Remaining quota is unknown.",
    nextStep: "Pause this account until the reset time. Do not rotate accounts or providers to get around a limit.",
  };
}
