import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { admit } from "../core/admission.js";
import { loadConfig } from "../core/config.js";
import { NAME, VERSION } from "../core/constants.js";
import { AiMorseError } from "../core/errors.js";
import { ignoredFiles, inspectImage, readFileBounded, redactText, resolveInScope, sensitivePath, sha256, writeOutputFile, type Scope } from "../core/security.js";

/**
 * Requirement-to-evidence ledger. A requirement is only `verified` when allowlisted checks linked to it were
 * actually run by AiMoRSE, all exited 0, and the source did not change while they ran. An AI's statement that
 * something works is recorded as a note, never as evidence.
 */

export type RequirementState = "verified" | "failed" | "skipped" | "unknown";

export interface RequirementInput { id: string; text: string; checks?: string[]; /** Free-text claim, e.g. from an AI. Recorded, never counted as evidence. */ claim?: string }
export interface CheckInput { id: string; label?: string; command: string; args?: string[]; cwd?: string; timeoutSec?: number; skip?: boolean }
export interface LedgerInput {
  title: string;
  requirements: RequirementInput[];
  checks: CheckInput[];
  screenshots?: string[];
  baseDir: string;
  extraRoots?: string[];
  /** Project-relative output folder. Default `.aimorse-evidence/<timestamp>`. */
  outputDir?: string;
  signal?: AbortSignal;
}

export interface CheckResult {
  id: string;
  label: string;
  command: string[];
  status: "passed" | "failed" | "skipped" | "error";
  /** The command exited 0 but its output says no tests were executed; such a check cannot verify anything. */
  zeroTests?: boolean;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  timedOut: boolean;
  summary: string[];
  /** Last lines of combined output after secret redaction (bounded). */
  outputTail: string;
  reason?: string;
}

const DEFAULT_ALLOW = [
  "npm test", "npm run test", "npm run lint", "npm run build", "npm run typecheck", "npm run check", "npm ci --dry-run",
  "pnpm test", "pnpm run test", "pnpm run lint", "pnpm run build", "pnpm run typecheck",
  "yarn test", "yarn run test", "yarn lint", "yarn build", "yarn typecheck",
  "node --test", "npx --no-install tsc", "npx --no-install vitest", "npx --no-install jest", "npx --no-install eslint",
  "tsc", "pytest", "python -m pytest", "python3 -m pytest", "go test", "go vet", "cargo test", "cargo check", "dotnet test", "mvn test", "gradle test",
];
const FORBIDDEN_ARG = /(?:^|=)(?:-e|--eval|-p|--print|-c)$|^--(?:eval|print)=|[;&|`$<>]/;
/** Flags that load arbitrary code or change WHICH tests run, so a spec could force a passing exit code. */
const FORBIDDEN_FLAG = /^(?:-r|--require|--import|--loader|--experimental-loader|--env-file|--test-name-pattern|--test-skip-pattern|--test-only|--only|-k|--grep|-t|--testNamePattern|--passWithNoTests|--pass-with-no-tests|--allow-empty|--bail=0|--exit-zero)(?:=|$)/;
/** Output that says nothing was executed even though the command exited 0. */
const ZERO_TESTS = /(?:^|\n)(?:# |ℹ )tests 0\b|no tests ran|collected 0 items|no test files|\[no tests to run\]|Tests:\s+0 total|test result: ok\. 0 passed|no tests found/i;

export function allowedCommands(): string[] {
  return [...DEFAULT_ALLOW, ...(loadConfig().evidence.allow ?? [])];
}

/** The command line must start with an allowlisted prefix, run without a shell, and contain no shell metacharacters. */
export function commandAllowed(command: string, args: string[]): boolean {
  if (/[\s;&|`$<>]/.test(command)) return false;
  const line = [command, ...args].join(" ");
  if (args.some((arg) => FORBIDDEN_ARG.test(arg) || FORBIDDEN_FLAG.test(arg))) return false;
  return allowedCommands().some((prefix) => line === prefix || line.startsWith(prefix + " "));
}

