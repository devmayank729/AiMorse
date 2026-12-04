import fs from "node:fs";
import path from "node:path";
import type { Locator, Page } from "playwright-core";
import { markNeedsAuth, markReady, recordLimit, type Account } from "../core/accounts.js";
import { parseLimitMessage, parseRetryAfter } from "../core/ratelimit.js";
import { beginSubmission, dropSubmission, requestKey, updateSubmission } from "../core/submissions.js";
import { sessionFor } from "../core/browser.js";
import { loadConfig } from "../core/config.js";
import { AiMorseError, toAiMorseError } from "../core/errors.js";
import { paths } from "../core/paths.js";
import { writePrivateJson, locked } from "../core/storage.js";
import { withAccount } from "../core/pool.js";
import { assertAllowedUrl, assertNoSecrets, safeUrl, sha256, validateConversationUrl } from "../core/security.js";
import { log } from "../core/logger.js";
import { formatDuration, oneLine, sleep, throwIfAborted } from "../core/util.js";
import { saveDebug } from "./debug.js";
import { downloadImage, type DownloadedImage } from "./download.js";
import {
  anyVisible,
  challengeState,
  composerValue,
  countMatches,
  dismissDialogs,
  extractMarkdown,
  imageSources,
  loggedOutByText,
  pageState,
  pasteFiles,
  pasteText,
  type ImageCandidate,
  type PageState,
} from "./page-scripts.js";
import type { ProviderDefinition } from "./types.js";
import { allowedOrigins } from "./registry.js";

export type Progress = (message: string) => void;

export interface PromptJob {
  def: ProviderDefinition;
  prompt: string;
  /** Absolute paths of files to attach (images, PDFs…). */
  attachments?: string[];
  conversationUrl?: string;
  privateChat?: boolean;
  mode: "text" | "image";
  timeoutMs: number;
  signal?: AbortSignal;
  onProgress?: Progress;
  requireLogin?: boolean;
  /** Pin a specific account (e.g. "chatgpt-2"). */
  accountId?: string;
  /** Prefer the highest-plan account (heavy reasoning). */
  preferHighTier?: boolean;
  /** Extra scope (e.g. output path) that distinguishes otherwise identical requests for duplicate detection. */
  dedupeScope?: string;
}

export interface AccountRef {
  id: string;
  tier: string;
  window: number;
  label?: string;
}

export interface GeneratedImage extends DownloadedImage {
  width: number;
  height: number;
  src: string;
}

export interface PromptOutcome {
  provider: string;
  providerName: string;
  markdown: string;
  conversationUrl: string;
  image?: GeneratedImage;
  warnings: string[];
  durationMs: number;
  account: AccountRef;
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
};

// ---------------------------------------------------------------- helpers

async function firstVisible(page: Page, selectors: string[], requireEnabled = false): Promise<Locator | null> {
  for (const selector of selectors) {
    try {
      const all = page.locator(selector);
      const count = Math.min(await all.count(), 10);
      for (let i = 0; i < count; i++) {
        const item = all.nth(i);
        if (!(await item.isVisible().catch(() => false))) continue;
        if (requireEnabled && !(await item.isEnabled().catch(() => false))) continue;
        return item;
      }
    } catch {
      /* invalid selector from config: skip */
    }
  }
  return null;
}

function matchPhrase(phrases: string[], ...texts: string[]): string | null {
  const haystack = texts.join(" \n ").toLowerCase();
  if (!haystack.trim()) return null;
  return phrases.find((phrase) => haystack.includes(phrase)) ?? null;
}

async function gotoSafe(page: Page, url: string) {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
  } catch (error) {
    const message = (error as Error).message;
    // Slow third-party scripts can delay domcontentloaded; the page is usually usable anyway.
    if (!/Timeout/i.test(message)) throw error;
    log.warn(`Slow page load for ${url}; continuing`);
  }
}

async function readState(
  page: Page,
  def: ProviderDefinition,
  args: { baseAssistantCount: number; assistantIndex: number; userIndex: number },
  wantImages: boolean,
  preImages: string[],
): Promise<PageState> {
  return page.evaluate(pageState, {
    sel: {
      assistantMessage: def.selectors.assistantMessage,
      userMessage: def.selectors.userMessage,
      stop: def.selectors.stop,
      errorBanner: def.selectors.errorBanner,
      generatedImage: def.selectors.generatedImage,
    },
    baseAssistantCount: args.baseAssistantCount,
    assistantIndex: args.assistantIndex,
    userIndex: args.userIndex,
    wantImages,
    preImages,
    minImageSize: 256,
  });
}

