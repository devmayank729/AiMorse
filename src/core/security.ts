import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { AiMorseError } from "./errors.js";
import { paths } from "./paths.js";
import { expandHome } from "./util.js";

/*
 * One policy for everything that can leave the computer or be written to the project:
 * prompts, file bundles, git diffs, attachments, image references, manifests and output files.
 */

export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const blocked = (message: string, hint?: string) => new AiMorseError("POLICY_BLOCKED", message, hint ? { hint } : {});

// ------------------------------------------------------------------ project scope

export interface Scope {
  /** Real (symlink-resolved) approved project roots. */
  roots: string[];
}

/** Approved roots: the project directory plus any explicitly supplied extra roots. All are symlink-resolved. */
export function makeScope(baseDir: string, extraRoots: string[] = []): Scope {
  const roots: string[] = [];
  for (const candidate of [baseDir, ...extraRoots]) {
    try {
      const real = fs.realpathSync(candidate);
      if (!fs.statSync(real).isDirectory()) continue;
      if (!roots.includes(real)) roots.push(real);
    } catch { /* ignore missing root */ }
  }
  if (!roots.length) throw blocked(`Project directory does not exist: ${baseDir}`);
  return { roots };
}

function within(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function rootOf(scope: Scope, file: string): string | undefined {
  return scope.roots.find((root) => within(root, file));
}

/** Relative path of a real file inside its approved root, using forward slashes. */
export function relativeTo(scope: Scope, file: string): string {
  const root = rootOf(scope, file);
  return root ? path.relative(root, file).split(path.sep).join("/") || "." : file;
}

const SENSITIVE_NAME = [
  /^\.env(?:\..*)?$/i, /^\.npmrc$/i, /^\.pypirc$/i, /^\.netrc$/i, /^_netrc$/i, /^\.pgpass$/i, /^\.git-credentials$/i,
  /^\.htpasswd$/i, /^\.dockercfg$/i, /^\.ssh$/i, /^\.aws$/i, /^\.gnupg$/i, /^\.kube$/i, /^\.azure$/i, /^\.gcloud$/i,
  /^\.terraform$/i, /^credentials(?:\..*)?$/i, /^secrets?(?:\..*)?$/i, /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^terraform\.tfvars$/i, /\.tfstate(?:\..*)?$/i, /^service[-_]?account.*\.json$/i, /^kubeconfig$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ovpn|gpg|asc|crt|cer)$/i,
  /^(?:cookies?|login data|web data|local state|preferences|secure preferences)(?:\.sqlite|-journal)?$/i,
];
const ENV_TEMPLATE = /\.(?:example|sample|template|dist)$/i;

/** True when any component of a project-relative path names a credential-like file or folder. */
export function sensitivePath(relative: string): boolean {
  const parts = relative.split(/[\\/]/).filter(Boolean);
  return parts.some((part, index) => {
    if (part === ".git" && index < parts.length) return true;
    if (/^\.env/i.test(part) && ENV_TEMPLATE.test(part)) return false;
    return SENSITIVE_NAME.some((pattern) => pattern.test(part));
  });
}

export interface ResolveOptions {
  /** Output paths may not exist yet; the nearest existing parent is resolved instead. */
  allowMissing?: boolean;
  allowSensitive?: boolean;
}

/**
 * Resolves an input path against the scope: expands `~`, resolves symlinks/junctions (realpath), requires the
 * final real location to be inside an approved root, and rejects credential-like locations and AiMoRSE's own data folder.
 */
