import fs from "node:fs";
import path from "node:path";
import { BUILTIN_PROVIDERS } from "../providers/builtin.js";
import { loadConfig } from "./config.js";
import { AiMorseError } from "./errors.js";
import { locked, readJsonStore, writePrivateJson } from "./storage.js";
import { cooldownUntil, parseLimitMessage, type LimitInfo } from "./ratelimit.js";
import { paths } from "./paths.js";

/**
 * Accounts the user owns, saved permanently in ~/.aimorse/accounts.json.
 *
 * Each account lives in a numbered browser "window" (its own Chrome profile). Account #1 of every
 * provider shares window 1, account #2 of every provider shares window 2, and so on — so three
 * ChatGPT accounts + two Gemini accounts need only three windows, and sign-ins persist per window.
 */

export type Tier = "free" | "plus" | "pro" | "team" | "unknown";
export type AccountStatus = "unknown" | "ready" | "logged_out" | "limited" | "pending_login";

export const TIERS: Tier[] = ["free", "plus", "pro", "team", "unknown"];
export const TIER_RANK: Record<Tier, number> = { free: 1, unknown: 2, plus: 3, team: 4, pro: 5 };

export interface Account {
  id: string;
  provider: string;
  tier: Tier;
  /** Browser window / profile number this account is signed in to. */
  window: number;
  label?: string;
  status: AccountStatus;
  /** Last time aimorse confirmed the account is signed in. */
  verifiedAt?: string;
  limitedUntil?: string;
  /** How the cooldown was learned. "default" means the provider gave no reset time and the reset is UNKNOWN. */
  limitSource?: "retry-after" | "banner" | "user" | "default";
  limitConfidence?: "high" | "low" | "none";
  limitNote?: string;
  lastUsedAt?: string;
  createdAt: string;
  /** Created automatically before the user described their accounts. */
  implicit?: boolean;
}

interface Store {
  version: 1;
  /** Set once the user has told us which accounts they have — the agent never needs to ask again. */
  inventoryConfirmedAt?: string;
  accounts: Account[];
}

const TIER_ALIASES: Record<string, Tier> = {
  free: "free",
  basic: "free",
  normal: "free",
  guest: "free",
  go: "plus",
  plus: "plus",
  advanced: "plus",
  premium: "plus",
  paid: "plus",
  "ai pro": "plus",
  "google ai pro": "plus",
  supergrok: "plus",
  "perplexity pro": "plus",
  pro: "pro",
  max: "pro",
  ultra: "pro",
  "ai ultra": "pro",
  heavy: "pro",
  "supergrok heavy": "pro",
  team: "team",
  business: "team",
  enterprise: "team",
  edu: "team",
  workspace: "team",
};

export function normalizeTier(input: string | undefined): Tier {
  if (!input) return "unknown";
  const key = input.trim().toLowerCase().replace(/^chatgpt |^claude |^gemini |^grok /, "");
  return TIER_ALIASES[key] ?? (TIERS.includes(key as Tier) ? (key as Tier) : "unknown");
}

const STATUSES = ["unknown", "ready", "logged_out", "limited", "pending_login"];

function validateStore(parsed: unknown): Store {
  const store = parsed as Store;
  if (!store || store.version !== 1 || !Array.isArray(store.accounts)) throw new Error("unsupported account store version or shape");
  for (const a of store.accounts) {
    if (!a || typeof a.provider !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(a.provider) || !Number.isInteger(a.window) ||
        a.window < 1 || a.window > 9 || a.id !== `${a.provider}-${a.window}` || !TIERS.includes(a.tier) || !STATUSES.includes(a.status) ||
        (a.limitedUntil !== undefined && !Number.isFinite(Date.parse(a.limitedUntil)))) {
      throw new Error("invalid account entry");
    }
  }
  if (new Set(store.accounts.map((a) => a.id)).size !== store.accounts.length) throw new Error("duplicate account IDs");
  return store;
}

