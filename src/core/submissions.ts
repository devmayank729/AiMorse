import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AiMorseError } from "./errors.js";
import { ensureDir, paths } from "./paths.js";
import { sha256 } from "./security.js";
import { locked, writePrivateJson } from "./storage.js";

/**
 * Durable record of what may already have reached a provider.
 *
 *  unsent              prepared, nothing typed or submitted yet (safe to retry)
 *  possibly_submitted  the send was attempted; the provider may have accepted it. NEVER retried or resumed
 *                      automatically: the existing conversation must be inspected first.
 *  completed           an answer / image was received
 *  resolved_*          the user inspected the conversation and decided
 */
export type SubmissionState = "unsent" | "possibly_submitted" | "completed" | "resolved_not_sent" | "resolved_received";

export interface SubmissionRecord {
  id: string;
  /** Hash of provider + prompt (+ attachments + output scope): identifies a repeat of the same request. */
  key: string;
  provider: string;
  account: string;
  kind: "text" | "image";
  state: SubmissionState;
  startedAt: string;
  updatedAt: string;
  pid: number;
  conversationUrl?: string;
  outputPath?: string;
}

const dir = () => path.join(paths.home, "submissions");
const file = (id: string) => path.join(dir(), `${id}.json`);

export function requestKey(parts: Array<string | undefined>): string {
  return sha256(parts.map((part) => part ?? "").join("\u0000"));
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export function listSubmissions(): SubmissionRecord[] {
  try {
    return fs.readdirSync(dir()).filter((n) => n.endsWith(".json")).flatMap((name) => {
      try { return [JSON.parse(fs.readFileSync(path.join(dir(), name), "utf8")) as SubmissionRecord]; } catch { return []; }
    }).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  } catch { return []; }
}

/** Unresolved possible submissions for the same request. */
export function possibleDuplicate(key: string): SubmissionRecord | undefined {
  return listSubmissions().find((r) => r.key === key && r.state === "possibly_submitted");
}

/**
 * Registers an attempt. Refuses when an earlier attempt of the identical request may have been accepted.
 * A stale "unsent" record from a dead process is safe to supersede: nothing was submitted.
 */
export function beginSubmission(init: { key: string; provider: string; account: string; kind: "text" | "image"; outputPath?: string }): SubmissionRecord {
  return locked(path.join(paths.home, "submissions.lock"), () => {
    ensureDir(dir());
    const duplicate = possibleDuplicate(init.key);
    if (duplicate) {
      throw new AiMorseError("POLICY_BLOCKED", `An earlier attempt of this exact request (${duplicate.id}) may already have been accepted by ${duplicate.provider}; it was not sent again.`, {
        submissionMayHaveOccurred: true, provider: duplicate.provider, account: duplicate.account,
        hint: `Open the existing conversation${duplicate.conversationUrl ? ` (${duplicate.conversationUrl})` : ""} and check whether the answer is there. Then run \`aimorse submissions resolve ${duplicate.id} --received\` or \`--not-sent\`.`,
      });
    }
    for (const r of listSubmissions()) if (r.key === init.key && r.state === "unsent" && !pidAlive(r.pid)) fs.rmSync(file(r.id), { force: true });
    const now = new Date().toISOString();
    const record: SubmissionRecord = { id: `sub-${randomUUID().slice(0, 12)}`, ...init, state: "unsent", startedAt: now, updatedAt: now, pid: process.pid };
    writePrivateJson(file(record.id), record);
    return record;
  });
}

export function updateSubmission(id: string, patch: Partial<Pick<SubmissionRecord, "state" | "conversationUrl">>): void {
  try {
    const record = JSON.parse(fs.readFileSync(file(id), "utf8")) as SubmissionRecord;
    writePrivateJson(file(id), { ...record, ...patch, updatedAt: new Date().toISOString() });
  } catch { /* record pruned */ }
}

export function dropSubmission(id: string): void {
  fs.rmSync(file(id), { force: true });
}

export function resolveSubmission(id: string, outcome: "received" | "not_sent"): SubmissionRecord {
  const record = listSubmissions().find((r) => r.id === id);
  if (!record) throw new AiMorseError("INVALID_INPUT", `Unknown submission ${id}.`);
  updateSubmission(id, { state: outcome === "received" ? "resolved_received" : "resolved_not_sent" });
  return { ...record, state: outcome === "received" ? "resolved_received" : "resolved_not_sent" };
}
