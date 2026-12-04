import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_NAME } from "../core/constants.js";
import { isPlainObject, parseJsonc } from "../core/util.js";

export interface ServerEntry {
  command: string;
  args: string[];
}

export type Scope = "user" | "project";

export interface InstallResult {
  client: string;
  ok: boolean;
  action: "installed" | "updated" | "removed" | "unchanged" | "manual" | "not-found";
  path?: string;
  message: string;
}

export interface ClientTarget {
  id: string;
  name: string;
  detect(): boolean;
  apply(entry: ServerEntry | null, scope: Scope, cwd: string, dryRun: boolean): InstallResult;
}

const home = os.homedir();
const TOOL_TIMEOUT_SEC = 900;

export function which(command: string): string | null {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const extensions = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, command + ext.toLowerCase());
      const upper = path.join(dir, command + ext);
      for (const file of [candidate, upper]) {
        try {
          if (fs.statSync(file).isFile()) return file;
        } catch {
          /* keep looking */
        }
      }
    }
  }
  return null;
}

/** How agents should launch the MCP server: absolute paths for a global install, npx otherwise. */
export function serverEntry(forceNpx = false): ServerEntry {
  let script = process.argv[1] ?? "";
  try {
    script = fs.realpathSync(script);
  } catch {
    try {
      script = fileURLToPath(import.meta.url);
    } catch {
      script = "";
    }
  }
  const ephemeral = forceNpx || !script || /[\\/]_npx[\\/]/.test(script) || /[\\/]\.npm[\\/]/.test(script);
  if (ephemeral) {
    return process.platform === "win32"
      ? { command: "cmd", args: ["/c", "npx", "-y", CLI_NAME, "mcp"] }
      : { command: "npx", args: ["-y", CLI_NAME, "mcp"] };
  }
  return { command: process.execPath, args: [script, "mcp"] };
}

function backup(file: string) {
  const target = `${file}.${CLI_NAME}-backup`;
  if (fs.existsSync(file) && !fs.existsSync(target)) fs.copyFileSync(file, target);
}

function upsertJson(
  client: string,
  file: string,
  keyPath: string[],
  value: Record<string, unknown> | null,
  dryRun: boolean,
): InstallResult {
  let root: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      const parsed = parseJsonc<unknown>(fs.readFileSync(file, "utf8") || "{}");
      if (isPlainObject(parsed)) root = parsed;
    } catch (error) {
      return { client, ok: false, action: "manual", path: file, message: `Could not parse ${file}: ${(error as Error).message}` };
    }
  }
  let node = root;
  for (const key of keyPath) {
    if (!isPlainObject(node[key])) node[key] = {};
    node = node[key] as Record<string, unknown>;
  }
  const existed = CLI_NAME in node;
  if (value === null) {
    if (!existed) return { client, ok: true, action: "unchanged", path: file, message: "not installed" };
    delete node[CLI_NAME];
  } else {
    if (existed && JSON.stringify(node[CLI_NAME]) === JSON.stringify(value)) {
      return { client, ok: true, action: "unchanged", path: file, message: "already up to date" };
    }
    node[CLI_NAME] = value;
  }
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    backup(file);
    fs.writeFileSync(file, JSON.stringify(root, null, 2) + "\n");
  }
  const action = value === null ? "removed" : existed ? "updated" : "installed";
  return { client, ok: true, action, path: file, message: `${action} in ${file}` };
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function upsertCodexToml(file: string, entry: ServerEntry | null, dryRun: boolean): InstallResult {
  const client = "Codex";
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const lines = text.split(/\r?\n/);
  const header = new RegExp(`^\\s*\\[\\s*mcp_servers\\.(?:${CLI_NAME}|"${CLI_NAME}")(?:\\.[^\\]]+)?\\s*\\]\\s*$`);
  const kept: string[] = [];
  let skipping = false;
  let existed = false;
  for (const line of lines) {
    if (header.test(line)) {
      skipping = true;
      existed = true;
      continue;
    }
    if (skipping && /^\s*\[/.test(line)) skipping = false;
    if (!skipping) kept.push(line);
  }
  while (kept.length && kept[kept.length - 1].trim() === "") kept.pop();
  if (!entry && !existed) return { client, ok: true, action: "unchanged", path: file, message: "not installed" };
  if (entry) {
    if (kept.length) kept.push("");
    kept.push(
      `[mcp_servers.${CLI_NAME}]`,
      `command = ${tomlString(entry.command)}`,
      `args = [${entry.args.map(tomlString).join(", ")}]`,
      "startup_timeout_sec = 60",
      `tool_timeout_sec = ${TOOL_TIMEOUT_SEC}`,
    );
  }
  const next = kept.join("\n") + "\n";
  if (next === text) return { client, ok: true, action: "unchanged", path: file, message: "already up to date" };
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    backup(file);
    fs.writeFileSync(file, next);
  }
  const action = !entry ? "removed" : existed ? "updated" : "installed";
  return { client, ok: true, action, path: file, message: `${action} in ${file}` };
}

function stdioJson(entry: ServerEntry, extra: Record<string, unknown> = {}) {
  return { command: entry.command, args: entry.args, ...extra };
}

function claudeDesktopConfig(): string {
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  if (process.platform === "win32") return path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
  return path.join(home, ".config", "Claude", "claude_desktop_config.json");
}

function codexHome(): string {
  return process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(home, ".codex");
}

function runCli(command: string, args: string[]): { ok: boolean; output: string } {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  return { ok: result.status === 0, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() || String(result.error ?? "") };
}