function summarise(output: string): string[] {
  const patterns = [/^(?:# |ℹ )(?:tests|pass|fail|skipped|cancelled) \d+/gim, /^Tests?:.*$/gim, /^Test Files.*$/gim, /^\d+ (?:passed|failed)[^\n]*$/gim, /^=+ .*(?:passed|failed).* =+$/gim, /^(?:ok|FAIL)\s+\S+.*$/gm, /^test result:.*$/gim];
  const found: string[] = [];
  for (const pattern of patterns) for (const match of output.matchAll(pattern)) { found.push(match[0].trim().slice(0, 160)); if (found.length >= 12) return found; }
  return found;
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // NODE_TEST_CONTEXT is dropped so a nested `node --test` really runs when AiMoRSE itself is under the Node test runner.
  for (const [key, value] of Object.entries(process.env)) if (key !== "NODE_TEST_CONTEXT" && !/(?:TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|CREDENTIAL|API_?KEY|PRIVATE)/i.test(key)) env[key] = value;
  return env;
}

function runCheck(check: CheckInput, cwd: string, signal?: AbortSignal): Promise<CheckResult> {
  const args = check.args ?? [];
  const base = { id: check.id, label: check.label ?? check.id, command: [check.command, ...args] };
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(check.command, args, { cwd, env: cleanEnv(), shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    const keep = (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-64_000); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const limit = (check.timeoutSec ?? loadConfig().evidence.commandTimeoutSec) * 1000;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, limit);
    const abort = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", abort, { once: true });
    const finish = (exitCode: number | null, sig: string | null, error?: string) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      const text = redactText(output);
      resolve({
        ...base, status: error ? "error" : exitCode === 0 && !timedOut ? "passed" : "failed", exitCode, signal: sig,
        durationMs: Date.now() - started, timedOut, zeroTests: exitCode === 0 && ZERO_TESTS.test(text) ? true : undefined, summary: summarise(text), outputTail: text.slice(-4000), reason: error ?? (timedOut ? `timed out after ${limit / 1000}s` : undefined),
      });
    };
    child.on("error", (error) => finish(null, null, `could not start: ${error.message}`));
    child.on("close", (code, sig) => finish(code, sig));
  });
}

/** Content hash of the project source (git-tracked + untracked-not-ignored files; sensitive paths excluded). */
export function sourceSnapshot(root: string, limit = 5000): { files: number; sha256: string; gitHead?: string; dirty?: boolean; truncated: boolean } {
  const git = (args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  let names: string[] = [];
  const listed = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (listed.status === 0) names = listed.stdout.split("\0").filter(Boolean);
  else {
    const walk = (dir: string, depth: number) => {
      if (depth > 8 || names.length > limit) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || ["node_modules", ".git", "dist"].includes(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, depth + 1); else if (entry.isFile()) names.push(path.relative(root, full).split(path.sep).join("/"));
      }
    };
    walk(root, 0);
  }
  names = names.filter((name) => !sensitivePath(name) && !name.startsWith(".aimorse-evidence/")).sort();
  const ignored = ignoredFiles(root, names);
  names = names.filter((name) => !ignored.has(name));
  const truncated = names.length > limit;
  const hash = [];
  for (const name of names.slice(0, limit)) {
    try { hash.push(`${name}\0${readFileBounded(path.join(root, name), 5_000_000).sha256}`); } catch { hash.push(`${name}\0unreadable`); }
  }
  const head = git(["rev-parse", "HEAD"]);
  const status = git(["status", "--porcelain"]);
  return { files: Math.min(names.length, limit), sha256: sha256(hash.join("\n")), gitHead: head.status === 0 ? head.stdout.trim() : undefined, dirty: status.status === 0 ? status.stdout.trim().length > 0 : undefined, truncated };
}