// ---------------------------------------------------------------- page readiness

/**
 * A CAPTCHA / human check is never solved or bypassed by AiMoRSE. Automatic checks (a few seconds of "checking your
 * browser") get a short grace period; a real challenge pauses the job with NEEDS_HUMAN and leaves this one tab for the user.
 */
async function handleChallenge(page: Page, job: PromptJob, progress: Progress) {
  const check = () =>
    page.evaluate(challengeState, job.def.selectors.composer).catch(() => ({ challenged: false, reason: "" }));
  let state = await check();
  if (!state.challenged) return;
  const until = Date.now() + 8000;
  while (state.challenged && Date.now() < until) {
    throwIfAborted(job.signal);
    await sleep(1000);
    state = await check();
  }
  if (!state.challenged) return;
  progress(`${job.def.name} shows a human check (${state.reason}); pausing`);
  throw new AiMorseError("NEEDS_HUMAN", `${job.def.name} is asking for human verification (${state.reason}).`, {
    provider: job.def.id,
    hint: "Paused. Solve the check yourself in the AiMoRSE browser window (the tab was left open), then run the request again. AiMoRSE never solves CAPTCHAs.",
  });
}

async function looksLoggedOut(page: Page, def: ProviderDefinition): Promise<boolean> {
  if (await page.evaluate(anyVisible, def.selectors.loggedOut).catch(() => false)) return true;
  return page
    .evaluate(loggedOutByText, {
      texts: def.phrases.loggedOutText,
      exclude: [...def.selectors.assistantMessage, ...def.selectors.userMessage],
    })
    .catch(() => false);
}

function onLoginPage(page: Page, def: ProviderDefinition): boolean {
  const url = page.url();
  return def.phrases.loginUrl.some((fragment) => url.includes(fragment));
}

/**
 * The page must be on the provider's exact origin before anything is typed, uploaded or submitted, and again after
 * every redirect. A redirect to a sign-in page of another origin means the session expired (NEEDS_AUTH); any other
 * origin is blocked.
 */
function assertOnProviderOrigin(page: Page, def: ProviderDefinition, stage: string) {
  const url = page.url();
  try {
    assertAllowedUrl(url, allowedOrigins(def), stage);
  } catch (error) {
    if (onLoginPage(page, def)) {
      throw new AiMorseError("NEEDS_AUTH", `You are not signed in to ${def.name} (redirected to a sign-in page).`, { provider: def.id });
    }
    log.warn(`unexpected origin ${safeUrl(url)} ${stage}`);
    throw error;
  }
}

async function waitUntilReady(page: Page, job: PromptJob, progress: Progress): Promise<{ composer: Locator; loggedOut: boolean }> {
  const { def } = job;
  const until = Date.now() + 45_000;
  let escaped = false;
  while (Date.now() < until) {
    throwIfAborted(job.signal);
    assertOnProviderOrigin(page, def, "after navigation");
    await handleChallenge(page, job, progress);
    if (onLoginPage(page, def)) {
      throw new AiMorseError("NEEDS_AUTH", `You are not signed in to ${def.name}.`, { provider: def.id });
    }
    const composer = await firstVisible(page, def.selectors.composer);
    const loggedOut = await looksLoggedOut(page, def);
    if (composer) {
      if (loggedOut && job.requireLogin !== false) {
        throw new AiMorseError("NEEDS_AUTH", `You are not signed in to ${def.name}.`, { provider: def.id });
      }
      // Let client-side hydration finish; some sites replace the input element right after load.
      await sleep(700);
      return { composer: (await firstVisible(page, def.selectors.composer)) ?? composer, loggedOut };
    }
    if (loggedOut) throw new AiMorseError("NEEDS_AUTH", `You are not signed in to ${def.name}.`, { provider: def.id });
    if (!escaped) {
      await page.keyboard.press("Escape").catch(() => undefined);
      escaped = true;
    }
    await page.evaluate(dismissDialogs).catch(() => 0);
    await sleep(900);
  }
  throw new AiMorseError("COMPOSER_NOT_FOUND", `Could not find the chat input on ${def.name}.`, { provider: def.id });
}

/** When continuing a conversation, wait until old messages finished rendering before taking the baseline. */
async function waitForStableHistory(page: Page, def: ProviderDefinition) {
  let previous = -1;
  for (let i = 0; i < 12; i++) {
    const count = await page.evaluate(countMatches, def.selectors.assistantMessage).catch(() => 0);
    if (count === previous && count > 0) return;
    previous = count;
    await sleep(700);
  }
}