/** Corrupt stores are preserved (copied) by readJsonStore and surface as CONFIG_ERROR; they are never overwritten. */
function readStore(): Store {
  return readJsonStore(paths.accounts, validateStore) ?? { version: 1, accounts: [] };
}

/** For diagnostics: the store state without throwing. */
export function inspectStore(): { ok: true; accounts: number } | { ok: false; message: string } {
  try { return { ok: true, accounts: readStore().accounts.length }; }
  catch (error) { return { ok: false, message: (error as Error).message }; }
}

function writeStore(store: Store) {
  writePrivateJson(paths.accounts, store);
}

function implicitAccount(provider: string): Account {
  return {
    id: `${provider}-1`,
    provider,
    // The plan is NOT verified for implicit accounts. Unknown tiers are excluded from free-only selection
    // until the user explicitly identifies them (`aimorse accounts add <provider> --plan free`).
    tier: "unknown",
    window: 1,
    status: "unknown",
    createdAt: new Date().toISOString(),
    implicit: true,
  };
}

/** True once the user told us about their accounts (setup wizard / account_setup / accounts add). */
export function inventoryConfirmed(): boolean {
  const store = readStore();
  return Boolean(store.inventoryConfirmedAt) || store.accounts.some((a) => !a.implicit);
}

/**
 * Accounts for one provider (or all). Before the user describes their accounts, every provider gets
 * one implicit account in window 1, which is exactly how single-account aimorse behaves.
 */
export function listAccounts(provider?: string, knownProviders: string[] = []): Account[] {
  const store = readStore();
  const result = store.accounts.filter((a) => !provider || a.provider === provider);
  const wanted = provider ? [provider] : knownProviders;
  for (const id of wanted) {
    if (store.accounts.some((a) => a.provider === id)) continue;
    // After the user confirmed their inventory, only built-in providers they listed have accounts;
    // custom providers (from config) always get an implicit one.
    if (store.inventoryConfirmedAt && !isCustomProvider(id)) continue;
    result.push(implicitAccount(id));
  }
  return result.map(withCooldown);
}

/** Providers defined in the user's config (custom sites, "extends" variants) are not part of the inventory. */
function isCustomProvider(id: string) {
  return !BUILTIN_PROVIDERS.some((p) => p.id === id);
}

function withCooldown(account: Account): Account {
  if (account.status === "limited" && account.limitedUntil && Date.parse(account.limitedUntil) <= Date.now()) {
    return { ...account, status: account.verifiedAt ? "ready" : "unknown", limitedUntil: undefined, limitSource: undefined, limitConfidence: undefined, limitNote: undefined };
  }
  return account;
}

export function getAccount(id: string): Account | null {
  const store = readStore();
  const found = store.accounts.find((a) => a.id === id);
  if (found) return withCooldown(found);
  const match = id.match(/^(.+)-1$/);
  if (match && !store.accounts.some((a) => a.provider === match[1]) && (!store.inventoryConfirmedAt || isCustomProvider(match[1]))) {
    return implicitAccount(match[1]);
  }
  return null;
}

export function updateAccount(id: string, patch: Partial<Account>): Account | null {
  return locked(`${paths.accounts}.lock`, () => {
    if (patch.id !== undefined || patch.provider !== undefined || patch.window !== undefined) throw new AiMorseError("INVALID_INPUT", "Account identity cannot be changed in a status update.");
    const store = readStore();
    let account = store.accounts.find((a) => a.id === id);
    if (!account) {
      const implicit = getAccount(id);
      if (!implicit) return null;
      account = implicit;
      store.accounts.push(account);
    }
    // A cooldown can only be extended through this path.
    if (patch.limitedUntil && account.limitedUntil && Date.parse(account.limitedUntil) > Date.now() && Date.parse(patch.limitedUntil) < Date.parse(account.limitedUntil)) {
      const { limitedUntil: _ignored, ...rest } = patch;
      patch = rest;
    }
    // An active cooldown survives login checks, logouts and status refreshes.
    if (account.limitedUntil && Date.parse(account.limitedUntil) > Date.now() && patch.status && patch.status !== "limited") {
      const { status: _status, ...rest } = patch;
      patch = rest;
      account.status = "limited";
    }
    Object.assign(account, patch);
    for (const key of Object.keys(account) as Array<keyof Account>) if (account[key] === undefined) delete account[key];
    writeStore(store);
    return account;
  });
}

