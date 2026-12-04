import fs from "node:fs";
import path from "node:path";
import { toAiMorseError } from "../core/errors.js";
import { log } from "../core/logger.js";
import { ensureDir, paths } from "../core/paths.js";
import { shortId } from "../core/util.js";
import { writePrivateJson } from "../core/storage.js";
import { redactText } from "../core/security.js";

export type JobState = "running" | "done" | "failed" | "cancelled";

export interface JobRecord {
  id: string;
  kind: string;
  title: string;
  state: JobState;
  createdAt: string;
  updatedAt: string;
  progress: string[];
  /** Human/agent readable result (Markdown). */
  resultText?: string;
  result?: unknown;
  error?: { code: string; message: string; hint?: string };
  pid: number;
}

interface LiveJob {
  record: JobRecord;
  controller: AbortController;
  done: Promise<void>;
}

const MAX_PROGRESS = 25;
const live = new Map<string, LiveJob>();

function jobFile(id: string) {
  return path.join(paths.jobs, `${id}.json`);
}

function persist(record: JobRecord) {
  try {
    ensureDir(paths.jobs);
    writePrivateJson(jobFile(record.id), JSON.parse(JSON.stringify(record, (_key, value) => (typeof value === "string" ? redactText(value) : value))));
  } catch (error) {
    log.debug("could not persist job", { error: String(error) });
  }
}

function pruneOld() {
  try {
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000; // retention: see `aimorse privacy clean`
    for (const name of fs.readdirSync(paths.jobs)) {
      const file = path.join(paths.jobs, name);
      if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
    }
  } catch {
    /* ignore */
  }
}

export interface JobContext {
  signal: AbortSignal;
  progress: (message: string) => void;
}

export interface JobOutput {
  text: string;
  data?: unknown;
  failed?: boolean;
}

/** Background jobs: start now, collect later — lets an agent fan out several slow requests. */
export function startJob(kind: string, title: string, run: (ctx: JobContext) => Promise<JobOutput>): JobRecord {
  pruneOld();
  const now = new Date().toISOString();
  const record: JobRecord = {
    id: shortId("job_"),
    kind,
    title,
    state: "running",
    createdAt: now,
    updatedAt: now,
    progress: [],
    pid: process.pid,
  };
  const controller = new AbortController();
  let lastWrite = 0;
  const progress = (message: string) => {
    record.progress.push(`${new Date().toISOString().slice(11, 19)} ${message}`);
    if (record.progress.length > MAX_PROGRESS) record.progress.splice(0, record.progress.length - MAX_PROGRESS);
    record.updatedAt = new Date().toISOString();
    if (Date.now() - lastWrite > 1500) {
      lastWrite = Date.now();
      persist(record);
    }
  };
  const done = (async () => {
    try {
      const output = await run({ signal: controller.signal, progress });
      record.state = output.failed ? "failed" : "done";
      record.resultText = output.text;
      record.result = output.data;
    } catch (error) {
      const failure = toAiMorseError(error);
      record.state = controller.signal.aborted || failure.code === "CANCELLED" ? "cancelled" : "failed";
      record.error = { code: failure.code, message: failure.message, hint: failure.hint };
    } finally {
      record.updatedAt = new Date().toISOString();
      persist(record);
    }
  })();
  live.set(record.id, { record, controller, done });
  persist(record);
  return record;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readRecord(file: string): JobRecord | null {
  try {
    const record = JSON.parse(fs.readFileSync(file, "utf8")) as JobRecord;
    if (record.state === "running" && !live.has(record.id) && !processAlive(record.pid)) {
      record.state = "failed";
      record.error = {
        code: "INTERNAL",
        message: "The process running this job exited before it finished (for example the agent session was closed).",
        hint: "Before starting it again run `aimorse submissions`: if a request was possibly submitted to a website, inspect that conversation first. Resuming never re-sends a possibly-accepted prompt.",
      };
    }
    return record;
  } catch {
    return null;
  }
}

export function getJob(id: string): JobRecord | null {
  const current = live.get(id);
  if (current) return current.record;
  if (!/^[\w-]+$/.test(id)) return null;
  return readRecord(jobFile(id));
}

export async function waitForJob(id: string, maxWaitMs: number): Promise<JobRecord | null> {
  const current = live.get(id);
  if (!current) return getJob(id);
  if (current.record.state === "running" && maxWaitMs > 0) {
    await Promise.race([current.done, new Promise((resolve) => setTimeout(resolve, maxWaitMs))]);
  }
  return current.record;
}

/** Aborts every job owned by this process (host exit). Persistent browser sessions are not touched. */
export function cancelAllJobs(reason = "The host application exited"): number {
  let count = 0;
  for (const job of live.values()) {
    if (job.record.state === "running") { job.controller.abort(new Error(reason)); count++; }
  }
  return count;
}

export function cancelJob(id: string): JobRecord | null {
  const current = live.get(id);
  if (!current) return getJob(id);
  if (current.record.state === "running") current.controller.abort(new Error("Cancelled by request"));
  return current.record;
}

export function listJobs(limit = 20): JobRecord[] {
  const records = new Map<string, JobRecord>();
  try {
    for (const name of fs.readdirSync(paths.jobs)) {
      if (!name.endsWith(".json")) continue;
      const record = readRecord(path.join(paths.jobs, name));
      if (record) records.set(record.id, record);
    }
  } catch {
    /* no jobs dir yet */
  }
  for (const job of live.values()) records.set(job.record.id, job.record);
  return [...records.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
}

export function formatJob(record: JobRecord, includeResult = true): string {
  const head = `Job ${record.id} (${record.kind}: ${record.title}) — ${record.state.toUpperCase()}`;
  const lines = [head, `started ${record.createdAt}, updated ${record.updatedAt}`];
  if (record.state === "running" && record.progress.length) lines.push(`latest: ${record.progress[record.progress.length - 1]}`);
  if (record.error) lines.push(`error [${record.error.code}]: ${record.error.message}${record.error.hint ? `\nHint: ${record.error.hint}` : ""}`);
  if (includeResult && record.resultText) lines.push("", record.resultText);
  return lines.join("\n");
}
