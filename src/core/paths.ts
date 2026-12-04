import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { envVar, expandHome } from "./util.js";

/**
 * Data folder resolution: AIMORSE_HOME (or legacy TABMIND_HOME) > ~/.aimorse > an existing legacy ~/.tabmind.
 * An existing legacy folder is reused in place, because moving it would orphan the saved browser profiles.
 */
function homeDir(): string {
  const fromEnv = envVar("HOME");
  if (fromEnv && fromEnv.trim()) return path.resolve(expandHome(fromEnv.trim()));
  const fresh = path.join(os.homedir(), ".aimorse");
  const legacy = path.join(os.homedir(), ".tabmind");
  if (!fs.existsSync(fresh) && fs.existsSync(legacy)) return legacy;
  return fresh;
}

export const paths = {
  get home() { return homeDir(); },
  get profile() { return path.join(homeDir(), "browser-profile"); },
  get accounts() { return path.join(homeDir(), "accounts.json"); },
  get profilesRoot() { return path.join(homeDir(), "profiles"); },
  get config() { return path.join(homeDir(), "config.json"); },
  get debug() { return path.join(homeDir(), "debug"); },
  get jobs() { return path.join(homeDir(), "jobs"); },
  get logs() { return path.join(homeDir(), "logs"); },
  get tmp() { return path.join(homeDir(), "tmp"); },
  get leases() { return path.join(homeDir(), "leases"); },
  get handoffs() { return path.join(homeDir(), "handoffs"); },
  get startPage() { return path.join(homeDir(), "start.html"); },
};

/** Browser profile for account window N. Window 1 is the original profile, so existing sign-ins keep working. */
export function profileDir(window: number): string {
  if (!Number.isInteger(window) || window < 1 || window > 9) throw new Error("Invalid browser window number (expected 1–9).");
  return window <= 1 ? paths.profile : path.join(paths.profilesRoot, `window-${window}`);
}

/** Creates a directory that only the current OS user can use. On Windows see hardenWindowsAcl in storage.ts. */
export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