function deriveState(requirement: RequirementInput, results: Map<string, CheckResult>, stable: boolean): { state: RequirementState; why: string } {
  const linked = requirement.checks ?? [];
  if (!linked.length) return { state: "unknown", why: "no verification check is linked to this requirement" + (requirement.claim ? " (the recorded claim is not evidence)" : "") };
  const missing = linked.filter((id) => !results.has(id));
  if (missing.length) return { state: "unknown", why: `linked check(s) not defined: ${missing.join(", ")}` };
  const outcomes = linked.map((id) => results.get(id)!);
  if (outcomes.some((r) => r.status === "failed" || r.status === "error")) return { state: "failed", why: `failed: ${outcomes.filter((r) => r.status === "failed" || r.status === "error").map((r) => r.id).join(", ")}` };
  if (outcomes.every((r) => r.status === "skipped")) return { state: "skipped", why: "all linked checks were skipped" };
  if (outcomes.some((r) => r.status === "skipped")) return { state: "unknown", why: "some linked checks were skipped, so the requirement is not fully verified" };
  if (outcomes.some((r) => r.zeroTests)) return { state: "unknown", why: `a linked check exited 0 but reported that it ran no tests: ${outcomes.filter((r) => r.zeroTests).map((r) => r.id).join(", ")}` };
  if (!stable) return { state: "unknown", why: "the source changed while the checks ran, so the results cannot be attributed to one snapshot" };
  return { state: "verified", why: `all linked checks exited 0: ${linked.join(", ")}` };
}

