import fs from "node:fs";
import path from "node:path";
import { getAccount, listAccounts, updateAccount } from "../core/accounts.js";
import { loadConfig } from "../core/config.js";
import { runningBrowserPort, sessionFor } from "../core/browser.js";
import { AiMorseError } from "../core/errors.js";
import { paths, profileDir } from "../core/paths.js";
import { tryLease } from "../core/storage.js";
import { getProvider } from "../providers/registry.js";

/** Explicit provider logout. Host disconnects must not clear persistent browser sessions. */
export async function logoutAccount(id: string) {
  const account = getAccount(id);
  if (!account) throw new AiMorseError("INVALID_INPUT", "Unknown account.");
  // Hold every concurrency slot of this account so no request can start (in any process) while storage is cleared.
  const slots = loadConfig().pacing.perProviderConcurrency;
  const held: Array<() => void> = [];
  for (let slot = 0; slot < slots; slot++) {
    const lease = tryLease(path.join(paths.leases, `${account.id}.slot-${slot}.lock`), "logout");
    if (lease) held.push(lease);
  }
  const release = () => held.forEach((r) => r());
  if (held.length < slots) {
    release();
    throw new AiMorseError("PROFILE_IN_USE", "This account has active work or an orphan lease. Stop its work (or see `aimorse locks`) before logging out.");
  }
  try {
    const provider = getProvider(account.provider);
    const origins = [...new Set([provider.homepage, provider.newChatUrl].map((url) => new URL(url).origin))];
    const context = await sessionFor(account.window).context();
    for (const page of context.pages()) {
      if (origins.some((origin) => page.url().startsWith(`${origin}/`))) await page.close();
    }
    const page = await context.newPage();
    try {
      const cdp = await context.newCDPSession(page);
      try {
        for (const origin of origins) {
          const hostname = new URL(origin).hostname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          await context.clearCookies({ domain: new RegExp(`(^|\\.)${hostname}$`) });
          await cdp.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" });
        }
      } finally { await cdp.detach().catch(() => undefined); }
    } finally { await page.close().catch(() => undefined); }
    updateAccount(id, { status: account.status === "limited" ? "limited" : "logged_out", verifiedAt: undefined });
    return { account: id, loggedOut: true, warning: "Provider-origin data cleared. Identity-provider SSO sessions may remain; sign out of those in the dedicated browser if you need full sign-out. Known cooldowns are retained." };
  } finally { release(); }
}

/**
 * Explicit, separate profile removal: deletes the dedicated browser profile (ALL sign-ins of every account that
 * lives in that window). Refuses while the browser is running or a lease is held. Known cooldowns are preserved.
 */
export async function removeProfile(window: number, confirmed: boolean) {
  if (!confirmed) throw new AiMorseError("INVALID_INPUT", `This permanently deletes browser profile window ${window} and every sign-in saved in it. Repeat with --yes to confirm.`);
  const dir = profileDir(window);
  if (await runningBrowserPort(window)) throw new AiMorseError("PROFILE_IN_USE", `Browser window ${window} is running. Stop it first with \`aimorse stop\`.`);
  const release = tryLease(path.join(paths.leases, `browser-${window}.lock`), "profile-removal");
  if (!release) throw new AiMorseError("PROFILE_IN_USE", `Window ${window} is starting or in use (or an orphan lease exists: see \`aimorse locks\`).`);
  try {
    const real = fs.existsSync(dir) ? fs.realpathSync(dir) : undefined;
    if (real && !real.startsWith(fs.realpathSync(paths.home) + path.sep)) throw new AiMorseError("POLICY_BLOCKED", "Profile path resolves outside the AiMoRSE data folder; refusing to delete it.");
    if (real) fs.rmSync(real, { recursive: true, force: true });
    const affected = listAccounts().filter((a) => a.window === window);
    for (const account of affected) updateAccount(account.id, { status: account.status === "limited" ? "limited" : "logged_out", verifiedAt: undefined });
    return { window, removed: Boolean(real), accounts: affected.map((a) => a.id), note: "Known cooldowns were kept." };
  } finally { release(); }
}