// ---------------------------------------------------------------- input

async function sendButtonEnabled(page: Page, def: ProviderDefinition): Promise<boolean> {
  return (await firstVisible(page, def.selectors.send, true)) !== null;
}

async function clearComposer(page: Page, composer: Locator) {
  const current = await composer.evaluate(composerValue, undefined, { timeout: 4000 }).catch(() => "");
  if (!current) return;
  await composer.click({ timeout: 5000 }).catch(() => undefined);
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
}

/** Sites often swap the input element while hydrating, so always work on a freshly resolved composer. */
async function currentComposer(page: Page, def: ProviderDefinition, fallback: Locator): Promise<Locator> {
  return (await firstVisible(page, def.selectors.composer)) ?? fallback;
}

async function focusComposer(page: Page, composer: Locator) {
  try {
    await composer.click({ timeout: 6000 });
  } catch {
    await composer.focus({ timeout: 4000 }).catch(() => undefined);
  }
}

async function fillComposer(page: Page, def: ProviderDefinition, initial: Locator, text: string): Promise<Locator> {
  const probe = text.replace(/\s+/g, " ").trim().slice(0, 48);
  let composer = await currentComposer(page, def, initial);
  const contains = async () => {
    const value = await composer.evaluate(composerValue, undefined, { timeout: 4000 }).catch(() => "");
    return value.includes(probe);
  };
  await focusComposer(page, composer);
  composer = await currentComposer(page, def, composer);
  await clearComposer(page, composer);

  // 1) Synthetic paste — keeps newlines/indentation and is instant even for long prompts.
  await composer.evaluate(pasteText, text, { timeout: 5000 }).catch(() => undefined);
  await sleep(500);
  if (await contains()) return composer;
  // Long pastes are sometimes turned into an attachment chip; an enabled send button means it worked.
  if ((await composer.evaluate(composerValue, undefined, { timeout: 4000 }).catch(() => "x")) === "" && (await sendButtonEnabled(page, def))) {
    return composer;
  }

  // 2) Native text insertion (behaves like an IME commit).
  composer = await currentComposer(page, def, composer);
  await clearComposer(page, composer);
  await focusComposer(page, composer);
  await page.keyboard.insertText(text);
  await sleep(400);
  if (await contains()) return composer;

  // 3) Playwright fill.
  composer = await currentComposer(page, def, composer);
  await composer.fill(text, { timeout: 8000 }).catch(() => undefined);
  await sleep(300);
  if (await contains()) return composer;

  throw new AiMorseError("INPUT_FAILED", `Could not type the prompt into ${def.name}.`, { provider: def.id });
}

async function submit(page: Page, def: ProviderDefinition, composer: Locator, base: PageState, signal?: AbortSignal, promptText = "") {
  const probe = promptText.replace(/\s+/g, " ").trim().slice(0, 48);
  const sent = async (deadlineMs: number) => {
    const started = Date.now();
    const until = started + deadlineMs;
    while (Date.now() < until) {
      throwIfAborted(signal);
      const state = await readState(
        page,
        def,
        { baseAssistantCount: base.assistantCount, assistantIndex: base.assistantIndex, userIndex: base.userIndex },
        false,
        [],
      ).catch(() => null);
      if (state) {
        if (state.userCount > base.userCount || state.assistantCount > base.assistantCount || state.generating) return true;
      }
      const value = await composer.evaluate(composerValue, undefined, { timeout: 1500 }).catch(() => null);
      if (value === "" && Date.now() - started > 1500) return true;
      if (value === null && probe) {
        // The input box was replaced/removed (common after sending) — sent if our text now shows in the chat.
        const shown = await page
          .evaluate((text) => (document.body?.innerText || "").replace(/\s+/g, " ").includes(text), probe)
          .catch(() => false);
        if (shown) return true;
      }
      await sleep(400);
    }
    return false;
  };

  // Wait briefly for the send button to become enabled (uploads still finishing, etc.).
  let button: Locator | null = null;
  for (let i = 0; i < 20 && !button; i++) {
    button = await firstVisible(page, def.selectors.send, true);
    if (!button) await sleep(300);
  }
  if (button) {
    await button.click({ timeout: 5000 }).catch(async () => {
      await composer.focus({ timeout: 4000 }).catch(() => undefined);
      await page.keyboard.press("Enter");
    });
  } else {
    await composer.focus({ timeout: 4000 }).catch(() => undefined);
    await page.keyboard.press("Enter");
  }
  if (await sent(12_000)) return;

  log.warn(`${def.name}: message did not leave the composer, retrying with Enter`);
  await composer.focus({ timeout: 4000 }).catch(() => undefined);
  await page.keyboard.press("Enter");
  if (await sent(8_000)) return;
  throw new AiMorseError("SEND_FAILED", `The prompt was typed into ${def.name} but could not be sent.`, { provider: def.id });
}

