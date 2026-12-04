import fs from "node:fs";
import type { ProviderOverride } from "../providers/types.js";
import { AiMorseError } from "./errors.js";
import { log } from "./logger.js";
import { ensureDir, paths } from "./paths.js";
import { writePrivateFile } from "./storage.js";
import { envVar, isPlainObject, parseJsonc } from "./util.js";

export type ExecutionMode = "manual_handoff" | "local_model" | "experimental_browser";
export const EXECUTION_MODES: ExecutionMode[] = ["manual_handoff", "local_model", "experimental_browser"];

export interface AiMorseConfig {
  /**
   * manual_handoff (default): nothing is automated; you paste prepared packets into a website yourself.
   * local_model: prompts go to a loopback model server such as Ollama.
   * experimental_browser: legacy automation of consumer chat websites; disabled unless you choose it.
   */
  mode: ExecutionMode;
  safety: {
    /** Debug screenshots/page dumps can contain private content; off by default. */
    debugArtifacts: boolean;
    /** Only accounts the user explicitly identified as free are selected. Unknown tiers are excluded. */
    freeOnly: boolean;
    /** Longest an abortable queue waits for an account lease or pacing gap before giving up. */
    queueTimeoutSec: number;
  };
  localModel: {
    /** Must resolve to a loopback address (127.0.0.1, ::1, localhost). */
    endpoint: string;
    /** Model name exactly as the local server lists it. Never downloaded automatically. */
    model: string;
    timeoutSec: number;
    /** Context window requested from the server (tokens). */
    numCtx: number;
    /** Largest prompt (characters) sent to the local model. */
    maxPromptChars: number;
  };
  evidence: {
    /** Extra verification command prefixes (run without a shell), e.g. "make test". */
    allow: string[];
    commandTimeoutSec: number;
  };
  privacy: {
    /** Handoffs, jobs, evidence, debug files and logs older than this are removable with `aimorse privacy clean`. */
    retentionDays: number;
  };
  /** Absolute path to Chrome/Edge/Brave/Chromium. Auto-detected when empty. */
  browserPath?: string;
  /** Extra command-line flags for the browser. */
  browserArgs: string[];
  defaults: {
    /** Provider used by ask/second_opinion when none is given. */
    textProvider: string;
    /** Providers asked by ask_council when none are given. */
    council: string[];
    /** Image providers in fallback order. */
    imageProviders: string[];
    textTimeoutSec: number;
    imageTimeoutSec: number;
    /** How long to wait for the user to solve a CAPTCHA before giving up. */
    humanWaitSec: number;
    /** Use temporary/incognito chats when the provider supports it. */
    privateChats: boolean;
  };
  pacing: {
    /** Max simultaneous chats per account. */
    perProviderConcurrency: number;
    /** Max accounts working in parallel on one batch. */
    maxParallelAccounts: number;
    /** How long a rate-limited account rests when the site doesn't say when the limit resets. */
    limitCooldownMin: number;
    /** Minimum gap between two prompts sent to the same provider. */
    minGapMs: number;
    /** Random pause between images in a batch: [min, max] seconds. */
    batchCooldownSec: [number, number];
  };
  context: {
    maxTotalChars: number;
    maxFileChars: number;
  };
  accounts: {
    /** A sign-in verified within this many hours is trusted without re-checking. */
    trustLoginHours: number;
    /** Default sign-in window for prepare_accounts. */
    loginWindowSec: number;
    /**
     * Rough planning capacity per account per ~3 hours, by plan level. These are guesses used only to
     * suggest how many accounts a job needs; real limits are detected live and change often.
     */
    capacity: {
      image: Record<string, number>;
      text: Record<string, number>;
    };
  };
  /** Play a sound / show a notification when the user must act (CAPTCHA, login). */
  notify: boolean;
  /** Keep failed tabs open so the user can see what happened. */
  keepFailedTabs: boolean;
  providers: Record<string, ProviderOverride & Record<string, unknown>>;
}

export const DEFAULT_CONFIG: AiMorseConfig = {
  mode: "manual_handoff",
  safety: { freeOnly: true, debugArtifacts: false, queueTimeoutSec: 120 },
  localModel: { endpoint: "http://127.0.0.1:11434", model: "", timeoutSec: 300, numCtx: 8192, maxPromptChars: 60_000 },
  evidence: { allow: [], commandTimeoutSec: 600 },
  privacy: { retentionDays: 30 },
  browserArgs: [],
  defaults: {
    textProvider: "chatgpt",
    council: ["chatgpt", "gemini", "claude"],
    imageProviders: ["chatgpt", "gemini", "grok"],
    textTimeoutSec: 420,
    imageTimeoutSec: 480,
    humanWaitSec: 120,
    privateChats: false,
  },
  pacing: {
    perProviderConcurrency: 1,
    maxParallelAccounts: 1,
    limitCooldownMin: 60,
    minGapMs: 2500,
    batchCooldownSec: [4, 9],
  },
  context: {
    maxTotalChars: 400_000,
    maxFileChars: 150_000,
  },
  accounts: {
    trustLoginHours: 12,
    loginWindowSec: 300,
    capacity: {
      image: { free: 3, plus: 30, pro: 80, team: 40, unknown: 10 },
      text: { free: 15, plus: 80, pro: 300, team: 150, unknown: 40 },
    },
  },
  notify: true,
  keepFailedTabs: false,
  providers: {},
};