export function resolveInScope(input: string, scope: Scope, baseDir: string, options: ResolveOptions = {}): string {
  if (typeof input !== "string" || !input.trim() || input.includes("\0")) throw blocked("Invalid path.");
  const expanded = expandHome(input.trim());
  const lexical = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(baseDir, expanded);
  if (/^[A-Za-z]:/.test(expanded) && process.platform !== "win32") throw blocked("Windows drive paths are not accepted on this platform.");
  let real: string;
  let missing = false;
  try {
    real = fs.realpathSync(lexical);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw blocked(`Cannot resolve path: ${input}`);
    // Not found: still decide "outside the project" first, so a missing outside path does not reveal whether it exists.
    missing = true;
    // Resolve the nearest existing ancestor and re-append the missing tail.
    let current = lexical;
    const tail: string[] = [];
    for (;;) {
      const parent = path.dirname(current);
      tail.unshift(path.basename(current));
      if (parent === current) throw blocked(`Cannot resolve path: ${input}`);
      current = parent;
      try { real = path.join(fs.realpathSync(current), ...tail); break; } catch { /* keep walking up */ }
    }
  }
  const root = rootOf(scope, real);
  if (!root) throw blocked(`Path is outside the approved project directory: ${input}`, "Only files inside the project (after resolving symlinks and junctions) can be read or written.");
  if (missing && !options.allowMissing) throw new AiMorseError("FILE_NOT_FOUND", `File not found: ${input}`);
  try {
    const home = fs.realpathSync(paths.home);
    if (within(home, real)) throw blocked("AiMoRSE's own data folder (sessions, accounts) is never shared.");
  } catch (error) { if (error instanceof AiMorseError) throw error; }
  const relative = path.relative(root, real);
  if (!options.allowSensitive && sensitivePath(relative)) throw blocked(`Sensitive path blocked: ${relative.split(path.sep).join("/")}`, "Credential files, key files and .git internals are never read or written by AiMoRSE.");
  return real;
}

// ------------------------------------------------------------------ ignore rules

/** Minimal gitignore-style globbing for .aimorseignore (comments, `!` negation, `**`, `*`, `?`, leading `/`, trailing `/`). */
function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "*") {
      if (pattern[i + 1] === "*") { source += ".*"; i++; if (pattern[i + 1] === "/") i++; } else source += "[^/]*";
    } else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

interface IgnoreRule { negate: boolean; dirOnly: boolean; anchored: boolean; regex: RegExp }

export function parseIgnoreFile(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negate = line.startsWith("!");
    if (negate) line = line.slice(1);
    const dirOnly = line.endsWith("/");
    if (dirOnly) line = line.slice(0, -1);
    const anchored = line.startsWith("/") || line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    rules.push({ negate, dirOnly, anchored, regex: globToRegExp(line) });
  }
  return rules;
}

function ignoredByRules(rules: IgnoreRule[], relative: string): boolean {
  const parts = relative.split("/");
  let result = false;
  for (const rule of rules) {
    let matched = false;
    if (rule.anchored) {
      // matches the path itself or any parent directory prefix
      for (let i = 1; i <= parts.length && !matched; i++) {
        if (rule.dirOnly && i === parts.length) continue;
        matched = rule.regex.test(parts.slice(0, i).join("/"));
      }
    } else {
      matched = parts.some((part, i) => !(rule.dirOnly && i === parts.length - 1) && rule.regex.test(part));
    }
    if (matched) result = !rule.negate;
  }
  return result;
}

/** Combines `.aimorseignore` and Git's own ignore rules (batched through one `git check-ignore`). */
export function ignoredFiles(root: string, relatives: string[]): Set<string> {
  const ignored = new Set<string>();
  try {
    const rules = parseIgnoreFile(fs.readFileSync(path.join(root, ".aimorseignore"), "utf8"));
    for (const relative of relatives) if (ignoredByRules(rules, relative)) ignored.add(relative);
  } catch { /* no application ignore file */ }
  if (relatives.length) {
    const result = spawnSync("git", ["check-ignore", "-z", "--stdin"], {
      cwd: root, input: relatives.join("\0") + "\0", windowsHide: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    });
    // status 0: some ignored, 1: none ignored, anything else (e.g. not a repository): no Git rules available.
    if (result.status === 0 && typeof result.stdout === "string") {
      for (const entry of result.stdout.split("\0")) if (entry) ignored.add(entry);
    }
  }
  return ignored;
}

// ------------------------------------------------------------------ bounded, race-aware reads

export interface FileRead {
  buffer: Buffer;
  size: number;
  /** SHA-256 of exactly `buffer`: the same bytes that are embedded in prompts or manifests. */
  sha256: string;
}

/**
 * Reads a regular file after checking its size, through one file descriptor, and verifies that the file did not
 * change while it was read. Throws POLICY_BLOCKED for devices, oversized files and concurrent modification.
 */
/** A file modified more recently than this is treated as possibly mid-write. */
const QUIET_MS = 75;

