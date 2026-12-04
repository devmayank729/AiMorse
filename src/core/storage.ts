import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { ensureDir, paths } from "./paths.js";
import { AiMorseError } from "./errors.js";

const isWindows = process.platform === "win32";

// ------------------------------------------------------------------ atomic private files

function syncDir(dir: string) {
  if (isWindows) return;
  try {
    const fd = fs.openSync(dir, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* best effort */ }
}

/** Atomic, private (0600) write: temp file in the same directory, fsync, rename. Never leaves a half-written file. */
export function writePrivateFile(file: string, data: string | Buffer): void {
  ensureDir(path.dirname(file));
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
    if (!isWindows) fs.chmodSync(file, 0o600);
    syncDir(path.dirname(file));
  } finally { fs.rmSync(temp, { force: true }); }
}

export function writePrivateJson(file: string, value: unknown): void {
  writePrivateFile(file, JSON.stringify(value, null, 2) + "\n");
}

/**
 * Reads a JSON store. A missing file returns undefined. A file that cannot be parsed or fails validation is
 * COPIED to `<file>.corrupt-<timestamp>` (the original stays untouched) and a CONFIG_ERROR is thrown, so the
 * next write cannot silently replace data the user may want to recover.
 */
export function readJsonStore<T>(file: string, validate: (value: unknown) => T): T | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return validate(JSON.parse(raw));
  } catch (error) {
    const preserved = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    try {
      if (!fs.readdirSync(path.dirname(file)).some((name) => name.startsWith(`${path.basename(file)}.corrupt-`))) {
        fs.copyFileSync(file, preserved, fs.constants.COPYFILE_EXCL);
        if (!isWindows) fs.chmodSync(preserved, 0o600);
      }
    } catch { /* preservation is best effort; the original is never modified */ }
    throw new AiMorseError("CONFIG_ERROR", `${path.basename(file)} is unreadable or invalid (${(error as Error).message}). The original was left untouched and a recovery copy was kept next to it.`, {
      hint: `Inspect or restore ${file}. AiMoRSE will not overwrite it until it is valid again.`,
    });
  }
}

// ------------------------------------------------------------------ leases (cross-process exclusion)

export interface LeaseOwner {
  version: 1;
  pid: number;
  host: string;
  token: string;
  startedAt: string;
  purpose?: string;
}

export type LeaseState = "free" | "held" | "orphan" | "ambiguous";
export interface LeaseDiagnosis {
  file: string;
  state: LeaseState;
  owner?: LeaseOwner;
  reason: string;
}

/** A lock directory without a readable owner file younger than this is assumed to be initialising. */
const INIT_GRACE_MS = 10_000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function readOwner(file: string): LeaseOwner | undefined {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(file, "owner.json"), "utf8")) as LeaseOwner;
    if (owner.version === 1 && Number.isInteger(owner.pid) && owner.pid > 0 && typeof owner.host === "string" && typeof owner.token === "string") return owner;
  } catch { /* unreadable */ }
  return undefined;
}

/**
 * Conservative classification of a lock. "orphan" requires a readable owner record from THIS host whose
 * process provably no longer exists. Everything uncertain is "held" or "ambiguous" and is never taken over
 * automatically.
 */
export function diagnoseLease(file: string): LeaseDiagnosis {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); } catch { return { file, state: "free", reason: "no lock present" }; }
  if (!stat.isDirectory()) return { file, state: "ambiguous", reason: "lock path is not a directory" };
  const owner = readOwner(file);
  if (!owner) {
    const young = Date.now() - stat.mtimeMs < INIT_GRACE_MS;
    return young
      ? { file, state: "held", reason: "lock is being created by another process" }
      : { file, state: "ambiguous", reason: "owner record is missing or unreadable (a crash during acquisition, or another tool wrote here)" };
  }
  if (owner.host !== os.hostname()) return { file, state: "held", owner, reason: `owned by another host (${owner.host}); cannot verify` };
  if (pidAlive(owner.pid)) return { file, state: "held", owner, reason: `process ${owner.pid} is running` };
  return { file, state: "orphan", owner, reason: `process ${owner.pid} no longer exists` };
}

const held = new Map<string, () => void>();
let exitHookInstalled = false;

/** Releases every lease this process still holds. Used on host exit and signals. */
export function releaseAllLeases(): number {
  const releases = [...held.values()];
  for (const release of releases) { try { release(); } catch { /* ignore */ } }
  return releases.length;
}

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => { releaseAllLeases(); });
}

/** Removes a lock only if it is still the exact orphan that was diagnosed. */
export function recoverLease(file: string, options: { force?: boolean } = {}): { recovered: boolean; diagnosis: LeaseDiagnosis } {
  const diagnosis = diagnoseLease(file);
  const allowed = diagnosis.state === "orphan" || (options.force === true && diagnosis.state === "ambiguous");
  if (!allowed) return { recovered: false, diagnosis };
  const parked = `${file}.recovering-${randomUUID()}`;
  try { fs.renameSync(file, parked); } catch { return { recovered: false, diagnosis }; }
  const movedToken = readOwner(parked)?.token;
  if (diagnosis.owner && movedToken !== diagnosis.owner.token) {
    // A different (possibly live) owner took the path between diagnosis and move: put it back.
    try { fs.renameSync(parked, file); } catch { /* leave parked copy for manual inspection */ }
    return { recovered: false, diagnosis: { ...diagnosis, state: "held", reason: "lock changed owner during recovery; restored" } };
  }
  fs.rmSync(parked, { recursive: true, force: true });
  return { recovered: true, diagnosis };
}