async function attachFiles(page: Page, def: ProviderDefinition, composer: Locator, files: string[], progress: Progress) {
  for (const file of files) {
    if (!fs.existsSync(file)) throw new AiMorseError("FILE_NOT_FOUND", `Attachment not found: ${file}`);
  }
  const previewSelectors = def.selectors.attachmentPreview;
  const before = await page.evaluate(countMatches, previewSelectors).catch(() => 0);
  const expectsPreview = files.some((file) => /\.(png|jpe?g|webp|gif)$/i.test(file));
  progress(`attaching ${files.length} file${files.length > 1 ? "s" : ""}`);

  const uploaded = async (timeoutMs: number) => {
    const until = Date.now() + timeoutMs;
    let seen = false;
    while (Date.now() < until) {
      const count = await page.evaluate(countMatches, previewSelectors).catch(() => 0);
      const busy = await page.evaluate(anyVisible, def.selectors.uploadBusy).catch(() => false);
      if (count > before) seen = true;
      if ((seen || !expectsPreview) && !busy) return true;
      await sleep(700);
    }
    return seen;
  };

  const strategies: Array<[string, () => Promise<boolean>]> = [
    [
      "file input",
      async () => {
        for (const selector of def.selectors.fileInput) {
          const inputs = page.locator(selector);
          const count = await inputs.count().catch(() => 0);
          if (!count) continue;
          await inputs.first().setInputFiles(files);
          return true;
        }
        return false;
      },
    ],
    [
      "upload button",
      async () => {
        for (const selector of def.selectors.uploadButton) {
          const button = await firstVisible(page, [selector]);
          if (!button) continue;
          const chooser = page.waitForEvent("filechooser", { timeout: 4000 }).catch(() => null);
          await button.click({ timeout: 3000 }).catch(() => undefined);
          const fileChooser = await chooser;
          if (fileChooser) {
            await fileChooser.setFiles(files);
            return true;
          }
        }
        return false;
      },
    ],
    [
      "paste",
      async () => {
        const payload = files.map((file) => ({
          name: path.basename(file),
          mime: MIME_BY_EXT[path.extname(file).toLowerCase()] ?? "application/octet-stream",
          base64: fs.readFileSync(file).toString("base64"),
        }));
        await composer.evaluate(pasteFiles, payload);
        return true;
      },
    ],
  ];

  for (const [name, attempt] of strategies) {
    let started = false;
    try {
      started = await attempt();
    } catch (error) {
      log.debug(`attach via ${name} failed`, { error: String(error) });
    }
    if (!started) continue;
    if (await uploaded(expectsPreview ? 30_000 : 8_000)) {
      await sleep(1200);
      return;
    }
    log.warn(`${def.name}: attachment via ${name} showed no preview; trying the next method`);
  }
  throw new AiMorseError("UPLOAD_FAILED", `Could not attach ${files.map((f) => path.basename(f)).join(", ")} on ${def.name}.`, {
    provider: def.id,
  });
}

// ---------------------------------------------------------------- waiting for the answer

function pickImage(images: ImageCandidate[]): ImageCandidate {
  const pool = images.some((image) => image.explicit) ? images.filter((image) => image.explicit) : images;
  return [...pool].sort((a, b) => b.width * b.height - a.width * a.height)[0];
}

interface AwaitResult {
  markdown: string;
  candidate?: ImageCandidate;
  fallback?: boolean;
}

