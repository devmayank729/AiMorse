import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { loadConfig } from "./config.js";
import { AUTHOR, NAME, VERSION } from "./constants.js";
import { AiMorseError } from "./errors.js";
import { log } from "./logger.js";
import { listAccounts } from "./accounts.js";
import { ensureDir, paths, profileDir } from "./paths.js";
import { envVar, sleep } from "./util.js";
import { tryLease } from "./storage.js";

export interface BrowserInfo {
  path: string;
  label: string;
  isSnap: boolean;
}

const LINUX_NAMES = [
  "google-chrome",
  "google-chrome-stable",
  "microsoft-edge",
  "microsoft-edge-stable",
  "brave-browser",
  "brave",
  "chromium",
  "chromium-browser",
];

function isExecutable(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function labelFor(file: string): string {
  const lower = file.toLowerCase();
  if (lower.includes("edge")) return "Microsoft Edge";
  if (lower.includes("brave")) return "Brave";
  if (lower.includes("chromium")) return "Chromium";
  if (lower.includes("canary")) return "Chrome Canary";
  return "Google Chrome";
}

function browserCandidates(): string[] {
  const home = os.homedir();
  if (process.platform === "darwin") {
    const apps = [
      "Google Chrome.app/Contents/MacOS/Google Chrome",
      "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "Brave Browser.app/Contents/MacOS/Brave Browser",
      "Chromium.app/Contents/MacOS/Chromium",
      "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    ];
    return apps.flatMap((app) => [path.join("/Applications", app), path.join(home, "Applications", app)]);
  }
  if (process.platform === "win32") {
    const roots = [
      process.env.LOCALAPPDATA,
      process.env.PROGRAMFILES,
      process.env["PROGRAMFILES(X86)"],
      process.env.ProgramW6432,
    ].filter((root): root is string => Boolean(root));
    const relatives = [
      "Google\\Chrome\\Application\\chrome.exe",
      "Microsoft\\Edge\\Application\\msedge.exe",
      "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
      "Chromium\\Application\\chrome.exe",
    ];
    return relatives.flatMap((rel) => roots.map((root) => path.join(root, rel)));
  }
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const fromPath = LINUX_NAMES.flatMap((name) => dirs.map((dir) => path.join(dir, name)));
  return [
    ...fromPath,
    "/opt/google/chrome/chrome",
    "/opt/microsoft/msedge/msedge",
    "/opt/brave.com/brave/brave",
    "/snap/bin/chromium",
  ];
}

export function findBrowser(): BrowserInfo | null {
  const configured = loadConfig().browserPath;
  if (configured) {
    if (!isExecutable(configured)) {
      throw new AiMorseError("BROWSER_NOT_FOUND", `Configured browser not found or not executable: ${configured}`);
    }
    return { path: configured, label: labelFor(configured), isSnap: configured.startsWith("/snap/") };
  }
  const seen = new Set<string>();
  const snaps: BrowserInfo[] = [];
  for (const candidate of browserCandidates()) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (!isExecutable(candidate)) continue;
    let real = candidate;
    try {
      real = fs.realpathSync(candidate);
    } catch {
      /* keep candidate */
    }
    const info: BrowserInfo = { path: candidate, label: labelFor(candidate), isSnap: real.startsWith("/snap/") };
    if (info.isSnap) {
      snaps.push(info);
      continue;
    }
    return info;
  }
  return snaps[0] ?? null;
}

function readDevToolsPort(window: number): number | null {
  try {
    const content = fs.readFileSync(path.join(profileDir(window), "DevToolsActivePort"), "utf8");
    const port = Number.parseInt(content.split(/\r?\n/)[0] ?? "", 10);
    return Number.isFinite(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

async function probePort(port: number, window: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return false;
    const version = await response.json() as { webSocketDebuggerUrl?: string };
    const endpoint = new URL(version.webSocketDebuggerUrl ?? "");
    const expectedPath = fs.readFileSync(path.join(profileDir(window), "DevToolsActivePort"), "utf8").split(/\r?\n/)[1];
    return endpoint.protocol === "ws:" && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) && Number(endpoint.port) === port && endpoint.pathname === expectedPath && endpoint.pathname.startsWith("/devtools/browser/");
  } catch {
    return false;
  }
}

/** Port of the running aimorse browser for an account window, or null when it is not running. */
export async function runningBrowserPort(window = 1): Promise<number | null> {
  const port = readDevToolsPort(window);
  if (port && (await probePort(port, window))) return port;
  return null;
}

function escapeHtml(text: string) {
  return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
}

export function startPagePath(window: number): string {
  return path.join(paths.home, window <= 1 ? "start.html" : `start-${window}.html`);
}

function writeStartPage(window: number) {
  let accountLines = "";
  try {
    const mine = listAccounts().filter((a) => a.window === window && !a.implicit);
    if (mine.length) {
      accountLines = `<p>Accounts that live in this window:</p><ul>${mine
        .map((a) => `<li><b>${escapeHtml(a.provider)}</b> — ${escapeHtml(a.label ?? a.id)} <span class="tier">${escapeHtml(a.tier)}</span></li>`)
        .join("")}</ul>`;
    }
  } catch {
    /* optional */
  }
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${NAME} · window ${window}</title>
<style>
  :root{color-scheme:light dark}
  body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0b0d12;color:#e7e9ee}
  .card{max-width:580px;padding:36px 40px;border:1px solid #232838;border-radius:18px;background:linear-gradient(160deg,#121624,#0d1019)}
  h1{margin:0 0 6px;font-size:26px;letter-spacing:-.02em}
  .dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:#3ddc97;box-shadow:0 0 12px #3ddc97;margin-right:10px;vertical-align:middle}
  .win{display:inline-block;margin-left:8px;padding:2px 10px;border-radius:999px;background:#1f2a44;color:#9db7ff;font-size:14px;vertical-align:middle}
  .tier{margin-left:6px;padding:1px 8px;border-radius:999px;background:#232838;color:#aab1c3;font-size:12px}
  p,ul{color:#aab1c3;margin:10px 0}
  ul{padding-left:18px}
  .credit{margin-top:22px;font-size:13px;color:#7c849a}
  b{color:#e7e9ee}
</style></head><body><div class="card">
<h1><span class="dot"></span>${NAME} is connected <span class="win">window ${window}</span></h1>
<p>This window is your coding agent's AI workspace. Tabs open and close here automatically.</p>
${accountLines}
<ul>
<li><b>Keep this window open</b> (you can minimise it). Sign-ins are saved, so you only sign in once per account.</li>
<li>Use a <b>different account in each window</b> for the same site.</li>
<li>If a CAPTCHA appears, solve it here and the agent continues.</li>
</ul>
<p class="credit">${NAME} v${VERSION} · developed by ${AUTHOR}</p>
</div></body></html>`;
  try {
    ensureDir(paths.home);
    fs.writeFileSync(startPagePath(window), html);
  } catch {
    /* optional */
  }
}

/**
 * After an abrupt shutdown Chrome shows a "Restore pages?" bubble and may treat the session as crashed.
 * Marking the profile as cleanly exited keeps every launch tidy (sign-in cookies are unaffected).
 */
function markCleanExit(profile: string) {
  const file = path.join(profile, "Default", "Preferences");
  try {
    const prefs = JSON.parse(fs.readFileSync(file, "utf8"));
    prefs.profile = { ...(prefs.profile ?? {}), exit_type: "Normal", exited_cleanly: true };
    fs.writeFileSync(file, JSON.stringify(prefs));
  } catch {
    /* first launch: no preferences yet */
  }
}

export function bridgeArgs(window = 1, extra: string[] = []): string[] {
  const config = loadConfig();
  const offset = (window - 1) * 36;
  const args = [
    `--user-data-dir=${profileDir(window)}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-features=CalculateNativeWinOcclusion",
    "--window-size=1280,900",
    `--window-position=${40 + offset},${40 + offset}`,
    ...config.browserArgs,
    ...extra,
  ];
  if (config.browserArgs.some((arg) => /^--(?:user-data-dir|remote-debugging|no-sandbox|disable-web-security|ignore-certificate-errors|remote-allow-origins)/.test(arg))) {
    throw new AiMorseError("CONFIG_ERROR", "Browser flags cannot override profile, debugging isolation, sandbox, or origin security.");
  }
  if (process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0) {
    throw new AiMorseError("CONFIG_ERROR", "Run the browser as an unprivileged user. Automatic --no-sandbox has been removed.");
  }
  if (envVar("HEADLESS") === "1" && !args.some((arg) => arg.startsWith("--headless"))) {
    args.push("--headless=new");
  }
  return args;
}

/** Launch the aimorse browser for one account window, with the DevTools bridge on a random local port. */
async function launchBridgeBrowser(window: number): Promise<number> {
  const browser = findBrowser();
  if (!browser) {
    throw new AiMorseError("BROWSER_NOT_FOUND", "No Chromium-based browser (Chrome, Edge, Brave, Chromium) was found.");
  }
  const profile = ensureDir(profileDir(window));
  try {
    fs.rmSync(path.join(profile, "DevToolsActivePort"), { force: true });
  } catch {
    /* ignore */
  }
  markCleanExit(profile);
  writeStartPage(window);
  const args = bridgeArgs(window, ["--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"]);
  const startPage = startPagePath(window);
  const startUrl = fs.existsSync(startPage) ? startPage : "about:blank";
  log.info(`Launching ${browser.label} for aimorse window ${window}`, { path: browser.path });

  let exited = false;
  let exitCode: number | null = null;
  let spawnError: Error | undefined;
  const child = spawn(browser.path, [...args, startUrl], { detached: true, stdio: "ignore", windowsHide: false });
  child.on("error", (error) => {
    spawnError = error;
  });
  child.on("exit", (code) => {
    exited = true;
    exitCode = code;
  });
  child.unref();

  const started = Date.now();
  while (Date.now() - started < 25_000) {
    if (spawnError) {
      throw new AiMorseError("BROWSER_LAUNCH_FAILED", `Could not start ${browser.label}: ${spawnError.message}`);
    }
    const port = readDevToolsPort(window);
    if (port && (await probePort(port, window))) return port;
    if (exited && Date.now() - started > 5000) {
      // Browser handed off to an already-running instance of this profile (started without the bridge).
      throw new AiMorseError(
        exitCode === 0 ? "PROFILE_IN_USE" : "BROWSER_LAUNCH_FAILED",
        exitCode === 0
          ? `The aimorse window ${window} profile is already open in a window without the agent bridge.`
          : `${browser.label} exited immediately (code ${exitCode}).`,
      );
    }
    await sleep(250);
  }
  throw new AiMorseError("BROWSER_LAUNCH_FAILED", `${browser.label} started but the DevTools bridge never came up.`);
}

/** One shared connection per process to the (long-lived) aimorse browser of one account window. */
export class BrowserSession {
  private browser?: Browser;
  private connecting?: Promise<Browser>;

  constructor(readonly window: number) {}

  private async connect(): Promise<Browser> {
    let port = await runningBrowserPort(this.window);
    if (!port) {
      const deadline = Date.now() + 30000;
      while (!port) {
        const release = tryLease(path.join(paths.home, "leases", `browser-${this.window}.lock`));
        if (release) {
          try { port = await runningBrowserPort(this.window) ?? await launchBridgeBrowser(this.window); }
          finally { release(); }
        } else {
          if (Date.now() > deadline) throw new AiMorseError("PROFILE_IN_USE", "Another process is starting this browser, or an orphan lease needs recovery.");
          await sleep(250);
          port = await runningBrowserPort(this.window);
        }
      }
    }
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 20_000 });
    browser.on("disconnected", () => {
      log.info(`Browser window ${this.window} disconnected`);
      if (this.browser === browser) this.browser = undefined;
    });
    this.browser = browser;
    return browser;
  }

  async getBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    if (!this.connecting) {
      this.connecting = this.connect().finally(() => {
        this.connecting = undefined;
      });
    }
    return this.connecting;
  }

  async context(): Promise<BrowserContext> {
    const browser = await this.getBrowser();
    const existing = browser.contexts()[0];
    if (existing) return existing;
    throw new AiMorseError("BROWSER_LAUNCH_FAILED", "Connected to the browser but it has no default context.");
  }

  async newPage(): Promise<Page> {
    try {
      const context = await this.context();
      return await context.newPage();
    } catch (error) {
      // One reconnect attempt: the user may have closed the window since the last call.
      if (error instanceof AiMorseError && error.code !== "BROWSER_CLOSED") throw error;
      this.browser = undefined;
      const context = await this.context();
      return context.newPage();
    }
  }

  async stop(): Promise<boolean> {
    const port = await runningBrowserPort(this.window);
    if (!port) return false;
    const browser = await this.getBrowser();
    try {
      const cdp = await browser.newBrowserCDPSession();
      await cdp.send("Browser.close");
    } catch {
      /* closing tears down the connection; errors are expected */
    }
    this.browser = undefined;
    return true;
  }

  /** Disconnect this process without closing the shared browser window. */
  async detach(): Promise<void> {
    const browser = this.browser;
    this.browser = undefined;
    if (!browser) return;
    try {
      // For CDP connections close() only drops the connection; the user's window stays open.
      await browser.close();
    } catch {
      /* ignore */
    }
  }
}

const sessions = new Map<number, BrowserSession>();

export function sessionFor(window = 1): BrowserSession {
  let current = sessions.get(window);
  if (!current) {
    current = new BrowserSession(window);
    sessions.set(window, current);
  }
  return current;
}

/** Window 1 — also used for utility work such as image post-processing. */
export const session = sessionFor(1);

/** A session for utility pages: any window that is already running, else window 1. */
export async function anySession(): Promise<BrowserSession> {
  for (const [window, current] of sessions) {
    if (await runningBrowserPort(window)) return current;
  }
  return session;
}

export async function detachAll(): Promise<void> {
  await Promise.all([...sessions.values()].map((current) => current.detach()));
}

export async function stopWindows(windows: number[]): Promise<number[]> {
  const stopped: number[] = [];
  for (const window of windows) {
    if (await sessionFor(window).stop()) stopped.push(window);
  }
  return stopped;
}

/** Launch an account window WITHOUT the agent bridge — the most compatible way to sign in to Google etc. */
export async function launchPlainBrowser(urls: string[], window = 1): Promise<{ exited: Promise<number | null> }> {
  const browser = findBrowser();
  if (!browser) {
    throw new AiMorseError("BROWSER_NOT_FOUND", "No Chromium-based browser (Chrome, Edge, Brave, Chromium) was found.");
  }
  const profile = ensureDir(profileDir(window));
  markCleanExit(profile);
  const child = spawn(browser.path, [...bridgeArgs(window), ...urls], { stdio: "ignore", windowsHide: false });
  const exited = new Promise<number | null>((resolve) => {
    child.on("exit", (code) => resolve(code));
    child.on("error", () => resolve(-1));
  });
  return { exited };
}
