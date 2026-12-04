import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { admit } from "../core/admission.js";
import { findBrowser } from "../core/browser.js";
import { NAME, VERSION } from "../core/constants.js";
import { AiMorseError } from "../core/errors.js";
import { isLoopbackHost, redactText, safeUrl, sha256, writeOutputFile } from "../core/security.js";

/**
 * Browser bug reproduction for a LOCAL development flow.
 *  - Only loopback URLs (localhost / 127.0.0.1 / ::1) are visited; requests to any other origin are blocked.
 *  - A fresh, empty, temporary browser profile is used (no saved sign-ins, no cookies from the user's browsers).
 *  - Captured: explicit steps, sanitized console errors, failed requests (method, origin+path, status). Never captured:
 *    passwords typed into fields, cookies, authorization headers, request/response bodies, query strings, fragments.
 *  - Output: an editable Playwright test (`repro.spec.mjs`) plus a JSON report with a before/after comparison.
 */

export type Step =
  | { action: "goto"; url: string }
  | { action: "click"; selector: string }
  | { action: "fill"; selector: string; value: string; secret?: boolean }
  | { action: "press"; selector: string; key: string }
  | { action: "select"; selector: string; value: string }
  | { action: "expectText"; selector: string; text: string }
  | { action: "expectVisible"; selector: string }
  | { action: "wait"; ms: number };

export interface CapturedEvent { kind: "console-error" | "page-error" | "request-failed" | "http-error"; text: string; at: string; step: number }
export interface RunReport {
  label: string;
  ok: boolean;
  failedStep?: { index: number; step: unknown; message: string };
  events: CapturedEvent[];
  durationMs: number;
  finalUrl: string;
}

const SELECTOR_LIMIT = 300;

export function loopbackOnly(url: string): URL {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new AiMorseError("INVALID_INPUT", `Invalid URL: ${url}`); }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || !isLoopbackHost(parsed.hostname)) {
    throw new AiMorseError("POLICY_BLOCKED", `Bug reproduction only runs against local development servers (localhost, 127.0.0.1, ::1) without URL credentials; got ${parsed.host}.`);
  }
  return parsed;
}

export function validateSteps(steps: Step[], origin: string): void {
  if (!Array.isArray(steps) || !steps.length) throw new AiMorseError("INVALID_INPUT", "Give at least one step.");
  if (steps.length > 100) throw new AiMorseError("INVALID_INPUT", "At most 100 steps.");
  for (const step of steps) {
    if (!step || typeof step !== "object" || typeof step.action !== "string") throw new AiMorseError("INVALID_INPUT", "Each step needs an action.");
    if ("selector" in step && (typeof step.selector !== "string" || !step.selector || step.selector.length > SELECTOR_LIMIT)) throw new AiMorseError("INVALID_INPUT", "Invalid selector.");
    if (step.action === "goto") { if (loopbackOnly(new URL(step.url, origin).toString()).origin !== origin) throw new AiMorseError("POLICY_BLOCKED", "Steps may not leave the starting origin."); }
    if (step.action === "wait" && (!Number.isFinite(step.ms) || step.ms < 0 || step.ms > 30_000)) throw new AiMorseError("INVALID_INPUT", "wait must be 0–30000 ms.");
  }
}