async function awaitResponse(
  page: Page,
  job: PromptJob,
  composer: Locator,
  initial: PageState,
  bodyLengthAtSend: number,
  preImages: string[],
  progress: Progress,
  signals: Signals,
): Promise<AwaitResult> {
  const { def } = job;
  const sentAt = Date.now();
  const deadline = sentAt + job.timeoutMs;
  let base = initial;
  let assistantIndex = initial.assistantIndex;
  let userIndex = initial.userIndex;
  let lastSignature = "";
  let lastChange = Date.now();
  let lastReport = Date.now();
  let sawActivity = false;
  let confirmed = false;
  let imageSignature = "";
  let imageSeenAt = 0;
  let lastText = "";
  let lastWallCheck = Date.now();
  const pollMs = job.mode === "image" ? 1500 : 800;
  const promptTail = job.prompt.trim().split("\n").pop()?.trim().slice(-60) ?? "";

  while (true) {
    throwIfAborted(job.signal);
    const now = Date.now();
    if (now > deadline) {
      throw new AiMorseError("TIMEOUT", `${def.name} did not finish within ${Math.round(job.timeoutMs / 1000)}s.`, {
        provider: def.id,
        partialText: lastText,
      });
    }
    await handleChallenge(page, job, progress);
    const state = await readState(
      page,
      def,
      { baseAssistantCount: base.assistantCount, assistantIndex, userIndex },
      job.mode === "image",
      preImages,
    );
    assistantIndex = state.assistantIndex;
    userIndex = state.userIndex;
    lastText = state.lastText;
    const hasNew = state.assistantCount > base.assistantCount;
    const signature = [
      state.assistantCount,
      state.lastText.length,
      state.lastText.slice(-300),
      state.images.map((image) => `${image.src}@${image.width}`).join("|"),
      state.generating,
      state.bodyLength,
    ].join("#");
    if (signature !== lastSignature) {
      lastSignature = signature;
      lastChange = now;
    }
    if (state.generating || hasNew || state.bodyLength > bodyLengthAtSend + 40) sawActivity = true;
    const quietFor = now - lastChange;

    if (now - lastReport > 10_000) {
      lastReport = now;
      progress(`${state.generating ? "generating" : "waiting"}… ${formatDuration(now - sentAt)}`);
    }

    // A sign-up wall instead of an answer (guest limits) means the user must sign in.
    if (!hasNew && now - lastWallCheck > 5000 && now - sentAt > 4000) {
      lastWallCheck = now;
      if (await looksLoggedOut(page, def)) {
        throw new AiMorseError("NEEDS_AUTH", `${def.name} is asking you to sign in before it answers.`, { provider: def.id });
      }
    }

    // Limits are recognised ONLY from trusted provider signals: an HTTP 429 from the provider origin or text inside a
    // site error banner/toast. Assistant answer text is never scanned for limit wording (a coding assistant may
    // discuss rate limits without being limited).
    const reply = state.lastText;
    const limit = signals.rateLimited ? "http-429" : matchPhrase(def.phrases.rateLimit, state.banner);
    const providerError =
      matchPhrase(def.phrases.error, state.banner) ?? matchPhrase(def.phrases.error, reply.length < (job.mode === "image" ? 400 : 160) ? reply : "");
    const loginWall = matchPhrase(def.phrases.loginRequired, reply.length < 200 ? reply : "");

    if (job.mode === "image") {
      if (state.images.length && !state.generating) {
        const best = pickImage(state.images);
        const signatureNow = `${best.src}@${best.width}x${best.height}`;
        if (signatureNow !== imageSignature) {
          imageSignature = signatureNow;
          imageSeenAt = now;
        } else if (now - imageSeenAt >= Math.max(2500, def.timing.stableMs)) {
          return { markdown: state.lastText, candidate: best };
        }
      } else if (!state.generating && hasNew && quietFor >= def.timing.stableMs + 15_000) {
        const reply = state.lastText.toLowerCase();
        if (!confirmed && def.phrases.confirmation.some((phrase) => reply.includes(phrase))) {
          progress("the model asked for confirmation — approving");
          confirmed = true;
          base = state;
          const box = await fillComposer(page, def, composer, "Yes — generate the image now, exactly as described.");
          await submit(page, def, box, state, job.signal, "Yes — generate the image now");
          lastChange = Date.now();
          continue;
        }
        if (limit) throw new AiMorseError("RATE_LIMITED", `${def.name}: ${oneLine(state.banner || "the provider answered HTTP 429")}`, { provider: def.id, retryAfter: signals.retryAfter });
        if (loginWall || matchPhrase(def.phrases.loginRequired, reply.length < 400 ? reply : "")) {
          throw new AiMorseError("NEEDS_AUTH", `${def.name}: ${oneLine(state.lastText)}`, { provider: def.id });
        }
        if (def.phrases.refusal.some((phrase) => reply.includes(phrase))) {
          throw new AiMorseError("REFUSED", `${def.name} declined: ${oneLine(state.lastText, 300)}`, { provider: def.id });
        }
        if (providerError) throw new AiMorseError("PROVIDER_ERROR", `${def.name}: ${oneLine(state.banner || state.lastText)}`, { provider: def.id });
        throw new AiMorseError("NO_IMAGE", `${def.name} answered without an image: ${oneLine(state.lastText, 300)}`, {
          provider: def.id,
          partialText: state.lastText,
        });
      }
      if (limit && !state.generating && !state.images.length && quietFor > 2500) {
        throw new AiMorseError("RATE_LIMITED", `${def.name}: ${oneLine(state.banner || "the provider answered HTTP 429")}`, { provider: def.id, retryAfter: signals.retryAfter });
      }
    } else {
      if (limit && !state.generating && quietFor > 1500) {
        throw new AiMorseError("RATE_LIMITED", `${def.name}: ${oneLine(state.banner || "the provider answered HTTP 429")}`, { provider: def.id, retryAfter: signals.retryAfter });
      }
      if (!state.generating && hasNew && state.lastText.length > 0 && quietFor >= def.timing.stableMs) {
        if (loginWall) throw new AiMorseError("NEEDS_AUTH", `${def.name}: ${oneLine(state.lastText)}`, { provider: def.id });
        if (providerError) {
          throw new AiMorseError("PROVIDER_ERROR", `${def.name}: ${oneLine(state.lastText)}`, { provider: def.id });
        }
        const extracted = await page.evaluate(extractMarkdown, {
          assistantMessage: def.selectors.assistantMessage,
          responseContent: def.selectors.responseContent,
          assistantIndex,
          promptTail,
          useFallback: false,
        });
        return { markdown: extracted.markdown || state.lastText };
      }
      // Generic fallback: no assistant selector matches on this site, but the page text grew and settled.
      if (
        state.assistantCount === 0 &&
        !state.generating &&
        state.bodyLength > bodyLengthAtSend + 40 &&
        quietFor >= def.timing.stableMs * 2 &&
        now - sentAt > 8000
      ) {
        const extracted = await page.evaluate(extractMarkdown, {
          assistantMessage: [],
          responseContent: [],
          assistantIndex: -1,
          promptTail,
          useFallback: true,
        });
        if (extracted.text) return { markdown: extracted.markdown, fallback: true };
      }
    }

    if (providerError && state.banner && !state.generating && !hasNew && quietFor > 3000) {
      throw new AiMorseError("PROVIDER_ERROR", `${def.name}: ${oneLine(state.banner)}`, { provider: def.id });
    }
    if (!sawActivity && now - sentAt > def.timing.firstResponseMs) {
      throw new AiMorseError("STALLED", `${def.name} did not start answering within ${Math.round(def.timing.firstResponseMs / 1000)}s.`, {
        provider: def.id,
      });
    }
    await sleep(pollMs);
  }
}