/** Records a verified sign-in. An active cooldown is preserved: a login check never clears a known limit. */
export function markReady(id: string) {
  const now = new Date().toISOString();
  const current = getAccount(id);
  const limitActive = current?.status === "limited" && current.limitedUntil && Date.parse(current.limitedUntil) > Date.now();
  updateAccount(id, limitActive ? { verifiedAt: now, lastUsedAt: now } : { status: "ready", verifiedAt: now, lastUsedAt: now });
}

export function markNeedsAuth(id: string) {
  const current = getAccount(id);
  if (current?.status === "limited" && current.limitedUntil && Date.parse(current.limitedUntil) > Date.now()) {
    updateAccount(id, { verifiedAt: undefined });
    return;
  }
  updateAccount(id, { status: "logged_out", verifiedAt: undefined });
}

export function markUsed(id: string) {
  updateAccount(id, { lastUsedAt: new Date().toISOString() });
}

/**
 * Persists a provider-reported limit. The cooldown is stored with the account so every process and restart sees
 * it, and it can only be EXTENDED: a later, shorter value never shortens an active cooldown.
 */
export function recordLimit(id: string, info: LimitInfo, source: "retry-after" | "banner" | "user" | "default" = "banner") {
  const { until, known } = cooldownUntil(info, loadConfig().pacing.limitCooldownMin);
  return locked(`${paths.accounts}.lock`, () => {
    const store = readStore();
    let account = store.accounts.find((a) => a.id === id);
    if (!account) {
      const implicit = getAccount(id);
      if (!implicit) return null;
      account = implicit;
      store.accounts.push(account);
    }
    const previous = account.limitedUntil ? Date.parse(account.limitedUntil) : 0;
    const next = Math.max(previous, until.getTime());
    const extended = next > previous;
    account.status = "limited";
    account.limitedUntil = new Date(next).toISOString();
    if (extended) {
      account.limitSource = known ? source : "default";
      account.limitConfidence = known ? info.confidence : "none";
      account.limitNote = known ? info.note : `${info.note}; reset time unknown, resting ${loadConfig().pacing.limitCooldownMin} min as a precaution`;
    }
    writeStore(store);
    return { until: account.limitedUntil, known: account.limitSource !== "default", note: account.limitNote };
  });
}

export function markLimited(id: string, message: string, source: "retry-after" | "banner" = "banner") {
  return recordLimit(id, parseLimitMessage(message), source)?.until ?? new Date().toISOString();
}

export function nextWindowFor(provider: string, accounts: Account[]): number {
  const used = new Set(accounts.filter((a) => a.provider === provider).map((a) => a.window));
  let window = 1;
  while (used.has(window)) window++;
  return window;
}

export function addAccount(provider: string, tier: Tier, label?: string): Account {
  return locked(`${paths.accounts}.lock`, () => {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(provider) || !TIERS.includes(tier)) throw new AiMorseError("INVALID_INPUT", "Invalid provider or plan.");
    const store = readStore();
    // Turning implicit accounts into real ones keeps their window and sign-in status.
    const existing = store.accounts.filter((a) => a.provider === provider);
    if (existing.length === 1 && existing[0].implicit) {
      Object.assign(existing[0], { tier, label, implicit: undefined });
      delete existing[0].implicit;
      writeStore(store);
      return existing[0];
    }
    const window = nextWindowFor(provider, store.accounts);
    if (window > 9) throw new AiMorseError("INVALID_INPUT", "aimorse supports up to 9 accounts per provider.");
    const account: Account = {
      id: `${provider}-${window}`,
      provider,
      tier,
      window,
      label,
      status: "unknown",
      createdAt: new Date().toISOString(),
    };
    if (!label) delete account.label;
    store.accounts.push(account);
    writeStore(store);
    return account;
  });
}

