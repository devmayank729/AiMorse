import type { Page } from "playwright-core";
import {
  getAccount,
  listAccounts,
  markReady,
  recentlyVerified,
  updateAccount,
  type Account,
} from "../core/accounts.js";
import { sessionFor } from "../core/browser.js";
import { loadConfig } from "../core/config.js";
import { NAME } from "../core/constants.js";
import { AiMorseError } from "../core/errors.js";
import { log } from "../core/logger.js";
import { alertUser } from "../core/notify.js";
import { sleep } from "../core/util.js";
import { detectLogin } from "../providers/engine.js";
import { showSignInBanner } from "../providers/page-scripts.js";
import { getProvider, listProviders } from "../providers/registry.js";
import type { ProviderDefinition } from "../providers/types.js";

export interface PrepareOptions {
  accountIds?: string[];
  providers?: string[];
  /** Sign-in window in seconds (default from config: 300 = 5 minutes). */
  windowSec?: number;
  /** Re-check even accounts verified recently. */
  force?: boolean;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface PrepareResult {
  /** Signed in during this call (checked silently or signed in by the user in the window). */
  ready: Account[];
  /** Trusted from a recent check — nothing was opened for these. */
  alreadyReady: Account[];
  /** Signed in but resting after hitting a usage limit. */
  limited: Account[];
  notReady: Array<{ account: Account; reason: string }>;
  windowSec: number;
  /** Seconds the user actually spent signing in (0 when no window was needed). */
  waitedSec: number;
}

interface Pending {
  account: Account;
  def: ProviderDefinition;
  page: Page;
}

function resolveTargets(options: PrepareOptions): Account[] {
  if (options.accountIds?.length) {
    return options.accountIds.map((id) => {
      const account = getAccount(id.trim());
      if (!account) throw new AiMorseError("INVALID_INPUT", `Unknown account "${id}". See \`${NAME} accounts\`.`);
      return account;
    });
  }
  const providers = options.providers?.length ? options.providers.map((p) => getProvider(p).id) : listProviders().map((p) => p.id);
  return providers.flatMap((provider) => listAccounts(provider));
}

function formatRemaining(ms: number) {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * Makes accounts ready for a job:
 *  1. accounts verified recently are trusted (nothing opens — no repeated sign-ins);
 *  2. the rest are checked silently in their own window (saved sign-ins usually just work);
 *  3. only accounts that really are signed out get a sign-in tab, and the user has a fixed window
 *     (default 5 minutes). When it closes, work continues with whatever is ready.
 */
export async function prepareAccounts(options: PrepareOptions = {}): Promise<PrepareResult> {
  const config = loadConfig();
  const windowSec = Math.min(1800, Math.max(30, Math.round(options.windowSec ?? config.accounts.loginWindowSec)));
  const progress = options.onProgress ?? (() => undefined);
  const targets = resolveTargets(options);
  const result: PrepareResult = { ready: [], alreadyReady: [], limited: [], notReady: [], windowSec, waitedSec: 0 };

  const toCheck: Account[] = [];
  for (const account of targets) {
    if (account.status === "limited") result.limited.push(account);
    else if (!options.force && recentlyVerified(account)) result.alreadyReady.push(account);
    else toCheck.push(account);
  }
  if (!toCheck.length) return result;

  // Silent check, in parallel across windows (one tab at a time per window).
  progress(`checking saved sign-ins for ${toCheck.map((a) => a.id).join(", ")}`);
  const byWindow = new Map<number, Account[]>();
  for (const account of toCheck) byWindow.set(account.window, [...(byWindow.get(account.window) ?? []), account]);
  const pending: Pending[] = [];
  await Promise.all(
    [...byWindow.entries()].map(async ([window, accounts]) => {
      for (const account of accounts) {
        const def = getProvider(account.provider);
        let page: Page | undefined;
        try {
          page = await sessionFor(window).newPage();
          await page.goto(def.homepage, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => undefined);
          await sleep(def.timing.settleMs);
          const state = await detectLogin(page, def, 15_000);
          if (state === "logged_in") {
            markReady(account.id);
            result.ready.push({ ...account, status: "ready" });
            await page.close().catch(() => undefined);
            progress(`✓ ${account.id} is already signed in`);
          } else {
            pending.push({ account, def, page });
          }
        } catch (error) {
          await page?.close().catch(() => undefined);
          result.notReady.push({ account, reason: `could not open window ${window}: ${(error as Error).message.split("\n")[0]}` });
        }
      }
    }),
  );
  if (!pending.length) return result;

  // Sign-in window.
  const started = Date.now();
  const deadline = started + windowSec * 1000;
  for (const item of pending) updateAccount(item.account.id, { status: "pending_login" });
  const list = pending.map((p) => `${p.def.name} (${p.account.id}, window ${p.account.window})`).join(", ");
  alertUser(`${NAME}: please sign in`, `Sign in to ${pending.length} account(s) in the ${NAME} windows — ${formatRemaining(windowSec * 1000)} left.`);
  progress(`waiting up to ${formatRemaining(windowSec * 1000)} for you to sign in: ${list}`);
  for (const item of pending) await item.page.bringToFront().catch(() => undefined);

  const banner = async (item: Pending) => {
    const label = item.account.label ? ` "${item.account.label}"` : "";
    const tier = item.account.tier === "unknown" ? "" : ` · ${item.account.tier} plan`;
    await item.page
      .evaluate(showSignInBanner, {
        title: `${NAME} · window ${item.account.window} — sign in to ${item.def.name}`,
        detail: `Use your ${item.def.name} account${label}${tier}. Each window needs a different account. ${formatRemaining(deadline - Date.now())} left.`,
      })
      .catch(() => undefined);
  };

  const waiting = new Set(pending);
  let lastReport = Date.now();
  try {
    while (waiting.size && Date.now() < deadline) {
      if (options.signal?.aborted) break;
      for (const item of [...waiting]) {
        if (item.page.isClosed()) {
          waiting.delete(item);
          updateAccount(item.account.id, { status: "logged_out" });
          result.notReady.push({ account: item.account, reason: "the sign-in tab was closed" });
          continue;
        }
        const state = await detectLogin(item.page, item.def, 0).catch(() => "unknown" as const);
        if (state === "logged_in") {
          waiting.delete(item);
          markReady(item.account.id);
          result.ready.push({ ...item.account, status: "ready" });
          progress(`✓ ${item.account.id} signed in`);
          await sleep(600);
          await item.page.close().catch(() => undefined);
        } else {
          await banner(item);
        }
      }
      if (Date.now() - lastReport > 30_000 && waiting.size) {
        lastReport = Date.now();
        progress(`${waiting.size} account(s) still waiting for sign-in — ${formatRemaining(deadline - Date.now())} left`);
      }
      await sleep(2500);
    }
  } finally {
    for (const item of waiting) {
      updateAccount(item.account.id, { status: "logged_out" });
      result.notReady.push({
        account: item.account,
        reason: options.signal?.aborted ? "cancelled" : `not signed in within ${formatRemaining(windowSec * 1000)}`,
      });
      await item.page.close().catch(() => undefined);
    }
    result.waitedSec = Math.round((Date.now() - started) / 1000);
    log.info("prepare_accounts finished", {
      ready: result.ready.map((a) => a.id),
      notReady: result.notReady.map((n) => n.account.id),
    });
  }
  return result;
}

export function formatPrepareResult(result: PrepareResult): string {
  const lines: string[] = [];
  const ready = [...result.alreadyReady, ...result.ready];
  lines.push(`Ready: ${ready.length ? ready.map((a) => a.id).join(", ") : "none"}.`);
  if (result.limited.length) {
    lines.push(
      `Resting after a usage limit: ${result.limited
        .map((a) => `${a.id}${a.limitedUntil ? ` (until ${new Date(a.limitedUntil).toLocaleTimeString()})` : ""}`)
        .join(", ")}.`,
    );
  }
  if (result.notReady.length) {
    lines.push(`Not available: ${result.notReady.map((n) => `${n.account.id} (${n.reason})`).join(", ")}.`);
    lines.push("Continue the work with the ready accounts — aimorse only uses accounts that are signed in.");
  }
  if (result.waitedSec) lines.push(`Sign-in window: ${result.waitedSec}s of ${result.windowSec}s used.`);
  return lines.join("\n");
}
