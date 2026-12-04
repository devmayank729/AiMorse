import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../core/config.js";
import { AiMorseError } from "../core/errors.js";
import {
  describeFindings, ignoredFiles, makeScope, readFileBounded, resolveInScope, rootOf, scanSecrets,
  sensitivePath, sha256, type Scope,
} from "../core/security.js";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  "vendor",
  ".turbo",
  ".cache",
  ".idea",
  ".vscode",
]);

const LANGUAGES: Record<string, string> = {
  ts: "ts",
  tsx: "tsx",
  js: "js",
  jsx: "jsx",
  mjs: "js",
  cjs: "js",
  py: "python",
  rb: "ruby",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  hpp: "cpp",
  cs: "csharp",
  php: "php",
  sql: "sql",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  ps1: "powershell",
  html: "html",
  css: "css",
  scss: "scss",
  vue: "vue",
  svelte: "svelte",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  md: "markdown",
  xml: "xml",
  dockerfile: "dockerfile",
  prisma: "prisma",
  graphql: "graphql",
  dart: "dart",
  lua: "lua",
  r: "r",
};

export interface BundledFile {
  /** Project-relative path with forward slashes. */
  path: string;
  /** SHA-256 of exactly the bytes embedded in the bundle (read once, hashed once). */
  sha256: string;
  bytes: number;
  truncated: boolean;
}

export interface Bundle {
  text: string;
  included: string[];
  files: BundledFile[];
  skipped: Array<{ path: string; reason: string }>;
  chars: number;
  /** True when a directory walk hit its entry/depth/file limit. */
  walkTruncated: boolean;
}

const WALK_LIMITS = { files: 300, entries: 5000, depth: 8 };

function languageOf(file: string): string {
  const base = path.basename(file).toLowerCase();
  if (base === "dockerfile") return "dockerfile";
  return LANGUAGES[path.extname(base).slice(1)] ?? "";
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8000).includes(0);
}

interface WalkState { files: string[]; visited: number; truncated: boolean; skipped: Bundle["skipped"] }

/** Bounded directory walk. Symlinks (including junction-like entries) are never followed. */
function walk(dir: string, state: WalkState, depth: number) {
  if (depth > WALK_LIMITS.depth) { state.truncated = true; return; }
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (state.files.length >= WALK_LIMITS.files || state.visited >= WALK_LIMITS.entries) { state.truncated = true; return; }
    state.visited++;
    if (entry.name.startsWith(".") && !/^\.env\.(?:example|sample|template)$/.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) { state.skipped.push({ path: full, reason: "symlink not followed" }); continue; }
    if (entry.isDirectory()) { if (!IGNORED_DIRS.has(entry.name)) walk(full, state, depth + 1); }
    else if (entry.isFile()) state.files.push(full);
  }
}

/**
 * Packs files/directories into a Markdown context block ("### File: path" + fenced code), applying the shared
 * policy: approved roots, symlink resolution, sensitive paths, .gitignore/.aimorseignore, size limits before
 * reading, binary detection and credential scanning. Hashes are computed from the same bytes that are embedded.
 */