export function readFileBounded(file: string, maxBytes: number): FileRead {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try { fd = fs.openSync(file, flags); } catch (error) {
    throw blocked(`Cannot open ${path.basename(file)} safely (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
  }
  try {
    let before = fs.fstatSync(fd);
    if (!before.isFile()) throw blocked(`${path.basename(file)} is not a regular file (device, pipe or directory).`);
    // Settle: a file written in the last QUIET_MS may be mid-write (even truncated to empty with unchanged metadata), so wait
    // for it to go quiet and give up if it never does.
    for (let attempt = 0; ; attempt++) {
      const age = Date.now() - before.mtimeMs;
      // Sub-second negative ages are clock granularity (still "just written"); a timestamp far in the future is clock skew and is ignored.
      if (age >= QUIET_MS || age < -1000) break;
      if (attempt >= 12) throw blocked(`${path.basename(file)} is being modified; try again when it is stable.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(QUIET_MS - age, 150) + 5);
      before = fs.fstatSync(fd);
    }
    if (before.size > maxBytes) throw blocked(`${path.basename(file)} is larger than the ${maxBytes}-byte limit; it was not read.`);
    const readAll = (): Buffer => {
      const buffer = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < buffer.length) {
        const count = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (count === 0) break;
        offset += count;
      }
      return offset === before.size ? buffer : buffer.subarray(0, offset);
    };
    const changed = () => blocked(`${path.basename(file)} changed while it was being read; try again when it is stable.`);
    // Two independent reads must agree, and the file's identity/size/mtime must be the same before, between and after.
    // A single read can observe a half-written file (for example during truncate-and-rewrite) with unchanged metadata.
    const buffer = readAll();
    const middle = fs.fstatSync(fd);
    const again = readAll();
    const after = fs.fstatSync(fd);
    const same = (a: fs.Stats, b: fs.Stats) => a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;
    if (buffer.length !== before.size || !same(before, middle) || !same(before, after) || !buffer.equals(again)) throw changed();
    return { buffer, size: buffer.length, sha256: sha256(buffer) };
  } finally { fs.closeSync(fd); }
}

// ------------------------------------------------------------------ secret detection

export interface SecretFinding { rule: string; line: number }

const PLACEHOLDER = /(?:example|placeholder|your[_-]|<[^>]+>|xxxx|changeme|dummy|sample|\$\{|\{\{|process\.env|os\.environ)/i;

function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) { const p = count / value.length; bits -= p * Math.log2(p); }
  return bits;
}

const SECRET_RULES: Array<{ rule: string; pattern: RegExp; accept?: (match: RegExpExecArray) => boolean }> = [
  { rule: "private-key-block", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  { rule: "aws-access-key-id", pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[A-Z0-9]{16}\b/g },
  { rule: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g },
  { rule: "openai-or-anthropic-key", pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}\b/g },
  { rule: "slack-token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { rule: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { rule: "stripe-live-key", pattern: /\b[sr]k_live_[0-9A-Za-z]{16,}\b/g },
  { rule: "npm-token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { rule: "json-web-token", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { rule: "authorization-header", pattern: /\bauthorization\s*[:=]\s*["']?(?:bearer|basic|token)\s+[A-Za-z0-9._~+\/=-]{12,}/gi },
  { rule: "cookie-header", pattern: /\b(?:set-)?cookie\s*:\s*[^\s;]{2,}=[^\s;]{16,}/gi },
  { rule: "url-credentials", pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@[^\s/]+/gi },
  {
    rule: "secret-assignment",
    pattern: /\b[\w.-]*(?:api[_-]?key|secret|token|passw(?:or)?d|passwd|pwd|credential|private[_-]?key)[\w.-]*\s*[:=]\s*["']?([A-Za-z0-9_+\/=.~-]{16,})/gi,
    accept: (match) => !PLACEHOLDER.test(match[0]) && entropy(match[1]) >= 3.2,
  },
];

/**
 * Likely-secret tripwire. Returns rule names and line numbers only: matched values are never returned or logged.
 * False positives: example keys, hashes, test fixtures. False negatives: custom or low-entropy secrets, secrets
 * split across lines, obfuscated or encoded values, and anything inside binary files. It is a safety net, not DLP.
 */
export function scanSecrets(text: string, limit = 20): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lineAt = (index: number) => text.slice(0, index).split("\n").length;
  for (const { rule, pattern, accept } of SECRET_RULES) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) && findings.length < limit) {
      if (accept && !accept(match)) continue;
      findings.push({ rule, line: lineAt(match.index) });
    }
  }
  return findings.sort((a, b) => a.line - b.line);
}