export async function runLedger(input: LedgerInput) {
  if (!input.requirements?.length) throw new AiMorseError("INVALID_INPUT", "Give at least one requirement.");
  const ids = new Set<string>();
  for (const item of [...input.requirements, ...input.checks]) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(item.id) || ids.has(`${"command" in item ? "c" : "r"}:${item.id}`)) throw new AiMorseError("INVALID_INPUT", `Invalid or duplicate id "${item.id}" (use letters, digits, . _ -).`);
    ids.add(`${"command" in item ? "c" : "r"}:${item.id}`);
  }
  // Validate the whole plan before running anything.
  for (const check of input.checks) {
    if (!check.skip && !commandAllowed(check.command, check.args ?? [])) {
      throw new AiMorseError("POLICY_BLOCKED", `Check "${check.id}": \`${[check.command, ...(check.args ?? [])].join(" ")}\` is not on the verification allowlist. Nothing was run.`, {
        hint: `Allowed prefixes include: ${DEFAULT_ALLOW.slice(0, 8).join(", ")}… Add your own in config evidence.allow.`,
      });
    }
  }
  const admission = admit({ action: "handoff", baseDir: input.baseDir, extraRoots: input.extraRoots, inputPaths: input.screenshots });
  const scope: Scope = admission.scope;
  const root = scope.roots[0];
  const before = sourceSnapshot(root);
  const results = new Map<string, CheckResult>();
  for (const check of input.checks) {
    if (input.signal?.aborted) throw new AiMorseError("CANCELLED", "Cancelled.");
    if (check.skip) {
      results.set(check.id, { id: check.id, label: check.label ?? check.id, command: [check.command, ...(check.args ?? [])], status: "skipped", exitCode: null, signal: null, durationMs: 0, timedOut: false, summary: [], outputTail: "", reason: "skipped by request" });
      continue;
    }
    const cwd = check.cwd ? resolveInScope(check.cwd, scope, input.baseDir) : root;
    results.set(check.id, await runCheck(check, cwd, input.signal));
  }
  const after = sourceSnapshot(root);
  const stable = before.sha256 === after.sha256;
  const screenshots = (input.screenshots ?? []).map((file) => {
    const real = resolveInScope(file, scope, input.baseDir);
    const read = readFileBounded(real, 20_000_000);
    const info = inspectImage(read.buffer);
    if (!info) throw new AiMorseError("INVALID_INPUT", `Screenshot is not a valid image: ${file}`);
    return { path: path.relative(root, real).split(path.sep).join("/"), sha256: read.sha256, mime: info.mime, width: info.width, height: info.height, note: "attached by the caller; AiMoRSE never captures screenshots on its own" };
  });
  const requirements = input.requirements.map((requirement) => ({ ...requirement, ...deriveState(requirement, results, stable) }));
  const counts = { verified: 0, failed: 0, skipped: 0, unknown: 0 };
  for (const r of requirements) counts[r.state]++;
  const body = {
    version: 1 as const,
    title: input.title,
    createdAt: new Date().toISOString(),
    tool: { name: NAME, version: VERSION },
    environment: { node: process.version, platform: process.platform, arch: process.arch, os: os.release(), cpuCores: os.cpus().length },
    source: { before, after, stable },
    counts,
    requirements,
    checks: [...results.values()],
    screenshots,
    statement: "States come only from checks AiMoRSE ran. verified = linked checks all exited 0 on an unchanged source snapshot. An AI's claim is not evidence.",
  };
  const ledger = { ...body, ledgerSha256: sha256(JSON.stringify(body)) };
  const folder = input.outputDir ?? `.aimorse-evidence/${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const jsonPath = writeOutputFile(scope, path.join(folder, "ledger.json"), input.baseDir, JSON.stringify(ledger, null, 2) + "\n", { extensions: [".json"] });
  const markdownPath = writeOutputFile(scope, path.join(folder, "ledger.md"), input.baseDir, renderMarkdown(ledger), { extensions: [".md"] });
  return { ledger, jsonPath, markdownPath };
}

function cell(text: string): string { return text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim(); }

export function renderMarkdown(ledger: { title: string; createdAt: string; counts: Record<string, number>; requirements: Array<RequirementInput & { state: string; why: string }>; checks: CheckResult[]; source: { stable: boolean; before: { sha256: string; gitHead?: string; dirty?: boolean; files: number } }; environment: Record<string, unknown>; screenshots: Array<{ path: string; sha256: string }>; ledgerSha256: string }): string {
  const lines = [
    `# Evidence ledger: ${ledger.title}`, "",
    `Created ${ledger.createdAt} · verified ${ledger.counts.verified} · failed ${ledger.counts.failed} · skipped ${ledger.counts.skipped} · unknown ${ledger.counts.unknown}`, "",
    "> States come only from checks AiMoRSE ran. An AI's claim is not evidence.", "",
    "| Requirement | State | Evidence |", "|---|---|---|",
    ...ledger.requirements.map((r) => `| ${cell(`${r.id}: ${r.text}`)} | **${r.state}** | ${cell(r.why)} |`), "",
    "## Checks", "", "| Check | Status | Exit | Duration | Summary |", "|---|---|---|---|---|",
    ...ledger.checks.map((c) => `| ${cell(c.label)} (\`${cell(c.command.join(" "))}\`) | ${c.status} | ${c.exitCode ?? c.signal ?? "-"} | ${(c.durationMs / 1000).toFixed(1)}s | ${cell(c.summary.slice(0, 3).join("; ") || c.reason || "")} |`), "",
    "## Source snapshot", "",
    `- files hashed: ${ledger.source.before.files}, content hash \`${ledger.source.before.sha256.slice(0, 16)}…\`${ledger.source.before.gitHead ? `, git ${ledger.source.before.gitHead.slice(0, 10)}${ledger.source.before.dirty ? " (uncommitted changes)" : ""}` : ""}`,
    `- stable during the run: ${ledger.source.stable ? "yes" : "NO — results are not attributed to one snapshot"}`,
    `- environment: ${Object.entries(ledger.environment).map(([k, v]) => `${k}=${v}`).join(", ")}`,
    ...(ledger.screenshots.length ? ["", "## Screenshots (supplied by the caller)", ...ledger.screenshots.map((s) => `- ${s.path} \`${s.sha256.slice(0, 12)}…\``)] : []),
    "", `Ledger hash: \`${ledger.ledgerSha256}\``, "",
  ];
  return lines.join("\n");
}