export const CLIENTS: ClientTarget[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    detect: () => Boolean(which("claude")) || fs.existsSync(path.join(home, ".claude.json")) || fs.existsSync(path.join(home, ".claude")),
    apply(entry, scope, cwd, dryRun) {
      if (scope === "project") {
        const file = path.join(cwd, ".mcp.json");
        return upsertJson(this.name, file, ["mcpServers"], entry && stdioJson(entry, { type: "stdio", timeout: TOOL_TIMEOUT_SEC * 1000 }), dryRun);
      }
      const json = entry ? JSON.stringify({ type: "stdio", ...stdioJson(entry) }) : "";
      const manual = entry
        ? `claude mcp add-json ${CLI_NAME} '${json}' --scope user`
        : `claude mcp remove ${CLI_NAME} --scope user`;
      const cli = which("claude");
      if (!cli || dryRun) {
        return { client: this.name, ok: !cli ? false : true, action: "manual", message: dryRun ? `would run: ${manual}` : `Claude Code CLI not found on PATH. Run: ${manual}` };
      }
      runCli(cli, ["mcp", "remove", CLI_NAME, "--scope", "user"]);
      if (!entry) return { client: this.name, ok: true, action: "removed", message: "removed (user scope)" };
      const added = runCli(cli, ["mcp", "add-json", CLI_NAME, json, "--scope", "user"]);
      if (!added.ok) return { client: this.name, ok: false, action: "manual", message: `${added.output}\nRun manually: ${manual}` };
      return {
        client: this.name,
        ok: true,
        action: "installed",
        message: "installed (user scope). Tip: start Claude Code with MCP_TOOL_TIMEOUT=900000 for very long image batches.",
      };
    },
  },
  {
    id: "cursor",
    name: "Cursor",
    detect: () => fs.existsSync(path.join(home, ".cursor")),
    apply(entry, scope, cwd, dryRun) {
      const file = scope === "project" ? path.join(cwd, ".cursor", "mcp.json") : path.join(home, ".cursor", "mcp.json");
      return upsertJson(this.name, file, ["mcpServers"], entry && stdioJson(entry), dryRun);
    },
  },
  {
    id: "codex",
    name: "Codex",
    detect: () => Boolean(which("codex")) || fs.existsSync(codexHome()),
    apply(entry, scope, cwd, dryRun) {
      const file = scope === "project" ? path.join(cwd, ".codex", "config.toml") : path.join(codexHome(), "config.toml");
      return upsertCodexToml(file, entry, dryRun);
    },
  },
  {
    id: "antigravity",
    name: "Antigravity",
    detect: () =>
      fs.existsSync(path.join(home, ".gemini", "antigravity")) ||
      fs.existsSync(path.join(home, ".gemini", "config")) ||
      Boolean(which("antigravity")),
    apply(entry, scope, cwd, dryRun) {
      const file =
        scope === "project" ? path.join(cwd, ".agents", "mcp_config.json") : path.join(home, ".gemini", "config", "mcp_config.json");
      return upsertJson(this.name, file, ["mcpServers"], entry && stdioJson(entry, { timeoutSeconds: TOOL_TIMEOUT_SEC }), dryRun);
    },
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    detect: () => Boolean(which("gemini")) || fs.existsSync(path.join(home, ".gemini", "settings.json")),
    apply(entry, scope, cwd, dryRun) {
      const file = scope === "project" ? path.join(cwd, ".gemini", "settings.json") : path.join(home, ".gemini", "settings.json");
      return upsertJson(this.name, file, ["mcpServers"], entry && stdioJson(entry, { timeout: TOOL_TIMEOUT_SEC * 1000 }), dryRun);
    },
  },
  {
    id: "vscode",
    name: "VS Code (Copilot)",
    detect: () => Boolean(which("code")),
    apply(entry, scope, cwd, dryRun) {
      if (scope === "project") {
        const file = path.join(cwd, ".vscode", "mcp.json");
        return upsertJson(this.name, file, ["servers"], entry && stdioJson(entry, { type: "stdio" }), dryRun);
      }
      const json = entry ? JSON.stringify({ name: CLI_NAME, type: "stdio", ...stdioJson(entry) }) : "";
      const manual = entry ? `code --add-mcp '${json}'` : "Remove aimorse from MCP: List Servers in VS Code.";
      const cli = which("code");
      if (!entry || !cli || dryRun || process.platform === "win32") {
        return { client: this.name, ok: Boolean(entry && cli), action: "manual", message: `Run: ${manual}` };
      }
      const added = runCli(cli, ["--add-mcp", json]);
      return added.ok
        ? { client: this.name, ok: true, action: "installed", message: "installed (user profile)" }
        : { client: this.name, ok: false, action: "manual", message: `${added.output}\nRun manually: ${manual}` };
    },
  },
  {
    id: "windsurf",
    name: "Windsurf",
    detect: () => fs.existsSync(path.join(home, ".codeium", "windsurf")),
    apply(entry, _scope, _cwd, dryRun) {
      const file = path.join(home, ".codeium", "windsurf", "mcp_config.json");
      return upsertJson(this.name, file, ["mcpServers"], entry && stdioJson(entry), dryRun);
    },
  },
  {
    id: "claude-desktop",
    name: "Claude Desktop",
    detect: () => fs.existsSync(path.dirname(claudeDesktopConfig())),
    apply(entry, _scope, _cwd, dryRun) {
      return upsertJson(this.name, claudeDesktopConfig(), ["mcpServers"], entry && stdioJson(entry), dryRun);
    },
  },
];

export function genericConfigSnippet(entry: ServerEntry): string {
  return JSON.stringify({ mcpServers: { [CLI_NAME]: stdioJson(entry) } }, null, 2);
}
