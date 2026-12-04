import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../core/config.js";
import { paths } from "../core/paths.js";
import { tightenPermissions } from "../core/storage.js";

/**
 * Retention and deletion controls for data AiMoRSE keeps in its own folder. Browser profiles and account files are
 * never touched here: logout and profile removal are separate, explicit commands.
 */

interface Area { name: string; dir: string; description: string; sensitive: boolean }

function areas(): Area[] {
  return [
    { name: "handoffs", dir: paths.handoffs, description: "prepared prompts (may contain project source), imported answers", sensitive: true },
    { name: "jobs", dir: paths.jobs, description: "background job records and results", sensitive: true },
    { name: "debug", dir: paths.debug, description: "debug screenshots and page dumps (may show private chats)", sensitive: true },
    { name: "logs", dir: paths.logs, description: "redacted diagnostic logs", sensitive: false },
    { name: "tmp", dir: paths.tmp, description: "metadata-stripped upload copies", sensitive: true },
    { name: "submissions", dir: path.join(paths.home, "submissions"), description: "records of what may have been sent to a website", sensitive: false },
  ];
}

function walk(dir: string, visit: (file: string, stat: fs.Stats) => void, depth = 0) {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory() && depth < 6) walk(full, visit, depth + 1);
    else if (entry.isFile()) { try { visit(full, fs.lstatSync(full)); } catch { /* vanished */ } }
  }
}

export function privacyStatus() {
  const config = loadConfig();
  return {
    home: paths.home,
    retentionDays: config.privacy.retentionDays,
    debugArtifactsEnabled: config.safety.debugArtifacts,
    areas: areas().map((area) => {
      let files = 0, bytes = 0, oldest = Infinity;
      walk(area.dir, (_file, stat) => { files++; bytes += stat.size; oldest = Math.min(oldest, stat.mtimeMs); });
      return { name: area.name, description: area.description, files, bytes, oldestDays: files ? Math.floor((Date.now() - oldest) / 86_400_000) : 0, sensitive: area.sensitive };
    }),
    notRemovedHere: ["accounts.json (use `aimorse accounts remove`)", "browser profiles and saved sign-ins (use `aimorse logout` / `aimorse profile remove`)"],
    explanation: "Content you paste or send to an external website leaves your computer and is governed by that website's policies; deleting local files cannot recall it.",
  };
}

/** Deletes files older than the cutoff (default: configured retention). `everything` removes the whole area. */
export function privacyClean(options: { olderThanDays?: number; everything?: boolean; only?: string[]; dryRun?: boolean } = {}) {
  const days = options.olderThanDays ?? loadConfig().privacy.retentionDays;
  const cutoff = options.everything ? Infinity : Date.now() - days * 86_400_000;
  const removed: Array<{ area: string; files: number; bytes: number }> = [];
  for (const area of areas()) {
    if (options.only?.length && !options.only.includes(area.name)) continue;
    let files = 0, bytes = 0;
    walk(area.dir, (file, stat) => {
      if (stat.mtimeMs < cutoff || options.everything) {
        files++; bytes += stat.size;
        if (!options.dryRun) fs.rmSync(file, { force: true });
      }
    });
    if (!options.dryRun) pruneEmpty(area.dir);
    removed.push({ area: area.name, files, bytes });
  }
  return { dryRun: Boolean(options.dryRun), olderThanDays: options.everything ? 0 : days, removed };
}

function pruneEmpty(dir: string) {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) if (entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.endsWith(".lock")) pruneEmpty(path.join(dir, entry.name));
  try { if (!fs.readdirSync(dir).length && dir !== paths.home) fs.rmdirSync(dir); } catch { /* not empty */ }
}

/** Restricts existing sensitive artifacts (older versions created them world-readable) to the current user. */
export function privacyTighten() {
  return tightenPermissions();
}