function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(override) || !isPlainObject(base)) return (override === undefined ? base : override) as T;
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override)) {
    if (["__proto__", "constructor", "prototype"].includes(key)) throw new AiMorseError("CONFIG_ERROR", "Unsafe configuration key.");
    const current = result[key];
    result[key] = isPlainObject(current) && isPlainObject(value) ? deepMerge(current, value) : value;
  }
  return result as T;
}

/** Flags that weaken browser isolation or let other programs drive the browser are never accepted. */
const UNSAFE_BROWSER_FLAG = /^--(?:user-data-dir|remote-debugging|remote-allow-origins|no-sandbox|disable-setuid-sandbox|disable-gpu-sandbox|disable-web-security|disable-site-isolation|disable-features=.*(?:IsolateOrigins|SitePerProcess)|ignore-certificate-errors|allow-running-insecure-content|unsafely-treat-insecure-origin|allow-file-access-from-files|disable-extensions-file-access-check|enable-automation=false)/i;
export function rejectUnsafeBrowserArgs(args: string[]): void {
  const bad = args.find((arg) => UNSAFE_BROWSER_FLAG.test(arg));
  if (bad) throw new AiMorseError("CONFIG_ERROR", `Browser flag ${bad.split("=")[0]} is not allowed: it weakens sandboxing, profile isolation or origin security.`);
}

let cached: AiMorseConfig | undefined;
let cachedHome: string | undefined;