// ---------------------------------------------------------------- public API

type RawOutcome = Omit<PromptOutcome, "account">;
interface Signals { rateLimited: boolean; retryAfter?: string }

/** Runs one prompt on one specific account (its own browser window). */
async function runOnAccount(job: PromptJob, account: Account, key: string): Promise<RawOutcome> {
  const { def } = job;
  const config = loadConfig();
  const started = Date.now();
  const where = account.window > 1 || account.tier !== "unknown" ? ` [${account.id}]` : "";
  const progress: Progress = (message) => {
    log.debug(`[${account.id}] ${message}`);
    job.onProgress?.(`${def.name}${where}: ${message}`);
  };
  // Refuses (before any browser work) when an earlier identical request may already have been accepted.
  const submission = beginSubmission({ key, provider: def.id, account: account.id, kind: job.mode, outputPath: job.dedupeScope });
  progress("opening a new tab");
  let page: Page;
  try {
    page = await sessionFor(account.window).newPage();
  } catch (error) {
    dropSubmission(submission.id);
    throw error;
  }
  page.setDefaultTimeout(20_000);
  let keepOpen = false;
  let submissionMayHaveOccurred = false;
  const signals: Signals = { rateLimited: false };
  const origins = allowedOrigins(def);
  page.on("response", (response) => {
    try {
      if (response.status() === 429 && origins.includes(new URL(response.url()).origin)) {
        signals.rateLimited = true;
        signals.retryAfter ??= response.headers()["retry-after"];
      }
    } catch { /* ignore malformed URLs */ }
  });
  const onAbort = () => void page.close().catch(() => undefined);
  job.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const url = job.conversationUrl ?? (job.privateChat && def.privateChatUrl ? def.privateChatUrl : def.newChatUrl);
    assertAllowedUrl(url, origins, "before navigation");
    await gotoSafe(page, url);
    await sleep(def.timing.settleMs);
    const warnings: string[] = [];
    const ready = await waitUntilReady(page, job, progress);
    if (ready.loggedOut) warnings.push(`${def.name} looks logged out; the answer may come from a limited guest mode.`);
    if (job.conversationUrl) await waitForStableHistory(page, def);

    if (job.attachments?.length) {
      assertOnProviderOrigin(page, def, "before upload");
      await attachFiles(page, def, ready.composer, job.attachments, progress);
    }
    const base = await readState(page, def, { baseAssistantCount: 0, assistantIndex: -1, userIndex: -1 }, false, []);
    // Snapshot AFTER attaching so our own reference images are never mistaken for results.
    const preImages = job.mode === "image" ? await page.evaluate(imageSources).catch(() => [] as string[]) : [];

    assertOnProviderOrigin(page, def, "before typing");
    progress("typing the prompt");
    const composer = await fillComposer(page, def, ready.composer, job.prompt);
    assertOnProviderOrigin(page, def, "before sending");
    progress("sending");
    // From here on the provider may have accepted the prompt: persisted FIRST, so a crash cannot hide it.
    submissionMayHaveOccurred = true;
    updateSubmission(submission.id, { state: "possibly_submitted", conversationUrl: safeUrl(page.url()) });
    await submit(page, def, composer, base, job.signal, job.prompt);
    const afterSend = await page.evaluate(() => (document.body?.innerText || "").length).catch(() => base.bodyLength);

    const result = await awaitResponse(page, job, composer, base, afterSend, preImages, progress, signals);
    if (result.fallback) warnings.push("Answer extracted with the generic fallback; formatting may be imperfect.");

    let image: GeneratedImage | undefined;
    if (job.mode === "image" && result.candidate) {
      progress("downloading the image");
      const downloaded = await downloadImage(page, def, result.candidate);
      image = { ...downloaded, width: result.candidate.width, height: result.candidate.height, src: result.candidate.src };
      if (downloaded.method === "screenshot") warnings.push("Image captured via screenshot (original download was blocked); quality may be lower.");
    }
    updateSubmission(submission.id, { state: "completed", conversationUrl: safeUrl(page.url()) });
    return {
      provider: def.id,
      providerName: def.name,
      markdown: result.markdown,
      conversationUrl: page.url(),
      image,
      warnings,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    const failure = toAiMorseError(error, def.id);
    failure.submissionMayHaveOccurred ||= submissionMayHaveOccurred;
    if (failure.submissionMayHaveOccurred) {
      failure.hint = `${failure.hint ? failure.hint + " " : ""}The site may already have accepted this prompt. Inspect the existing conversation before doing anything else (see \`aimorse submissions\`); no automatic retry or fallback was made.`;
    } else {
      dropSubmission(submission.id); // definitely unsent: safe to try again
    }
    if (signals.rateLimited && failure.code !== "RATE_LIMITED" && !failure.submissionMayHaveOccurred) {
      failure.retryAfter ??= signals.retryAfter;
    }
    failure.account = account.id;
    if (job.signal?.aborted) {
      throw new AiMorseError("CANCELLED", "The request was cancelled.", { provider: def.id, account: account.id, submissionMayHaveOccurred: failure.submissionMayHaveOccurred, hint: failure.hint });
    }
    if (!["CANCELLED", "BROWSER_CLOSED", "FILE_NOT_FOUND", "INVALID_INPUT", "POLICY_BLOCKED"].includes(failure.code)) {
      failure.debugScreenshot ??= await saveDebug(page, account.id, failure.code);
    }
    // NEEDS_HUMAN keeps its single tab for the user; NEEDS_AUTH never pops a login window during unattended work.
    keepOpen = failure.code === "NEEDS_HUMAN" || config.keepFailedTabs;
    if (failure.code === "NEEDS_HUMAN") await page.bringToFront().catch(() => undefined);
    throw failure;
  } finally {
    job.signal?.removeEventListener("abort", onAbort);
    if (!keepOpen) await page.close().catch(() => undefined);
  }
}

