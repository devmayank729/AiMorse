import { EventEmitter } from "node:events";
import path from "node:path";
import { getAccount, listAccounts, markUsed, TIER_RANK, type Account } from "./accounts.js";
import { loadConfig } from "./config.js";
import { AiMorseError } from "./errors.js";
import { sleep, throwIfAborted } from "./util.js";
import { paths } from "./paths.js";
import { tryLease } from "./storage.js";
import { accountDecision } from "./admission.js";

/**
 * Hands out accounts for a provider: one chat per account at a time (configurable), a short gap
 * between prompts on the same account, least-recently-used first, and never an account that is
 * rate-limited or waiting for the user to sign in.
 */

const active = new Map<string, number>();
const lastStart = new Map<string, number>();
const releases = new EventEmitter();
releases.setMaxListeners(200);

const STATUS_ORDER: Record<string, number> = { ready: 0, unknown: 1, logged_out: 2 };

export interface AccountOptions {
  signal?: AbortSignal;
  /** Accounts already tried for this request. */
  exclude?: Set<string>;
  /** Pin one specific account. */
  accountId?: string;
  /** Prefer the highest plan (pro > team > plus > free) — for heavy reasoning. */
  preferHighTier?: boolean;
}

/** One eligibility rule shared with the admission layer: verified sign-in, free policy, cooldown. */
function usable(account: Account) {
  return accountDecision(account).eligible;
}

function noAccountError(provider: string, all: Account[], exclude: Set<string>): AiMorseError {
  if (!all.length) {
    return new AiMorseError("NO_ACCOUNT", `No ${provider} account is registered.`, {
      provider,
      hint: `Add one you own with \`aimorse accounts add ${provider} --plan free\` and sign in with \`aimorse login ${provider}-1\`.`,
    });
  }
  const decisions = all.map((account) => accountDecision(account));
  const blocked = decisions.filter((d) => !d.eligible);
  const detail = blocked.map((d) => `${d.account}: ${d.reason}`).join("; ");
  const tried = exclude.size ? ` (${exclude.size} already tried)` : "";
  const nextReset = all.map((a) => a.limitedUntil).filter((v): v is string => Boolean(v)).sort()[0];
  if (blocked.some((d) => d.code === "NEEDS_AUTH")) return new AiMorseError("NEEDS_AUTH", `No signed-in ${provider} account${tried}: ${detail}.`, { provider });
  if (blocked.length && blocked.every((d) => d.code === "RATE_LIMITED")) {
    return new AiMorseError("RATE_LIMITED", `All ${provider} account(s) are cooling down${nextReset ? `; the first frees up at ${nextReset}` : ""}. No request was sent.`, { provider });
  }
  return new AiMorseError("NO_ACCOUNT", `No usable ${provider} account right now${tried}: ${detail || "none available"}.`, { provider });
}

function waitForRelease(signal: AbortSignal | undefined, maxMs: number) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      releases.off("release", done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, maxMs);
    releases.on("release", done);
    signal?.addEventListener("abort", done, { once: true });
    if (signal?.aborted) done();
  });
}

export async function withAccount<T>(provider: string, fn: (account: Account) => Promise<T>, options: AccountOptions = {}): Promise<T> {
  const config = loadConfig();
  const exclude = options.exclude ?? new Set<string>();
  const deadline = Date.now() + config.safety.queueTimeoutSec * 1000;
  while (true) {
    throwIfAborted(options.signal);
    if (Date.now() >= deadline) throw new AiMorseError("TIMEOUT", "Account queue deadline reached; no prompt was submitted by this request.");
    let candidates: Account[];
    if (options.accountId) {
      const pinned = getAccount(options.accountId);
      if (!pinned) throw new AiMorseError("INVALID_INPUT", `Unknown account "${options.accountId}". See \`aimorse accounts\`.`);
      if (pinned.provider !== provider) {
        throw new AiMorseError("INVALID_INPUT", `Account ${pinned.id} belongs to ${pinned.provider}, not ${provider}.`);
      }
      if (!usable(pinned)) throw noAccountError(provider, [pinned], new Set());
      candidates = [pinned];
    } else {
      const all = listAccounts(provider);
      candidates = all.filter((a) => !exclude.has(a.id) && usable(a));
      if (!candidates.length) throw noAccountError(provider, all, exclude);
    }

    const free = candidates.filter((a) => (active.get(a.id) ?? 0) < config.pacing.perProviderConcurrency);
    if (free.length) {
      free.sort((a, b) => {
        const status = (STATUS_ORDER[a.status] ?? 1) - (STATUS_ORDER[b.status] ?? 1);
        if (status) return status;
        if (options.preferHighTier) {
          const tier = TIER_RANK[b.tier] - TIER_RANK[a.tier];
          if (tier) return tier;
        }
        const used = (a.lastUsedAt ?? "").localeCompare(b.lastUsedAt ?? "");
        return used || a.window - b.window;
      });
      let release: (() => void) | null = null;
      const chosen = free.find((account) => {
        // One lease per concurrency slot, shared by every process on this computer.
        for (let slot = 0; slot < config.pacing.perProviderConcurrency && !release; slot++) {
          release = tryLease(path.join(paths.leases, `${account.id}.slot-${slot}.lock`), `account:${account.id}`);
        }
        return Boolean(release);
      });
      if (!chosen || !release) { await waitForRelease(options.signal, 250); continue; }
      const releaseLease: () => void = release;
      active.set(chosen.id, (active.get(chosen.id) ?? 0) + 1);
      try {
        const fresh = getAccount(chosen.id);
        if (!fresh || !usable(fresh)) continue;
        const lastUsed = fresh.lastUsedAt ? Date.parse(fresh.lastUsedAt) : 0;
        const wait = Math.max(lastStart.get(chosen.id) ?? 0, Number.isFinite(lastUsed) ? lastUsed : 0) + config.pacing.minGapMs - Date.now();
        if (wait > deadline - Date.now()) throw new AiMorseError("TIMEOUT", "Pacing wait exceeds the account queue deadline.");
        if (wait > 0) await sleep(wait, options.signal);
        throwIfAborted(options.signal);
        lastStart.set(chosen.id, Date.now());
        markUsed(chosen.id);
        return await fn(chosen);
      } finally {
        releaseLease();
        active.set(chosen.id, (active.get(chosen.id) ?? 1) - 1);
        releases.emit("release");
      }
    }
    // Every usable account is busy: wait for one to free up (or for a sign-in to complete).
    await waitForRelease(options.signal, 3000);
  }
}

/** How many accounts could work in parallel right now for these providers. */
export function availableAccountCount(providers: string[]): number {
  let total = 0;
  for (const provider of providers) {
    total += listAccounts(provider).filter(usable).length;
  }
  return total;
}