export function describeFindings(findings: SecretFinding[]): string {
  return findings.slice(0, 5).map((f) => `${f.rule} (line ${f.line})`).join(", ");
}

export function assertNoSecrets(text: string, label = "content"): void {
  const findings = scanSecrets(text);
  if (findings.length) {
    throw blocked(`Possible credential in ${label}: ${describeFindings(findings)}. Nothing was sent or written.`, "Remove or rotate the credential. If this is a false positive (an example key or a test fixture), change it so it no longer looks like a real secret.");
  }
}

/** Redacts credential-like substrings and signed-URL parameters for logs and captured traces. */
export function redactText(text: string): string {
  let result = text;
  for (const { pattern } of SECRET_RULES) { pattern.lastIndex = 0; result = result.replace(pattern, "[REDACTED]"); }
  result = result.replace(/([?&#](?:token|access_token|id_token|refresh_token|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|key|api_key|apikey|code|auth|password|secret|se|sv|sp|skoid|sktid)=)[^&#\s"')]+/gi, "$1[REDACTED]");
  result = result.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@");
  return result;
}

/** Reduces a URL to origin + path (no query, fragment or credentials). */
export function safeUrl(value: string): string {
  try { const url = new URL(value); return `${url.origin}${url.pathname}`; } catch { return "[invalid-url]"; }
}

// ------------------------------------------------------------------ provider URLs

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK.has(hostname.toLowerCase());
}

/** Exact-origin allow list: https only (http only for loopback test sites), no URL credentials, no lookalike hosts. */
export function assertAllowedUrl(value: string, allowedOrigins: string[], stage: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new AiMorseError("INVALID_INPUT", `Invalid URL (${stage}).`); }
  const secure = url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
  if (url.username || url.password || !secure || !allowedOrigins.some((origin) => new URL(origin).origin === url.origin)) {
    throw blocked(`Unexpected origin ${url.origin} (${stage}). Expected one of: ${allowedOrigins.map((o) => new URL(o).origin).join(", ")}.`, "AiMoRSE only navigates, types and uploads on the exact provider origin, without URL credentials or HTTP downgrades.");
  }
  return url;
}

export function validateConversationUrl(value: string, allowed: string[]): void {
  assertAllowedUrl(value, allowed, "conversation URL");
}

// ------------------------------------------------------------------ image inspection

export interface ImageInfo {
  mime: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  width: number;
  height: number;
  /** Embedded metadata kinds found (EXIF/XMP/IPTC/text chunks). Never includes values. */
  metadata: string[];
}

export function inspectImage(bytes: Buffer): ImageInfo | null {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    const metadata: string[] = [];
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset);
      const type = bytes.toString("latin1", offset + 4, offset + 8);
      if (["tEXt", "zTXt", "iTXt"].includes(type)) metadata.push("text-chunk");
      if (type === "eXIf") metadata.push("exif");
      if (type === "tIME") metadata.push("timestamp");
      offset += 12 + length;
    }
    return { mime: "image/png", width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), metadata: [...new Set(metadata)] };
  }
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const metadata: string[] = [];
    let offset = 2;
    let size: { width: number; height: number } | undefined;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) { offset++; continue; }
      const marker = bytes[offset + 1];
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xff) { offset += marker === 0xff ? 1 : 2; continue; }
      if (marker === 0xd9) break;
      const length = bytes.readUInt16BE(offset + 2);
      const body = bytes.subarray(offset + 4, offset + 2 + length);
      if (marker === 0xe1 && body.toString("latin1", 0, 6) === "Exif\0\0") metadata.push("exif");
      if (marker === 0xe1 && body.toString("latin1", 0, 28).startsWith("http://ns.adobe.com/xap")) metadata.push("xmp");
      if (marker === 0xed) metadata.push("iptc");
      if (marker === 0xfe) metadata.push("comment");
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && body.length >= 5) {
        size = { height: body.readUInt16BE(1), width: body.readUInt16BE(3) };
      }
      if (marker === 0xda) break;
      offset += 2 + length;
    }
    return size ? { mime: "image/jpeg", ...size, metadata: [...new Set(metadata)] } : null;
  }
  if (bytes.length >= 10 && ["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6))) {
    return { mime: "image/gif", width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8), metadata: [] };
  }
  if (bytes.length >= 30 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") {
    const metadata: string[] = [];
    let width = 0, height = 0;
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const type = bytes.toString("latin1", offset, offset + 4);
      const length = bytes.readUInt32LE(offset + 4);
      const body = offset + 8;
      if (type === "VP8X" && body + 10 <= bytes.length) {
        width = 1 + bytes.readUIntLE(body + 4, 3); height = 1 + bytes.readUIntLE(body + 7, 3);
      } else if (type === "VP8 " && body + 10 <= bytes.length && !width) {
        width = bytes.readUInt16LE(body + 6) & 0x3fff; height = bytes.readUInt16LE(body + 8) & 0x3fff;
      } else if (type === "VP8L" && body + 5 <= bytes.length && !width) {
        const bits = bytes.readUInt32LE(body + 1);
        width = (bits & 0x3fff) + 1; height = ((bits >> 14) & 0x3fff) + 1;
      } else if (type === "EXIF") metadata.push("exif");
      else if (type === "XMP ") metadata.push("xmp");
      offset = body + length + (length % 2);
    }
    return width && height ? { mime: "image/webp", width, height, metadata } : null;
  }
  return null;
}