function sanitizeText(text: string): string {
  return redactText(text).replace(/[?&#][^\s"')]*/g, (m) => (m.length > 1 ? "?[query-removed]" : m)).replace(/\s+/g, " ").slice(0, 400);
}

async function execute(page: Page, step: Step, origin: string) {
  const timeout = 10_000;
  switch (step.action) {
    case "goto": await page.goto(new URL(step.url, origin).toString(), { waitUntil: "load", timeout: 30_000 }); break;
    case "click": await page.locator(step.selector).first().click({ timeout }); break;
    case "fill": await page.locator(step.selector).first().fill(step.value, { timeout }); break;
    case "press": await page.locator(step.selector).first().press(step.key, { timeout }); break;
    case "select": await page.locator(step.selector).first().selectOption(step.value, { timeout }); break;
    case "expectText": {
      const content = await page.locator(step.selector).first().innerText({ timeout });
      if (!content.includes(step.text)) throw new Error(`expected "${step.text}" in ${step.selector}, found "${content.slice(0, 120)}"`);
      break;
    }
    case "expectVisible": if (!(await page.locator(step.selector).first().isVisible({ timeout }))) throw new Error(`${step.selector} is not visible`); break;
    case "wait": await page.waitForTimeout(step.ms); break;
  }
}

/** Runs the steps once in a clean temporary browser profile and records sanitized observations. */
export async function runSteps(label: string, url: string, steps: Step[], signal?: AbortSignal): Promise<RunReport> {
  const start = loopbackOnly(url);
  validateSteps(steps, start.origin);
  const executable = findBrowser();
  if (!executable) throw new AiMorseError("BROWSER_NOT_FOUND", "No Chromium-based browser (Chrome, Edge, Brave, Chromium) was found.");
  const started = Date.now();
  const events: CapturedEvent[] = [];
  let stepIndex = 0;
  let browser: Browser | undefined;
  const report: RunReport = { label, ok: true, events, durationMs: 0, finalUrl: "" };
  try {
    // Sandbox stays enabled (no --no-sandbox). The context is incognito-like: no profile, no cookies, no extensions.
    browser = await chromium.launch({ executablePath: executable.path, headless: true, chromiumSandbox: true });
    const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
    await context.route("**/*", (route) => {
      const target = new URL(route.request().url());
      if (["data:", "blob:", "about:"].includes(target.protocol) || target.origin === start.origin) return route.continue();
      events.push({ kind: "request-failed", text: `blocked non-local request to ${target.origin} (reproduction stays on ${start.origin})`, at: new Date().toISOString(), step: stepIndex });
      return route.abort("blockedbyclient");
    });
    const page = await context.newPage();
    const record = (kind: CapturedEvent["kind"], text: string) => { if (events.length < 200) events.push({ kind, text: sanitizeText(text), at: new Date().toISOString(), step: stepIndex }); };
    // Chrome logs a console error for requests this tool blocks itself (other origins). That is already recorded as a
    // "blocked non-local request" event and is not an application failure, otherwise an app that loads a CDN asset could never pass.
    page.on("console", (message) => { if (message.type() === "error" && !/ERR_BLOCKED_BY_CLIENT/.test(message.text())) record("console-error", message.text()); });
    page.on("pageerror", (error) => record("page-error", error.message));
    page.on("requestfailed", (request) => { const reason = request.failure()?.errorText ?? "failed"; if (!/ERR_BLOCKED_BY_CLIENT/.test(reason)) record("request-failed", `${request.method()} ${safeUrl(request.url())}: ${reason}`); });
    page.on("response", (response) => { if (response.status() >= 400) record("http-error", `${response.request().method()} ${safeUrl(response.url())} → ${response.status()}`); });
    for (; stepIndex < steps.length; stepIndex++) {
      if (signal?.aborted) throw new AiMorseError("CANCELLED", "Cancelled.");
      try { await execute(page, steps[stepIndex], start.origin); }
      catch (error) {
        const step = steps[stepIndex];
        report.ok = false;
        report.failedStep = { index: stepIndex, step: step.action === "fill" ? { ...step, value: step.secret ? "[secret]" : step.value } : step, message: sanitizeText((error as Error).message.split("\n")[0]) };
        break;
      }
      await page.waitForTimeout(150); // let late console errors from this step arrive
    }
    report.finalUrl = safeUrl(page.url());
    // A flow with captured page errors is a failure even if every step ran: that is the bug being reproduced.
    if (report.ok && events.some((e) => e.kind === "page-error" || e.kind === "console-error")) report.ok = false;
  } finally {
    await browser?.close().catch(() => undefined);
    report.durationMs = Date.now() - started;
  }
  return report;
}

const q = (value: string) => JSON.stringify(value);

/** Editable Playwright reproduction. Secret values are replaced by environment-variable lookups. */
export function exportPlaywright(title: string, url: string, steps: Step[]): string {
  const origin = loopbackOnly(url).origin;
  const lines = steps.map((step, index) => {
    switch (step.action) {
      case "goto": return `  await page.goto(new URL(${q(step.url)}, BASE).toString());`;
      case "click": return `  await page.locator(${q(step.selector)}).first().click();`;
      case "fill": return step.secret
        ? `  await page.locator(${q(step.selector)}).first().fill(process.env.REPRO_SECRET_${index} ?? ""); // set REPRO_SECRET_${index}; the value was not recorded`
        : `  await page.locator(${q(step.selector)}).first().fill(${q(step.value)});`;
      case "press": return `  await page.locator(${q(step.selector)}).first().press(${q(step.key)});`;
      case "select": return `  await page.locator(${q(step.selector)}).first().selectOption(${q(step.value)});`;
      case "expectText": return `  await expect(page.locator(${q(step.selector)}).first()).toContainText(${q(step.text)});`;
      case "expectVisible": return `  await expect(page.locator(${q(step.selector)}).first()).toBeVisible();`;
      case "wait": return `  await page.waitForTimeout(${step.ms});`;
    }
  });
  return `// Generated by ${NAME} ${VERSION}. Edit freely. Run: npx playwright test repro.spec.mjs
// Passwords, cookies, authorization headers and request bodies are never recorded.
import { test, expect } from "@playwright/test";

const BASE = process.env.REPRO_BASE_URL ?? ${q(origin)};

test(${q(title)}, async ({ page }) => {
  const problems = [];
  page.on("pageerror", (error) => problems.push(\`pageerror: \${error.message}\`));
  page.on("console", (message) => { if (message.type() === "error") problems.push(\`console: \${message.text()}\`); });
${lines.join("\n")}
  expect(problems, "no uncaught errors or console errors").toEqual([]);
});
`;
}

export interface ReproInput {
  title: string;
  url: string;
  steps: Step[];
  baseDir: string;
  extraRoots?: string[];
  outputDir?: string;
  /** "before" records the failing run, "after" compares against it. */
  phase?: "before" | "after";
  signal?: AbortSignal;
}

/** Records a run and writes `repro.spec.mjs` + `repro-<phase>.json`. With phase "after", reports whether the failure is gone. */
export async function reproduce(input: ReproInput) {
  const admission = admit({ action: "handoff", baseDir: input.baseDir, extraRoots: input.extraRoots, outputPaths: [input.outputDir ?? ".aimorse-repro"] });
  const phase = input.phase ?? "before";
  const folder = input.outputDir ?? ".aimorse-repro";
  const run = await runSteps(phase, input.url, input.steps, input.signal);
  const specPath = writeOutputFile(admission.scope, path.join(folder, "repro.spec.mjs"), input.baseDir, exportPlaywright(input.title, input.url, input.steps), { overwrite: true, extensions: [".mjs"] });
  const body = { version: 1, title: input.title, tool: `${NAME} ${VERSION}`, phase, createdAt: new Date().toISOString(), url: safeUrl(input.url), run };
  const reportPath = writeOutputFile(admission.scope, path.join(folder, `repro-${phase}.json`), input.baseDir, JSON.stringify({ ...body, sha256: sha256(JSON.stringify(body)) }, null, 2) + "\n", { overwrite: true, extensions: [".json"] });
  let verdict: string;
  if (phase === "before") verdict = run.ok ? "NOT REPRODUCED: the flow ran without errors. The bug may need different steps or data." : "REPRODUCED: the flow fails. Fix the bug, then run again with phase=after.";
  else verdict = run.ok ? "FIXED (for this flow): the same steps now complete with no page errors or console errors." : "STILL FAILING: the same steps still fail.";
  return { verdict, run, specPath, reportPath };
}