export function loadConfig(force = false): AiMorseConfig {
  if (cached && !force && cachedHome === paths.home) return cached;
  let user: unknown = {};
  try {
    if (fs.existsSync(paths.config)) {
      user = parseJsonc(fs.readFileSync(paths.config, "utf8"));
      if (!isPlainObject(user)) throw new Error("top level must be an object");
    }
  } catch (error) {
    throw new AiMorseError("CONFIG_ERROR", `Could not read ${paths.config}: ${(error as Error).message}`);
  }
  const raw = user as Record<string, unknown>;
  const rawSafety = isPlainObject(raw.safety) ? raw.safety : {};
  if (rawSafety.rotateOnLimit === true) {
    throw new AiMorseError("CONFIG_ERROR", "safety.rotateOnLimit is no longer supported: AiMoRSE never switches accounts or providers to get around a usage limit.");
  }
  if ("browserAutomation" in rawSafety) {
    throw new AiMorseError("CONFIG_ERROR", 'safety.browserAutomation was replaced by the top-level "mode" setting ("manual_handoff" | "local_model" | "experimental_browser").');
  }
  const merged = deepMerge(structuredClone(DEFAULT_CONFIG), user);
  if (!EXECUTION_MODES.includes(merged.mode)) {
    throw new AiMorseError("CONFIG_ERROR", `mode must be one of ${EXECUTION_MODES.join(", ")}.`);
  }
  if (!merged.safety || typeof merged.safety !== "object" ||
      [merged.safety.freeOnly, merged.safety.debugArtifacts].some((value) => typeof value !== "boolean")) {
    throw new AiMorseError("CONFIG_ERROR", "safety.freeOnly and safety.debugArtifacts must be booleans.");
  }
  if (!Array.isArray(merged.evidence?.allow) || merged.evidence.allow.some((entry) => typeof entry !== "string" || /[;&|`$<>]/.test(entry))) {
    throw new AiMorseError("CONFIG_ERROR", "evidence.allow must be an array of plain command prefixes (no shell characters).");
  }
  if (typeof merged.localModel?.endpoint !== "string" || typeof merged.localModel?.model !== "string") {
    throw new AiMorseError("CONFIG_ERROR", "localModel.endpoint and localModel.model must be strings.");
  }
  const ranges: Array<[unknown, number, number, string]> = [
    [merged.safety.queueTimeoutSec, 1, 3600, "safety.queueTimeoutSec"],
    [merged.localModel.timeoutSec, 5, 3600, "localModel.timeoutSec"],
    [merged.localModel.numCtx, 512, 1_000_000, "localModel.numCtx"],
    [merged.localModel.maxPromptChars, 1000, 5_000_000, "localModel.maxPromptChars"],
    [merged.privacy?.retentionDays, 1, 3650, "privacy.retentionDays"],
    [merged.evidence?.commandTimeoutSec, 5, 7200, "evidence.commandTimeoutSec"],
    [merged.pacing?.perProviderConcurrency, 1, 8, "pacing.perProviderConcurrency"],
    [merged.pacing?.maxParallelAccounts, 1, 9, "pacing.maxParallelAccounts"],
    [merged.pacing?.minGapMs, 0, 3600000, "pacing.minGapMs"],
    [merged.pacing?.limitCooldownMin, 1, 2880, "pacing.limitCooldownMin"],
    [merged.accounts?.loginWindowSec, 30, 1800, "accounts.loginWindowSec"],
    [merged.accounts?.trustLoginHours, 0, 24, "accounts.trustLoginHours"],
    [merged.context?.maxFileChars, 1, 10000000, "context.maxFileChars"],
    [merged.context?.maxTotalChars, 1, 10000000, "context.maxTotalChars"],
  ];
  for (const [value, min, max, key] of ranges) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
      throw new AiMorseError("CONFIG_ERROR", `${key} must be a finite number between ${min} and ${max}.`);
    }
  }
  if (!Array.isArray(merged.browserArgs) || merged.browserArgs.some((arg) => typeof arg !== "string")) {
    throw new AiMorseError("CONFIG_ERROR", "browserArgs must be an array of strings.");
  }
  rejectUnsafeBrowserArgs(merged.browserArgs);
  const envPath = envVar("BROWSER_PATH");
  if (envPath) merged.browserPath = envPath;
  const envArgs = envVar("BROWSER_ARGS");
  if (envArgs) merged.browserArgs = [...merged.browserArgs, ...envArgs.split(/\s+/).filter(Boolean)];
  rejectUnsafeBrowserArgs(merged.browserArgs);
  merged.pacing.perProviderConcurrency = Math.max(1, Math.floor(merged.pacing.perProviderConcurrency || 1));
  cached = merged;
  cachedHome = paths.home;
  log.debug("config loaded", { path: paths.config });
  return merged;
}

export const CONFIG_TEMPLATE = `{
  // AiMoRSE configuration — this file accepts comments and trailing commas.
  // Docs: README.md (Configuration) and docs/AI_MORSE_ENGINEERING_REVIEW.md

  // How AiMoRSE is allowed to talk to AI services:
  //   "manual_handoff"       (default) nothing is automated. prepare_handoff writes a packet you paste into a free
  //                          AI website yourself; import_handoff reads back the answer you saved. No website login needed.
  //   "local_model"          prompts go to a model server on THIS computer (Ollama at 127.0.0.1). No account needed.
  //   "experimental_browser" legacy automation of consumer chat websites. Experimental, off by default, and only
  //                          appropriate where the provider's terms allow automation. It never solves CAPTCHAs.
  "mode": "manual_handoff",

  "safety": {
    "freeOnly": true,        // only accounts you explicitly marked "free" are used; unknown plans are excluded
    "debugArtifacts": false, // debug screenshots may contain private content; keep off unless diagnosing
    "queueTimeoutSec": 120   // longest an abortable queue waits for an account lease or pacing gap
  },

  "localModel": {
    "endpoint": "http://127.0.0.1:11434", // loopback only (Ollama default). Remote hosts are rejected.
    "model": "",                          // e.g. "llama3.2" — must already be pulled; AiMoRSE never downloads models
    "timeoutSec": 300,
    "numCtx": 8192,                       // context window requested from the server (tokens)
    "maxPromptChars": 60000
  },

  "evidence": {
    "allow": [],             // extra verification command prefixes for the evidence ledger, e.g. "make test"
    "commandTimeoutSec": 600
  },

  "privacy": {
    "retentionDays": 30      // used by \`aimorse privacy clean\` for handoffs, evidence, jobs, debug files and logs
  },

  "defaults": {
    "textProvider": "chatgpt",                 // provider for the website handoff / experimental browser mode
    "council": ["chatgpt", "gemini", "claude"],
    "imageProviders": ["chatgpt", "gemini", "grok"],
    "textTimeoutSec": 420,
    "imageTimeoutSec": 480,
    "humanWaitSec": 120,                        // time you get to solve a CAPTCHA yourself (experimental mode)
    "privateChats": false
  },

  "pacing": {
    "perProviderConcurrency": 1,   // chats at the same time per account
    "maxParallelAccounts": 1,      // accounts working at once on one batch (accounts you own; no failover on limits)
    "limitCooldownMin": 60,        // rest time when a provider reports a limit but not when it resets
    "minGapMs": 2500,              // persisted: applies across processes and restarts
    "batchCooldownSec": [4, 9]
  },

  "accounts": {
    "trustLoginHours": 12,
    "loginWindowSec": 300,
    // Rough planning guesses only — NOT live quota. Real limits are only known when a provider reports them.
    "capacity": {
      "image": { "free": 3, "plus": 30, "pro": 80, "team": 40, "unknown": 10 },
      "text": { "free": 15, "plus": 80, "pro": 300, "team": 150, "unknown": 40 }
    }
  },

  "notify": true,

  // Fix a selector after a site redesign without waiting for an update (experimental_browser only).
  "providers": {
    // "chatgpt": { "selectors": { "composer": ["#new-composer-id"] } },
  }
}
`;

export function writeConfigTemplate(overwrite = false): { path: string; created: boolean } {
  ensureDir(paths.home);
  if (fs.existsSync(paths.config) && !overwrite) return { path: paths.config, created: false };
  writePrivateFile(paths.config, CONFIG_TEMPLATE);
  cached = undefined;
  return { path: paths.config, created: true };
}