/** Lossless removal of EXIF/XMP/IPTC/comment/text metadata from JPEG and PNG. WebP/GIF are returned unchanged. */
export function stripImageMetadata(bytes: Buffer): { bytes: Buffer; removed: string[] } {
  const info = inspectImage(bytes);
  if (!info || !info.metadata.length) return { bytes, removed: [] };
  const parts: Buffer[] = [];
  if (info.mime === "image/png") {
    parts.push(bytes.subarray(0, 8));
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset);
      const type = bytes.toString("latin1", offset + 4, offset + 8);
      if (!["tEXt", "zTXt", "iTXt", "eXIf", "tIME"].includes(type)) parts.push(bytes.subarray(offset, offset + 12 + length));
      offset += 12 + length;
    }
    return { bytes: Buffer.concat(parts), removed: info.metadata };
  }
  if (info.mime === "image/jpeg") {
    parts.push(bytes.subarray(0, 2));
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1];
      if (marker === 0xda) { parts.push(bytes.subarray(offset)); offset = bytes.length; break; }
      const length = bytes.readUInt16BE(offset + 2);
      const body = bytes.subarray(offset + 4, offset + 2 + length);
      const drop = (marker === 0xe1 && (body.toString("latin1", 0, 6) === "Exif\0\0" || body.toString("latin1", 0, 28).startsWith("http://ns.adobe.com/xap"))) || marker === 0xed || marker === 0xfe;
      if (!drop) parts.push(bytes.subarray(offset, offset + 2 + length));
      offset += 2 + length;
    }
    return { bytes: Buffer.concat(parts), removed: info.metadata };
  }
  return { bytes, removed: [] };
}

// ------------------------------------------------------------------ attachments

const TEXT_ATTACH = new Set([".txt", ".md", ".csv", ".json"]);
const IMAGE_ATTACH = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export interface PreparedAttachment {
  path: string;
  /** Path to upload: the original, or a metadata-stripped private copy. */
  uploadPath: string;
  sha256: string;
  bytes: number;
  kind: "image" | "pdf" | "text";
  metadataRemoved: string[];
}

/**
 * Validates one attachment or reference image with the shared policy: inside the project, not sensitive, not
 * ignored, size-limited before reading, real file type checked by magic bytes, secrets scanned in text files,
 * and image metadata (EXIF/GPS/XMP) stripped into a private copy. Binary files are never text-scanned.
 */