// Conversations belong to the account (window) that started them.
const CONVERSATIONS_KEEP = 500;
function conversationsFile() {
  return path.join(paths.home, "conversations.json");
}
function readConversations(): Record<string, string> {
  try {
    const value = JSON.parse(fs.readFileSync(conversationsFile(), "utf8")) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
}
function conversationKey(url: string) {
  return safeUrl(url);
}
function rememberConversation(url: string, accountId: string) {
  try {
    locked(`${conversationsFile()}.lock`, () => {
      const all = readConversations();
      delete all[conversationKey(url)];
      all[conversationKey(url)] = accountId;
      const entries = Object.entries(all).slice(-CONVERSATIONS_KEEP);
      writePrivateJson(conversationsFile(), Object.fromEntries(entries));
    });
  } catch {
    /* best effort */
  }
}
export function accountForConversation(url: string): string | undefined {
  return readConversations()[conversationKey(url)];
}

/**
 * Runs one prompt on one eligible account. Deliberately NO account or provider failover: a limit, an expired session
 * or a human check pauses the request and reports what the user should do. After a possible send nothing is retried.
 */
export async function runPrompt(job: PromptJob): Promise<PromptOutcome> {
  const { def } = job;
  const config = loadConfig();
  if (config.mode !== "experimental_browser") {
    throw new AiMorseError("POLICY_BLOCKED", `Website automation is off (mode "${config.mode}"). Nothing was sent.`);
  }
  assertNoSecrets(job.prompt, "the prompt");
  if (job.conversationUrl) validateConversationUrl(job.conversationUrl, allowedOrigins(def));
  const owner = job.conversationUrl ? accountForConversation(job.conversationUrl) : undefined;
  if (job.conversationUrl && !owner) {
    throw new AiMorseError("INVALID_INPUT", "This conversation's owning account is unknown here, so it cannot be continued without ambiguity.", {
      hint: "Only conversations started through AiMoRSE can be continued. Open the chat yourself instead.",
    });
  }
  if (owner && job.accountId && owner !== job.accountId) {
    throw new AiMorseError("INVALID_INPUT", `This conversation belongs to ${owner}, not ${job.accountId}.`);
  }
  const pinned = job.accountId ?? owner;
  const key = requestKey([def.id, pinned, sha256(job.prompt), ...(job.attachments ?? []), job.dedupeScope, job.conversationUrl]);
  return withAccount(
    def.id,
    async (account) => {
      try {
        const outcome = await runOnAccount(job, account, key);
        markReady(account.id);
        if (outcome.conversationUrl.startsWith("http")) rememberConversation(outcome.conversationUrl, account.id);
        return { ...outcome, account: { id: account.id, tier: account.tier, window: account.window, label: account.label } };
      } catch (error) {
        const failure = toAiMorseError(error, def.id);
        failure.account = account.id;
        if (failure.code === "RATE_LIMITED") {
          const info = (failure.retryAfter ? parseRetryAfter(failure.retryAfter) : undefined) ?? parseLimitMessage(failure.message);
          const saved = recordLimit(account.id, info, failure.retryAfter ? "retry-after" : "banner");
          if (saved) {
            failure.message += ` Resting until ${saved.until}${saved.known ? "" : " (the provider gave no reset time, so this is a precaution, not a quota reading; use report_rate_limit if you know when it resets)"}.`;
          }
          log.warn(`${account.id} rate-limited until ${saved?.until}`);
        } else if (failure.code === "NEEDS_AUTH") {
          markNeedsAuth(account.id);
        }
        throw failure;
      }
    },
    { signal: job.signal, accountId: pinned, preferHighTier: job.preferHighTier },
  );
}

export type LoginState = "logged_in" | "logged_out" | "challenge" | "unknown";

/** Opens the provider in a tab of an account window and reports whether the user is signed in. */
export async function inspectLogin(def: ProviderDefinition, window = 1, page?: Page): Promise<LoginState> {
  const own = !page;
  const tab = page ?? (await sessionFor(window).newPage());
  try {
    if (own) {
      await gotoSafe(tab, def.homepage);
      await sleep(def.timing.settleMs);
    }
    return await detectLogin(tab, def, own ? 20_000 : 0);
  } finally {
    if (own) await tab.close().catch(() => undefined);
  }
}

export async function detectLogin(page: Page, def: ProviderDefinition, waitMs: number): Promise<LoginState> {
  const until = Date.now() + waitMs;
  do {
    const challenge = await page.evaluate(challengeState, def.selectors.composer).catch(() => ({ challenged: false, reason: "" }));
    if (challenge.challenged) return "challenge";
    if (onLoginPage(page, def)) return "logged_out";
    if (await looksLoggedOut(page, def)) return "logged_out";
    if (await firstVisible(page, def.selectors.composer)) return "logged_in";
    if (Date.now() >= until) break;
    await sleep(1000);
  } while (Date.now() < until);
  return "unknown";
}

export async function openTab(url: string, window = 1): Promise<Page> {
  const page = await sessionFor(window).newPage();
  await gotoSafe(page, url);
  await page.bringToFront().catch(() => undefined);
  return page;
}
