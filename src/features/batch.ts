import fs from "node:fs";
import path from "node:path";
import { admit } from "../core/admission.js";
import { loadConfig } from "../core/config.js";
import { readFileBounded, resolveInScope } from "../core/security.js";
import { AiMorseError, toAiMorseError } from "../core/errors.js";
import { listAccounts } from "../core/accounts.js";
import { availableAccountCount } from "../core/pool.js";
import { randomBetween, resolvePath, sleep } from "../core/util.js";
import { listProviders, normalizeProviderId } from "../providers/registry.js";
import { generateImage, ImageGenerationError, isValidImageFile, parseSize } from "./images.js";
import type { Fit } from "./postprocess.js";

export interface BatchItem {
  id: string;
  title: string;
  prompt: string;
  outputPath: string;
  width?: number;
  height?: number;
  aspectRatio?: string;
  references: string[];
  provider?: string;
  fit?: Fit;
}

export type ItemStatus = "generated" | "skipped" | "blocked" | "failed" | "pending";

export interface BatchItemReport {
  id: string;
  title: string;
  output: string;
  status: ItemStatus;
  provider?: string;
  account?: string;
  error?: string;
}

export interface BatchSummary {
  total: number;
  generated: number;
  skipped: number;
  blocked: number;
  failed: number;
  pending: number;
  stoppedReason?: string;
  failedLog?: string;
  items: BatchItemReport[];
}

/**
 * Markdown format (compatible with the original IMAGE-PROMPTS.md):
 *
 *   ### 1. hero-banner
 *   - **Save as:** `public/images/hero.jpg`
 *   - **Size:** 1536x1024
 *   ```text
 *   Attach refs/building.jpg. A photorealistic …
 *   ```
 */
export function parseMarkdownManifest(text: string, baseDir: string): BatchItem[] {
  const items: BatchItem[] = [];
  const sections = text.split(/^#{2,4}\s+/m).slice(1);
  for (const section of sections) {
    const header = section.split("\n", 1)[0].trim();
    const headerMatch = header.match(/^(\d+)[.)]\s*(.+)$/) ?? header.match(/^(.+)$/);
    if (!headerMatch) continue;
    const id = headerMatch.length === 3 ? headerMatch[1] : String(items.length + 1);
    const title = (headerMatch.length === 3 ? headerMatch[2] : headerMatch[1]).trim();
    const save =
      section.match(/\*\*(?:Save as|Output|File|Path):\*\*\s*`([^`]+)`/i) ??
      section.match(/(?:Save as|Output|File|Path):\s*`?([^\s`]+)`?/i);
    const fence = section.match(/```[\w-]*\s*\n([\s\S]*?)```/);
    if (!save || !fence) continue;
    const sizeLine = section.match(/\*\*Size:\*\*\s*([^\n]+)/i) ?? section.match(/Size:\s*([^\n]+)/i);
    const size = parseSize(sizeLine?.[1]);
    const aspect = section.match(/\*\*(?:Aspect|Aspect ratio):\*\*\s*([^\n]+)/i)?.[1]?.trim();
    const provider = section.match(/\*\*Provider:\*\*\s*`?([\w-]+)`?/i)?.[1];
    let prompt = fence[1].trim();
    const references: string[] = [];
    const attach = prompt.match(/^Attach\s+((?:[\w./\\-]+\.(?:jpe?g|png|webp)(?:\s*,\s*|\s+and\s+)?)+)\.?\s*/i);
    if (attach) {
      for (const ref of attach[1].split(/\s*,\s*|\s+and\s+/)) if (ref.trim()) references.push(resolvePath(ref.trim(), baseDir));
      prompt = prompt.slice(attach[0].length).trim();
    }
    for (const ref of section.matchAll(/\*\*Reference:\*\*\s*`([^`]+)`/gi)) references.push(resolvePath(ref[1], baseDir));
    items.push({
      id,
      title,
      prompt: prompt.replace(/\s+/g, " ").trim(),
      outputPath: resolvePath(save[1].trim(), baseDir),
      width: size?.width,
      height: size?.height,
      aspectRatio: aspect,
      references,
      provider,
    });
  }
  return items;
}

interface JsonItem {
  id?: string | number;
  title?: string;
  prompt?: string;
  output?: string;
  output_path?: string;
  size?: string;
  width?: number;
  height?: number;
  aspect_ratio?: string;
  references?: string[];
  reference_images?: string[];
  provider?: string;
  fit?: Fit;
}

export function parseJsonManifest(raw: unknown, baseDir: string): BatchItem[] {
  const root: { items?: JsonItem[]; defaults?: JsonItem } = Array.isArray(raw)
    ? { items: raw as JsonItem[] }
    : (raw as { items?: JsonItem[]; defaults?: JsonItem });
  if (!root || !Array.isArray(root.items)) throw new AiMorseError("INVALID_INPUT", 'JSON manifest needs an "items" array.');
  const defaults: JsonItem = root.defaults ?? {};
  return root.items.map((item: JsonItem, index: number) => {
    const merged = { ...defaults, ...item };
    const output = merged.output ?? merged.output_path;
    if (!merged.prompt || !output) throw new AiMorseError("INVALID_INPUT", `Manifest item #${index + 1} needs "prompt" and "output".`);
    const size = parseSize(merged.size);
    return {
      id: String(merged.id ?? index + 1),
      title: merged.title ?? path.basename(output),
      prompt: merged.prompt,
      outputPath: resolvePath(output, baseDir),
      width: merged.width ?? size?.width,
      height: merged.height ?? size?.height,
      aspectRatio: merged.aspect_ratio,
      references: (merged.references ?? merged.reference_images ?? []).map((ref) => resolvePath(ref, baseDir)),
      provider: merged.provider,
      fit: merged.fit,
    };
  });
}

