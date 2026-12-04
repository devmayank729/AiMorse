import os from "node:os";
import path from "node:path";

/** Reads AIMORSE_<name>, falling back to the legacy TABMIND_<name> variable. */
export function envVar(name: string): string | undefined {
  const value = process.env[`AIMORSE_${name}`] ?? process.env[`TABMIND_${name}`];
  return value === "" ? undefined : value;
}

export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason ?? new Error("Cancelled")); return; }
  const abort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error("Cancelled")); };
  const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
  signal?.addEventListener("abort", abort, { once: true });
});

export function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + "…";
}

export function oneLine(text: string, max = 200): string {
  return truncate(text.replace(/\s+/g, " ").trim(), max);
}

export function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

/** Resolve a user-supplied path against a base directory (with ~ support). */
export function resolvePath(input: string, baseDir: string): string {
  const expanded = expandHome(input.trim());
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(baseDir, expanded);
}

export function shortId(prefix = ""): string {
  const random = Math.random().toString(36).slice(2, 8);
  const time = Date.now().toString(36).slice(-4);
  return `${prefix}${time}${random}`;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const reason = signal.reason instanceof Error ? signal.reason : new Error("Cancelled");
    throw reason;
  }
}

/** Strip // and /* *\/ comments and trailing commas so users can write commented JSON config. */
export function parseJsonc<T = unknown>(text: string): T {
  let withoutComments = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const next = text[i + 1];
    if (inString) {
      withoutComments += char;
      if (char === "\\") {
        withoutComments += next ?? "";
        i++;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      withoutComments += char;
      continue;
    }
    if (char === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      withoutComments += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    withoutComments += char;
  }

  // Remove trailing commas outside of strings.
  let cleaned = "";
  inString = false;
  for (let i = 0; i < withoutComments.length; i++) {
    const char = withoutComments[i];
    if (inString) {
      cleaned += char;
      if (char === "\\") {
        cleaned += withoutComments[i + 1] ?? "";
        i++;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      cleaned += char;
      continue;
    }
    if (char === ",") {
      let j = i + 1;
      while (j < withoutComments.length && /\s/.test(withoutComments[j])) j++;
      if (withoutComments[j] === "}" || withoutComments[j] === "]") continue;
    }
    cleaned += char;
  }
  return JSON.parse(cleaned) as T;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