/** Exclusive cross-process lease. Provably dead owners are recovered; live and ambiguous locks are never stolen. */
export function tryLease(file: string, purpose?: string): (() => void) | null {
  ensureDir(path.dirname(file));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(file, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt === 0 && recoverLease(file).recovered) continue;
      return null;
    }
    const token = randomUUID();
    const owner: LeaseOwner = { version: 1, pid: process.pid, host: os.hostname(), token, startedAt: new Date().toISOString(), purpose };
    try { writePrivateJson(path.join(file, "owner.json"), owner); }
    catch (error) { fs.rmSync(file, { recursive: true, force: true }); throw error; }
    installExitHook();
    const release = () => {
      held.delete(token);
      try {
        const current = readOwner(file);
        if (current?.token === token) fs.rmSync(file, { recursive: true, force: true });
      } catch { /* already released */ }
    };
    held.set(token, release);
    return release;
  }
  return null;
}

/** Runs `run` while holding the lease, retrying with jitter for up to `waitMs` when another live process holds it. */
export function locked<T>(file: string, run: () => T, waitMs = 5000): T {
  const deadline = Date.now() + waitMs;
  let release = tryLease(file, "state-update");
  while (!release && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + Math.floor(Math.random() * 60));
    release = tryLease(file, "state-update");
  }
  if (!release) {
    const diagnosis = diagnoseLease(file);
    throw new AiMorseError("CONFIG_ERROR", `Another process is updating local state (${diagnosis.reason}). No changes were written.`, {
      hint: diagnosis.state === "orphan" || diagnosis.state === "ambiguous"
        ? "Run `aimorse locks` to diagnose and recover a stale lock."
        : "Retry shortly.",
    });
  }
  try { return run(); } finally { release(); }
}

/** All lock directories under the data folder (leases + state-file locks). */
export function listLocks(): string[] {
  const found: string[] = [];
  const scan = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name.endsWith(".lock")) found.push(full);
      else if (entry.isDirectory() && depth > 0 && ["leases", "handoffs", "jobs", "evidence"].includes(entry.name)) scan(full, depth - 1);
    }
  };
  scan(paths.home, 2);
  return found;
}

// ------------------------------------------------------------------ permissions

/** Restricts a directory to the current Windows user. Untested outside Windows; failures are reported, not hidden. */
export function hardenWindowsAcl(dir: string): { applied: boolean; detail: string } {
  if (!isWindows) return { applied: false, detail: "not Windows" };
  const user = process.env.USERNAME;
  if (!user) return { applied: false, detail: "USERNAME is not set" };
  const result = spawnSync("icacls", [dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`], { windowsHide: true, encoding: "utf8" });
  return result.status === 0 ? { applied: true, detail: "icacls applied" } : { applied: false, detail: (result.stderr || result.stdout || "icacls failed").trim().slice(0, 200) };
}

export interface PermissionReport { platform: string; changed: number; checked: number; windows?: { applied: boolean; detail: string } }

/**
 * Tightens existing artifacts (state, logs, debug output, handoffs, jobs) to owner-only. Browser profiles are
 * managed by the browser and only their top directory is restricted. Symlinks are never followed.
 */
export function tightenPermissions(root = paths.home, maxEntries = 20_000): PermissionReport {
  const report: PermissionReport = { platform: process.platform, changed: 0, checked: 0 };
  if (!fs.existsSync(root)) return report;
  if (isWindows) { report.windows = hardenWindowsAcl(root); return report; }
  const skipDeep = new Set(["browser-profile", "profiles"]);
  const visit = (target: string, deep: boolean) => {
    if (report.checked >= maxEntries) return;
    let stat: fs.Stats;
    try { stat = fs.lstatSync(target); } catch { return; }
    if (stat.isSymbolicLink()) return;
    report.checked++;
    const wanted = stat.isDirectory() ? 0o700 : 0o600;
    if ((stat.mode & 0o077) !== 0) {
      try { fs.chmodSync(target, (stat.mode & 0o777 & ~0o077) | (wanted & 0o700)); report.changed++; } catch { /* not ours */ }
    }
    if (!stat.isDirectory() || deep) return;
    for (const name of fs.readdirSync(target)) visit(path.join(target, name), skipDeep.has(name));
  };
  visit(root, false);
  return report;
}

let homePrepared: string | undefined;
/** Idempotent per process: creates the data folder and restricts permissions once. */
export function ensurePrivateHome(): void {
  const home = paths.home;
  if (homePrepared === home) return;
  ensureDir(home);
  try { tightenPermissions(home, 2000); } catch { /* best effort */ }
  homePrepared = home;
}
