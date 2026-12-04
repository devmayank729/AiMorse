import { listAccounts, getAccount, type Account } from "./accounts.js";
import { loadConfig, type AiMorseConfig, type ExecutionMode } from "./config.js";
import { AiMorseError } from "./errors.js";
import { makeScope, resolveInScope, type Scope } from "./security.js";
import { getProvider } from "../providers/registry.js";
import type { ProviderDefinition } from "../providers/types.js";

/**
 * The single admission layer. Every operation that could open a browser, contact a service, read project files
 * for sharing or write project files calls `admit()` FIRST. It performs no side effects itself and answers, in
 * order: execution mode, project roots, disclosure, capability, account readiness, free policy and cooldown.
 */

export type Action = "ask" | "council" | "second_opinion" | "image" | "batch" | "plan" | "login" | "local" | "handoff";
export type Capability = "text" | "image" | "upload";

export interface AdmissionRequest {
  action: Action;
  baseDir: string;
  /** Extra approved roots (e.g. the MCP client's workspace roots). */
  extraRoots?: string[];
  providers?: string[];
  capability?: Capability;
  /** Needs upload support (attachments / reference images). */
  needsUpload?: boolean;
  accountId?: string;
  /** Paths that will be read for sharing or written; validated against the roots now, before any side effect. */
  inputPaths?: string[];
  outputPaths?: string[];
  /** The caller confirms that project content may leave the computer for the chosen website. */
  discloseExternally?: boolean;
  /** True when files, diffs, attachments or references are part of the request. */
  sharesProjectContent?: boolean;
  /** How many accounts are required to proceed (default 1). */
  minAccounts?: number;
}

export interface AccountDecision {
  account: string;
  provider: string;
  eligible: boolean;
  reason?: string;
  code?: "NEEDS_AUTH" | "RATE_LIMITED" | "POLICY_BLOCKED";
}

export interface Admission {
  mode: ExecutionMode;
  scope: Scope;
  providers: ProviderDefinition[];
  /** Eligible accounts per provider id. */
  accounts: Map<string, Account[]>;
  decisions: AccountDecision[];
}

export function modeUsesBrowser(mode: ExecutionMode) {
  return mode === "experimental_browser";
}

/** Whether one account may be used right now, with the reason when not. */
export function accountDecision(account: Account, config: AiMorseConfig = loadConfig(), now = Date.now()): AccountDecision {
  const base = { account: account.id, provider: account.provider };
  if (account.status === "limited" && account.limitedUntil && Date.parse(account.limitedUntil) > now) {
    const guess = account.limitSource === "default" ? " (the provider gave no reset time; this is a precautionary rest, not a quota reading)" : "";
    return { ...base, eligible: false, code: "RATE_LIMITED", reason: `cooling down until ${account.limitedUntil}${guess}` };
  }
  if (config.safety.freeOnly && account.tier !== "free") {
    return { ...base, eligible: false, code: "POLICY_BLOCKED", reason: account.tier === "unknown"
      ? "plan not identified as free (free-only mode excludes unknown plans; set it with `aimorse accounts add <provider> --plan free` if it is free)"
      : `plan "${account.tier}" is not free (free-only mode)` };
  }
  if (account.status !== "ready") {
    return { ...base, eligible: false, code: "NEEDS_AUTH", reason: account.status === "limited"
      ? "cooldown expired but sign-in is unverified"
      : "no verified attended sign-in; run `aimorse login " + account.id + "` while present" };
  }
  return { ...base, eligible: true };
}

const REFUSALS: Record<Action, string> = {
  ask: "ask_ai", council: "ask_council", second_opinion: "second_opinion", image: "generate_image",
  batch: "generate_images_batch", plan: "plan_work", login: "login", local: "local model", handoff: "prepare_handoff",
};