export function prepareAttachment(input: string, scope: Scope, baseDir: string): PreparedAttachment {
  const file = resolveInScope(input, scope, baseDir);
  const root = rootOf(scope, file)!;
  const relative = path.relative(root, file).split(path.sep).join("/");
  if (ignoredFiles(root, [relative]).has(relative)) throw blocked(`Ignored by .gitignore/.aimorseignore: ${relative}`);
  const ext = path.extname(file).toLowerCase();
  if (!TEXT_ATTACH.has(ext) && !IMAGE_ATTACH.has(ext) && ext !== ".pdf") throw blocked(`Attachment type ${ext || "(none)"} is not allowed. Allowed: images, PDF, txt, md, csv, json.`);
  const read = readFileBounded(file, MAX_ATTACHMENT_BYTES);
  if (IMAGE_ATTACH.has(ext)) {
    const info = inspectImage(read.buffer);
    if (!info) throw blocked(`${relative} is not a valid image (content does not match its extension).`);
    const expected = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" }[ext];
    if (info.mime !== expected) throw blocked(`${relative}: extension ${ext} does not match the actual image type ${info.mime}.`);
    if (info.width * info.height > 100_000_000) throw blocked(`${relative}: image dimensions are too large.`);
    const stripped = stripImageMetadata(read.buffer);
    if (info.metadata.length && !stripped.removed.length) throw blocked(`${relative} contains embedded ${info.metadata.join("/")} metadata that cannot be removed losslessly for this format.`, "Re-export the image without metadata.");
    let uploadPath = file;
    if (stripped.removed.length) {
      uploadPath = path.join(paths.tmp, `${randomUUID()}${ext}`);
      fs.mkdirSync(paths.tmp, { recursive: true, mode: 0o700 });
      fs.writeFileSync(uploadPath, stripped.bytes, { mode: 0o600, flag: "wx" });
    }
    return { path: file, uploadPath, sha256: read.sha256, bytes: read.size, kind: "image", metadataRemoved: stripped.removed };
  }
  if (ext === ".pdf") {
    if (read.buffer.subarray(0, 5).toString("latin1") !== "%PDF-") throw blocked(`${relative} is not a valid PDF.`);
    return { path: file, uploadPath: file, sha256: read.sha256, bytes: read.size, kind: "pdf", metadataRemoved: [] };
  }
  if (read.buffer.includes(0)) throw blocked(`${relative} looks binary but has a text extension.`);
  assertNoSecrets(read.buffer.toString("utf8"), relative);
  return { path: file, uploadPath: file, sha256: read.sha256, bytes: read.size, kind: "text", metadataRemoved: [] };
}

// ------------------------------------------------------------------ output files

export interface OutputOptions {
  overwrite?: boolean;
  extensions?: string[];
}

/**
 * Publishes a file inside the project without following symlinks or racing an existing file:
 * every existing directory component must be a real directory, the temp file is created exclusively in the target
 * directory, and publication is atomic (hard-link for no-overwrite, rename for overwrite).
 */
export function writeOutputFile(scope: Scope, input: string, baseDir: string, data: Buffer | string, options: OutputOptions = {}): string {
  const target = resolveInScope(input, scope, baseDir, { allowMissing: true });
  const ext = path.extname(target).toLowerCase();
  if (options.extensions && !options.extensions.includes(ext)) throw blocked(`Output must end with ${options.extensions.join(", ")}.`);
  const root = rootOf(scope, target)!;
  const dir = path.dirname(target);
  // Create missing directories one by one, refusing symlinks anywhere below the root.
  const relativeDir = path.relative(root, dir);
  let current = root;
  for (const part of relativeDir.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat: fs.Stats | undefined;
    try { stat = fs.lstatSync(current); } catch { /* missing */ }
    if (!stat) fs.mkdirSync(current, { mode: 0o755 });
    else if (stat.isSymbolicLink() || !stat.isDirectory()) throw blocked(`Output directory component is a symlink or not a directory: ${part}`);
  }
  let existing: fs.Stats | undefined;
  try { existing = fs.lstatSync(target); } catch { /* new file */ }
  if (existing?.isSymbolicLink()) throw blocked("Output path is a symlink; refusing to write through it.");
  if (existing && !existing.isFile()) throw blocked("Output path exists and is not a regular file.");
  if (existing && !options.overwrite) throw new AiMorseError("FILE_EXISTS", `A file already exists at ${relativeTo(scope, target)}.`);
  const temp = path.join(dir, `.${path.basename(target)}.${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, "wx", 0o644);
  try {
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // Re-validate right before publishing: the directory must still resolve inside the root.
    const parentNow = fs.realpathSync(dir);
    if (parentNow !== fs.realpathSync(path.dirname(temp)) || !rootOf(scope, parentNow)) throw blocked("Output directory changed during write.");
    if (options.overwrite) fs.renameSync(temp, target);
    else {
      try { fs.linkSync(temp, target); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new AiMorseError("FILE_EXISTS", `A file already exists at ${relativeTo(scope, target)}.`);
        fs.renameSync(temp, target); // filesystems without hard links: best effort, existence was checked above
      }
    }
  } finally { fs.rmSync(temp, { force: true }); }
  return target;
}