export function removeAccount(id: string): boolean {
  return locked(`${paths.accounts}.lock`, () => {
    const store = readStore();
    const before = store.accounts.length;
    store.accounts = store.accounts.filter((a) => a.id !== id);
    if (store.accounts.length === before) return false;
    writeStore(store);
    return true;
  });
}

export interface InventoryEntry {
  provider: string;
  tier: Tier;
  label?: string;
}

/**
 * Replaces the saved inventory with what the user said they have. Account N of each provider goes to
 * window N, and the sign-in status of accounts that already existed in that window is kept.
 */
export function setInventory(entries: InventoryEntry[]): Account[] {
  return locked(`${paths.accounts}.lock`, () => {
    if (entries.some((e) => !/^[a-z0-9][a-z0-9-]*$/.test(e.provider) || !TIERS.includes(e.tier)) || entries.some((e) => entries.filter((x) => x.provider === e.provider).length > 9)) throw new AiMorseError("INVALID_INPUT", "Invalid provider, plan, or account count (maximum 9 per provider).");
    const store = readStore();
    const next: Account[] = [];
    const counters = new Map<string, number>();
    for (const entry of entries) {
      const window = (counters.get(entry.provider) ?? 0) + 1;
      counters.set(entry.provider, window);
      const previous = store.accounts.find((a) => a.provider === entry.provider && a.window === window);
      const account: Account = {
        id: `${entry.provider}-${window}`,
        provider: entry.provider,
        tier: entry.tier,
        window,
        label: entry.label,
        status: previous?.status ?? "unknown",
        verifiedAt: previous?.verifiedAt,
        limitedUntil: previous?.limitedUntil,
        lastUsedAt: previous?.lastUsedAt,
        createdAt: previous?.createdAt ?? new Date().toISOString(),
      };
      for (const key of Object.keys(account) as Array<keyof Account>) if (account[key] === undefined) delete account[key];
      next.push(account);
    }
    writeStore({ version: 1, inventoryConfirmedAt: new Date().toISOString(), accounts: next });
    return next;
  });
}

export function describeAccount(account: Account): string {
  const tier = account.tier === "unknown" ? "plan unknown" : account.tier;
  return `${account.id}${account.label ? ` "${account.label}"` : ""} (${tier}, window ${account.window})`;
}

export function statusLabel(account: Account): string {
  switch (account.status) {
    case "ready":
      return account.verifiedAt ? `signed in (checked ${timeAgo(account.verifiedAt)})` : "signed in";
    case "logged_out":
      return "needs sign-in";
    case "limited":
      return `rate-limited until ${account.limitedUntil ? new Date(account.limitedUntil).toLocaleTimeString() : "later"}`;
    case "pending_login":
      return "waiting for sign-in";
    default:
      return "not checked yet";
  }
}

function timeAgo(iso: string): string {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

/** Trust a recent successful check instead of asking the user to sign in again. */
export function recentlyVerified(account: Account): boolean {
  if (account.status !== "ready" || !account.verifiedAt) return false;
  const age = Date.now() - Date.parse(account.verifiedAt);
  return age >= 0 && age < loadConfig().accounts.trustLoginHours * 3_600_000;
}

export function windowsInUse(): number[] {
  const windows = new Set<number>([1]);
  for (const account of readStore().accounts) windows.add(account.window);
  try {
    for (const name of fs.readdirSync(paths.profilesRoot)) {
      const match = name.match(/^window-(\d+)$/);
      if (match) windows.add(Number(match[1]));
    }
  } catch {
    /* no extra profiles yet */
  }
  return [...windows].sort((a, b) => a - b);
}

export function accountsFile(): string {
  return path.resolve(paths.accounts);
}