export function admit(request: AdmissionRequest): Admission {
  const config = loadConfig();
  const mode = config.mode;

  // 1. Execution mode.
  if (request.action === "handoff") {
    // Always allowed: nothing is transmitted.
  } else if (request.action === "local") {
    if (mode !== "local_model") throw new AiMorseError("POLICY_BLOCKED", `Local-model mode is not enabled (mode is "${mode}").`, { hint: 'Set "mode": "local_model" in config and run `aimorse local check`.' });
  } else if (mode === "manual_handoff") {
    throw new AiMorseError("POLICY_BLOCKED", `${REFUSALS[request.action]} needs an automation mode, but mode is "manual_handoff" (the default). Nothing was sent.`, {
      hint: "Use prepare_handoff / import_handoff for a free, manual workflow, or choose mode \"local_model\". Consumer-website automation (\"experimental_browser\") is opt-in and only for providers whose terms permit it.",
    });
  } else if (mode === "local_model" && ["image", "batch", "login"].includes(request.action)) {
    throw new AiMorseError("UNSUPPORTED", `${REFUSALS[request.action]} is not available in local_model mode.`);
  }

  // 2. Project roots (validated before any side effect).
  const scope = makeScope(request.baseDir, request.extraRoots);
  for (const input of request.inputPaths ?? []) resolveInScope(input, scope, request.baseDir);
  for (const output of request.outputPaths ?? []) resolveInScope(output, scope, request.baseDir, { allowMissing: true });

  // 3. Disclosure: content sent to an external website leaves this computer.
  if (modeUsesBrowser(mode) && request.sharesProjectContent && !request.discloseExternally) {
    throw new AiMorseError("POLICY_BLOCKED", "This request would send project content to an external website, which means it leaves your computer. Nothing was sent.", {
      hint: "Review what will be shared, then repeat the call with share_context=true (CLI: --share). Prefer prepare_handoff if you want to review the exact packet first.",
    });
  }

  const result: Admission = { mode, scope, providers: [], accounts: new Map(), decisions: [] };
  if (!modeUsesBrowser(mode)) return result;

  // 4. Capability.
  const ids = request.providers?.length ? request.providers : request.accountId ? [request.accountId.replace(/-\d+$/, "")] : [];
  for (const id of ids) {
    const def = getProvider(id, request.capability);
    if (request.needsUpload && !def.capabilities.upload) {
      throw new AiMorseError("UNSUPPORTED", `${def.name} does not support attachments in AiMoRSE.`, { provider: def.id });
    }
    result.providers.push(def);
  }

  // 5-7. Account readiness, free policy and cooldown (one decision function; pinned accounts are held to the same rules).
  for (const def of result.providers) {
    const candidates = request.accountId ? [getAccount(request.accountId)].filter((a): a is Account => a !== null && a.provider === def.id) : listAccounts(def.id);
    if (request.accountId && !candidates.length) throw new AiMorseError("INVALID_INPUT", `Unknown account "${request.accountId}" for ${def.name}.`);
    const decisions = candidates.map((account) => accountDecision(account, config));
    result.decisions.push(...decisions);
    result.accounts.set(def.id, candidates.filter((_, i) => decisions[i].eligible));
  }
  const needed = request.minAccounts ?? 1;
  if (request.providers?.length || request.accountId) {
    for (const def of result.providers) {
      if ((result.accounts.get(def.id)?.length ?? 0) >= needed) continue;
      const why = result.decisions.filter((d) => d.provider === def.id && !d.eligible);
      const limited = why.find((d) => d.code === "RATE_LIMITED");
      const auth = why.find((d) => d.code === "NEEDS_AUTH");
      const code = limited && !auth ? "RATE_LIMITED" : auth && !why.some((d) => d.code === "POLICY_BLOCKED") ? "NEEDS_AUTH" : "NO_ACCOUNT";
      const detail = why.length ? why.map((d) => `${d.account}: ${d.reason}`).join("; ") : "no accounts registered";
      // Councils tolerate individual providers without an account; they fail only when none is usable.
      if (request.providers!.length > 1 && request.action !== "image" && result.providers.some((p) => (result.accounts.get(p.id)?.length ?? 0) >= needed)) continue;
      throw new AiMorseError(code, `${def.name}: no usable account — ${detail}.`, { provider: def.id, hint: code === "NO_ACCOUNT"
        ? "Register an account you own with its plan (`aimorse accounts add <provider> --plan free`) and complete `aimorse login <account>` while present."
        : undefined });
    }
  }
  return result;
}
