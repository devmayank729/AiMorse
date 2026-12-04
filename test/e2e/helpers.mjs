import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { root, mod } from "../helpers/env.mjs";
import { startMockServer } from "../mock-site/server.mjs";

export const cli = path.join(root, "dist", "cli.js");

export async function setup(configOverrides = {}) {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimorse-e2e-")));
  const home = path.join(work, "home");
  const project = path.join(work, "project");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(project, { recursive: true });
  const server = await startMockServer(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const config = {
    mode: "experimental_browser",
    defaults: { textProvider: "chatgpt", council: ["chatgpt", "gemini"], imageProviders: ["chatgpt", "gemini"], humanWaitSec: 3, textTimeoutSec: 60, imageTimeoutSec: 60 },
    pacing: { minGapMs: 100, batchCooldownSec: [0.1, 0.2] },
    notify: false,
    providers: {
      chatgpt: { homepage: `${base}/chatgpt`, newChatUrl: `${base}/chatgpt` },
      gemini: { homepage: `${base}/gemini`, newChatUrl: `${base}/gemini` },
      limited: { extends: "chatgpt", name: "Limited", newChatUrl: `${base}/chatgpt?forceLimit=1` },
      loggedout: { extends: "chatgpt", name: "LoggedOut", newChatUrl: `${base}/chatgpt?mode=loggedout` },
      captcha: { name: "Captcha", newChatUrl: `${base}/challenge` },
    },
    ...configOverrides,
  };
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(config, null, 2));
  const env = { ...process.env, AIMORSE_HOME: home, AIMORSE_HEADLESS: "1", NO_COLOR: "1", NODE_TEST_CONTEXT: "" };
  process.env.AIMORSE_HOME = home;
  const accounts = await mod("accounts");
  const addReady = (provider, tier = "free") => { process.env.AIMORSE_HOME = home; const a = accounts.addAccount(provider, tier); accounts.markReady(a.id); return a; };

  const run = (args, options = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env: { ...env, ...(options.env ?? {}) }, cwd: options.cwd ?? project, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d)); child.stderr.on("data", (d) => (stderr += d));
    child.stdin.end(options.stdin ?? "");
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 120_000);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
  const json = (r) => { try { return JSON.parse(r.stdout); } catch { throw new Error(`stdout is not JSON (exit ${r.code}):\n${r.stdout.slice(0, 600)}\n${r.stderr.slice(-1500)}`); } };

  const mcp = async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env, cwd: project, stderr: "pipe" });
    const client = new Client({ name: "e2e", version: "0" });
    await client.connect(transport);
    return client;
  };

  const cleanup = async () => {
    await run(["stop"]).catch(() => undefined);
    server.close();
    await new Promise((r) => setTimeout(r, 500));
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  };
  const use = () => { process.env.AIMORSE_HOME = home; return accounts; };
  return { work, home, project, base, env, run, json, mcp, addReady, accounts, use, cleanup, server };
}
