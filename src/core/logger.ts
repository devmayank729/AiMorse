import fs from "node:fs";
import path from "node:path";
import { ensureDir, paths } from "./paths.js";
import { redactText } from "./security.js";
import { envVar } from "./util.js";

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let mode: "cli" | "mcp" = "cli";
let consoleLevel: Level = (envVar("LOG") as Level) in ORDER ? (envVar("LOG") as Level) : "warn";
const MAX_LOG_BYTES = 2 * 1024 * 1024;

export function setLogMode(next: "cli" | "mcp", level?: Level) {
  mode = next;
  if (level) consoleLevel = level;
}

export function setConsoleLevel(level: Level) {
  consoleLevel = level;
}

function writeFile(line: string) {
  try {
    const dir = ensureDir(paths.logs);
    const file = path.join(dir, "aimorse.log");
    try {
      const stat = fs.statSync(file);
      if (stat.size > MAX_LOG_BYTES) fs.renameSync(file, path.join(dir, "aimorse.old.log"));
    } catch {
      /* file does not exist yet */
    }
    fs.appendFileSync(file, line + "\n", { mode: 0o600 });
  } catch {
    /* logging must never break the tool */
  }
}

function emit(level: Level, rawMessage: string, meta?: unknown) {
  const ts = new Date().toISOString();
  // Secrets, tokens, cookies and signed-URL parameters are redacted before anything is written or printed.
  const message = redactText(rawMessage);
  const metaText = meta === undefined ? "" : ` ${redactText(safeJson(meta))}`;
  const line = `${ts} ${level.toUpperCase().padEnd(5)} [${mode}] ${message}${metaText}`;
  writeFile(line);
  if (ORDER[level] >= ORDER[consoleLevel]) {
    // stdout is reserved for results (CLI) and the MCP protocol (mcp mode): always log to stderr.
    process.stderr.write(`${mode === "mcp" ? "[aimorse] " : ""}${level === "debug" ? line : message}\n`);
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export const log = {
  debug: (message: string, meta?: unknown) => emit("debug", message, meta),
  info: (message: string, meta?: unknown) => emit("info", message, meta),
  warn: (message: string, meta?: unknown) => emit("warn", message, meta),
  error: (message: string, meta?: unknown) => emit("error", message, meta),
};