export function parseManifest(file: string): BatchItem[] {
  if (!fs.existsSync(file)) throw new AiMorseError("FILE_NOT_FOUND", `Manifest not found: ${file}`);
  const text = readFileBounded(file, 2_000_000).buffer.toString("utf8");
  const baseDir = path.dirname(file);
  const items = /\.json$/i.test(file) ? parseJsonManifest(JSON.parse(text), baseDir) : parseMarkdownManifest(text, baseDir);
  if (!items.length) {
    throw new AiMorseError("INVALID_INPUT", `No prompts found in ${path.basename(file)}.`, {
      hint: "Each item needs a heading (### 1. name), a **Save as:** `path` line and a ```text fenced prompt. See examples/IMAGE-PROMPTS.md.",
    });
  }
  return items;
}

export interface BatchOptions {
  /** Project root: every output, reference and log must resolve inside it (or inside extraRoots). */
  baseDir: string;
  extraRoots?: string[];
  /** The caller confirms reference images may leave the computer (experimental_browser mode). */
  shareContext?: boolean;
  provider?: string;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  dryRun?: boolean;
  failedLog?: string;
}

/**
 * Resumable: files that already exist are skipped, so re-running continues where it stopped.
 * Parallel: one worker per available account (up to pacing.maxParallelAccounts). Accounts that the user
 * signs in to while the batch runs join automatically; rate-limited accounts drop out and rest.
 */