export function bundleFiles(inputs: string[], baseDir: string, scope: Scope = makeScope(baseDir)): Bundle {
  const config = loadConfig();
  const maxTotal = config.context.maxTotalChars;
  const maxFile = config.context.maxFileChars;
  const skipped: Bundle["skipped"] = [];
  const state: WalkState = { files: [], visited: 0, truncated: false, skipped };
  const candidates: string[] = [];
  for (const input of inputs) {
    const full = resolveInScope(input, scope, baseDir);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) walk(full, state, 0);
    else candidates.push(full);
  }
  candidates.push(...state.files);

  // Batched ignore lookup per root, applied to explicit files and walked files alike.
  const byRoot = new Map<string, string[]>();
  for (const file of new Set(candidates)) {
    const root = rootOf(scope, file);
    if (!root) { skipped.push({ path: file, reason: "outside approved roots" }); continue; }
    byRoot.set(root, [...(byRoot.get(root) ?? []), path.relative(root, file).split(path.sep).join("/")]);
  }
  const sections: string[] = [];
  const included: string[] = [];
  const files: BundledFile[] = [];
  let total = 0;
  for (const [root, relatives] of byRoot) {
    const ignored = ignoredFiles(root, relatives);
    for (const shown of relatives) {
      if (ignored.has(shown)) { skipped.push({ path: shown, reason: "ignored by .gitignore/.aimorseignore" }); continue; }
      if (sensitivePath(shown)) { skipped.push({ path: shown, reason: "sensitive path blocked" }); continue; }
      const file = path.join(root, ...shown.split("/"));
      let read;
      try { read = readFileBounded(file, maxFile * 4); }
      catch (error) { skipped.push({ path: shown, reason: error instanceof AiMorseError ? error.message : (error as Error).message }); continue; }
      if (looksBinary(read.buffer)) { skipped.push({ path: shown, reason: "binary file (attach it instead)" }); continue; }
      let content = read.buffer.toString("utf8");
      const findings = scanSecrets(content);
      if (findings.length) { skipped.push({ path: shown, reason: `possible credential: ${describeFindings(findings)}` }); continue; }
      const truncated = content.length > maxFile;
      if (truncated) content = content.slice(0, maxFile) + `\n… [truncated: file has ${read.size} bytes]`;
      if (total + content.length > maxTotal) { skipped.push({ path: shown, reason: "context budget reached" }); continue; }
      const fence = "`".repeat(Math.max(3, ...[...content.matchAll(/`+/g)].map((m) => m[0].length + 1)));
      sections.push(`### File: ${shown}\n${fence}${languageOf(file)}\n${content.replace(/\n$/, "")}\n${fence}`);
      included.push(shown);
      files.push({ path: shown, sha256: read.sha256, bytes: read.size, truncated });
      total += content.length;
    }
  }
  if (state.truncated) skipped.push({ path: "(directory walk)", reason: `stopped at ${WALK_LIMITS.files} files / ${WALK_LIMITS.entries} entries / depth ${WALK_LIMITS.depth}` });
  return { text: sections.join("\n\n"), included, files, skipped, chars: total, walkTruncated: state.truncated };
}

export interface GitDiffResult {
  text: string;
  untracked: string[];
  /** Per-file chunks left out by policy (sensitive path, possible credential, ignored). */
  excluded: Array<{ path: string; reason: string }>;
  sha256: string;
}

/** Current uncommitted changes (staged + unstaged) of the git repo at baseDir, filtered by the shared policy. */
export function gitDiff(baseDir: string, maxChars = 200_000): GitDiffResult {
  const run = (args: string[]) =>
    spawnSync("git", args, { cwd: baseDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const probe = run(["rev-parse", "--is-inside-work-tree"]);
  if (probe.status !== 0) {
    throw new AiMorseError("INVALID_INPUT", `Not a git repository: ${baseDir}`, {
      hint: "Pass files explicitly instead of include_git_diff, or run from inside the repo.",
    });
  }
  let diff = run(["diff", "HEAD", "--no-color", "--no-ext-diff", "--no-textconv"]);
  if (diff.status !== 0) diff = run(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--cached"]);
  const excluded: GitDiffResult["excluded"] = [];
  const chunks = (diff.stdout || "").split(/^(?=diff --git )/m).filter(Boolean);
  const kept: string[] = [];
  for (const chunk of chunks) {
    const name = chunk.match(/^diff --git a\/(.+?) b\/(.+)$/m)?.[2] ?? "(unknown)";
    if (sensitivePath(name)) { excluded.push({ path: name, reason: "sensitive path blocked" }); continue; }
    const findings = scanSecrets(chunk);
    if (findings.length) { excluded.push({ path: name, reason: `possible credential: ${describeFindings(findings)}` }); continue; }
    kept.push(chunk);
  }
  const untrackedAll = (run(["ls-files", "--others", "--exclude-standard"]).stdout || "").split(/\r?\n/).filter(Boolean);
  const untracked = untrackedAll.filter((file) => !sensitivePath(file));
  let text = kept.join("").trim();
  if (text.length > maxChars) text = text.slice(0, maxChars) + "\n… [diff truncated]";
  return { text, untracked, excluded, sha256: sha256(text) };
}