export async function runBatch(items: BatchItem[], options: BatchOptions): Promise<BatchSummary> {
  const config = loadConfig();
  const progress = options.onProgress ?? (() => undefined);
  const reports: BatchItemReport[] = items.map((item) => ({
    id: item.id,
    title: item.title,
    output: item.outputPath,
    status: "pending",
  }));
  const summary: BatchSummary = { total: items.length, generated: 0, skipped: 0, blocked: 0, failed: 0, pending: 0, items: reports };
  const imageCapable = listProviders()
    .filter((p) => p.capabilities.image)
    .map((p) => p.id);
  const providersFor = (item: BatchItem) => {
    const explicit = item.provider ?? options.provider;
    const list = explicit && explicit !== "auto" ? [normalizeProviderId(explicit)] : config.defaults.imageProviders.map(normalizeProviderId);
    return list.filter((id) => imageCapable.includes(id));
  };
  const allProviders = [...new Set(items.flatMap(providersFor))];
  // Admission for the whole batch happens before any browser, account or file is touched.
  const admission = admit({
    action: "batch", baseDir: options.baseDir, extraRoots: options.extraRoots, providers: allProviders, capability: "image",
    needsUpload: items.some((item) => item.references.length > 0),
    outputPaths: [...items.map((item) => item.outputPath), ...items.flatMap((item) => item.references)],
    sharesProjectContent: items.some((item) => item.references.length > 0), discloseExternally: options.shareContext,
  });
  let failedLog = options.failedLog;
  if (failedLog) {
    failedLog = resolveInScope(failedLog, admission.scope, options.baseDir, { allowMissing: true });
    if (fs.existsSync(failedLog) && fs.lstatSync(failedLog).isSymbolicLink()) throw new AiMorseError("POLICY_BLOCKED", "The failure log path is a symlink.");
  }
  const label = (index: number) => `[${index + 1}/${items.length}] ${items[index].title}`;
  const outputs = new Map(items.map((item, index) => [path.resolve(item.outputPath), index]));

  // Pre-pass: skip finished items, block items whose reference can never appear.
  const queue: number[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (isValidImageFile(item.outputPath)) {
      reports[index].status = "skipped";
      progress(`${label(index)}: already exists — skipped`);
      continue;
    }
    const impossible = item.references.filter((ref) => !isValidImageFile(ref) && !outputs.has(path.resolve(ref)));
    if (impossible.length) {
      reports[index].status = "blocked";
      reports[index].error = `missing reference: ${impossible.join(", ")}`;
      progress(`${label(index)}: blocked (${reports[index].error})`);
      continue;
    }
    if (options.dryRun) {
      progress(`${label(index)}: would generate → ${item.outputPath}`);
      continue;
    }
    queue.push(index);
  }

  let stopped: string | undefined;
  const failures = new Map<number, number>();
  const inFlight = new Set<number>();

  const hasPendingSignIn = () => allProviders.some((id) => listAccounts(id).some((a) => a.status === "pending_login"));

  /** Returns false when the worker should stop. */
  const processItem = async (index: number): Promise<"done" | "requeue" | "stop"> => {
    const item = items[index];
    const report = reports[index];
    // References produced by another item of this batch must exist first.
    const waitingFor = item.references.filter((ref) => !isValidImageFile(ref));
    if (waitingFor.length) {
      const producers = waitingFor.map((ref) => outputs.get(path.resolve(ref)));
      if (producers.some((p) => p === undefined || reports[p].status === "failed" || reports[p].status === "blocked")) {
        report.status = "blocked";
        report.error = `reference could not be generated: ${waitingFor.join(", ")}`;
        return "done";
      }
      return "requeue";
    }
    try {
      progress(`${label(index)}: generating`);
      const result = await generateImage({
        prompt: item.prompt,
        outputPath: item.outputPath,
        baseDir: options.baseDir,
        extraRoots: options.extraRoots,
        shareContext: options.shareContext,
        providers: providersFor(item),
        width: item.width,
        height: item.height,
        aspectRatio: item.aspectRatio,
        fit: item.fit,
        references: item.references,
        skipIfExists: true,
        signal: options.signal,
        onProgress: (message) => progress(`${label(index)}: ${message}`),
      });
      report.status = result.skipped ? "skipped" : "generated";
      report.provider = result.provider;
      report.account = result.account;
      progress(`${label(index)}: saved ${item.outputPath} (${result.width}×${result.height}, ${result.account ?? result.providerName})`);
      return "done";
    } catch (error) {
      const failure = toAiMorseError(error);
      if (failure.code === "CANCELLED") {
        stopped = "cancelled";
        return "stop";
      }
      if (failure.code === "NEEDS_HUMAN") {
        stopped = "NEEDS_HUMAN: a human check needs you in the AiMoRSE browser window. Solve it yourself, check `aimorse submissions` for the item that was in flight, then re-run the same command to resume.";
        report.error = failure.message;
        return "stop";
      }
      if (failure.submissionMayHaveOccurred) {
        // Never resend: the provider may already have accepted (and be producing) this image.
        report.status = "blocked";
        report.error = `${failure.code}: ${failure.message} The prompt may already have been accepted; inspect the existing conversation, then \`aimorse submissions resolve\`. It was not retried.`;
        progress(`${label(index)}: BLOCKED — ${report.error}`);
        return "done";
      }
      const attempts = failure instanceof ImageGenerationError ? failure.attempts : [];
      const accountProblem = ["RATE_LIMITED", "NO_ACCOUNT", "NEEDS_AUTH"].includes(failure.code);
      if (accountProblem) {
        // Accounts may still join (sign-in window open) or other workers may free up.
        if (hasPendingSignIn()) {
          progress(`${label(index)}: no free account yet — waiting for sign-ins`);
          await sleep(5000);
          return "requeue";
        }
        stopped = `${failure.code}: ${failure.message} Nothing was sent for the remaining items. ${failure.code === "NEEDS_AUTH" ? "Sign in with `aimorse login <account>` and re-run the same command to resume." : "Wait for the cooldown shown in `aimorse readiness`, then re-run the same command; it will not switch accounts or providers to get around the limit."}`;
        report.error = failure.message;
        return "requeue";
      }
      const count = (failures.get(index) ?? 0) + 1;
      failures.set(index, count);
      if (count < 2 && failure.switchProvider) {
        progress(`${label(index)}: ${failure.code} — one more try`);
        return "requeue";
      }
      report.status = "failed";
      report.error = `${failure.code}: ${failure.message}`;
      if (attempts.length) report.error += ` [tried ${attempts.map((a) => a.account ?? a.provider).join(", ")}]`;
      progress(`${label(index)}: FAILED — ${report.error}`);
      if (failedLog) {
        try {
          fs.appendFileSync(failedLog, `${new Date().toISOString()}\t${item.id}\t${item.title}\t${item.outputPath}\t${report.error}\n`, { mode: 0o600 });
          summary.failedLog = failedLog;
        } catch {
          /* ignore */
        }
      }
      return "done";
    }
  };

  const worker = async (workerIndex: number) => {
    if (workerIndex > 0) await sleep(workerIndex * 1500); // stagger starts
    while (!stopped && !options.signal?.aborted) {
      // Prefer an item whose references are ready.
      const position = queue.findIndex((index) => items[index].references.every((ref) => isValidImageFile(ref)));
      if (position < 0) {
        if (!queue.length) return;
        if (!inFlight.size) {
          // Only dependency-waiting items left and nothing running that could produce them.
          for (const index of queue.splice(0)) {
            reports[index].status = "blocked";
            reports[index].error = "reference never became available";
          }
          return;
        }
        await sleep(2000);
        continue;
      }
      const [index] = queue.splice(position, 1);
      inFlight.add(index);
      const outcome = await processItem(index).finally(() => inFlight.delete(index));
      if (outcome === "requeue") queue.push(index);
      if (outcome === "stop") return;
      if (outcome === "done" && reports[index].status === "generated" && queue.length) {
        const [min, max] = config.pacing.batchCooldownSec;
        const until = Date.now() + randomBetween(min, max) * 1000;
        while (Date.now() < until && !options.signal?.aborted) await sleep(Math.min(500, until - Date.now()));
      }
    }
  };

  const target = () =>
    Math.max(1, Math.min(config.pacing.maxParallelAccounts, availableAccountCount(allProviders), Math.max(1, queue.length + inFlight.size)));
  const running = new Set<Promise<void>>();
  let spawned = 0;
  const spawn = () => {
    const task: Promise<void> = worker(spawned++).finally(() => running.delete(task));
    running.add(task);
  };
  if (queue.length) {
    spawn();
    if (target() > 1) progress(`working with up to ${target()} accounts in parallel`);
  }
  while (running.size) {
    if (!stopped && queue.length && running.size < target()) {
      spawn();
      continue;
    }
    await Promise.race([...running, sleep(2000)]);
  }
  if (options.signal?.aborted && !stopped) stopped = "cancelled";
  summary.stoppedReason = stopped;

  for (const report of reports) {
    if (report.status === "generated") summary.generated++;
    else if (report.status === "skipped") summary.skipped++;
    else if (report.status === "blocked") summary.blocked++;
    else if (report.status === "failed") summary.failed++;
    else summary.pending++;
  }
  return summary;
}

export function formatBatchSummary(summary: BatchSummary): string {
  const lines = [
    `Batch: ${summary.generated} generated, ${summary.skipped} already existed, ${summary.failed} failed, ${summary.blocked} blocked, ${summary.pending} pending (of ${summary.total}).`,
  ];
  const used = new Map<string, number>();
  for (const item of summary.items) if (item.status === "generated" && item.account) used.set(item.account, (used.get(item.account) ?? 0) + 1);
  if (used.size) lines.push(`Accounts used: ${[...used.entries()].map(([id, count]) => `${id} ×${count}`).join(", ")}.`);
  if (summary.stoppedReason) lines.push(`Stopped: ${summary.stoppedReason}`);
  for (const item of summary.items) {
    if (item.status === "failed" || item.status === "blocked") lines.push(`- ${item.status.toUpperCase()} ${item.title}: ${item.error}`);
  }
  if (summary.failedLog) lines.push(`Failures logged to ${summary.failedLog}`);
  return lines.join("\n");
}
