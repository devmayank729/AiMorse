import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setup } from "./helpers.mjs";

let t;
before(async () => { t = await setup(); t.addReady("chatgpt"); t.addReady("gemini"); });
after(async () => { await t?.cleanup(); });

test("default policy: browser automation is refused in the default mode, before any browser starts", async () => {
  const fresh = await setup({ mode: "manual_handoff" });
  const r = await fresh.run(["ask", "-p", "chatgpt", "--json", "hello"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + r.stderr, /manual_handoff|experimental/i);
  assert.equal(fs.existsSync(path.join(fresh.home, "browser-profile")), false, "no browser profile created");
  await fresh.cleanup();
});

test("ask (ChatGPT adapter): multi-line prompt, Markdown fidelity, conversation url", async () => {
  const r = await t.run(["ask", "-p", "chatgpt", "--json", "-"], { stdin: "Line one\nLine two\n    indented line" });
  assert.equal(r.code, 0, r.stderr);
  const result = t.json(r);
  const a = result.answer;
  assert.ok(a.includes("Received **35** chars in 3 lines"), a);
  assert.ok(a.includes("```python\ndef add(a, b):\n    return a + b\n\n\nprint(add(1, 2))\n```"), a);
  assert.ok(a.includes("| Name | Value |") && a.includes("beta \\| gamma"), a);
  assert.ok(a.includes("- Point one") && a.includes("  - Nested point"), a);
  assert.ok(a.includes("[the docs](https://example.com/docs)"), a);
  assert.ok(!a.includes("Copy"));
  assert.match(result.conversationUrl, /\/chatgpt\/c\//);
  t.conversationUrl = result.conversationUrl;
});

test("browser profile persists between CLI calls and the debugging port is discovered, not assumed", async () => {
  const profile = path.join(t.home, "browser-profile");
  const portFile = path.join(profile, "DevToolsActivePort");
  assert.ok(fs.existsSync(portFile));
  const port = Number(fs.readFileSync(portFile, "utf8").split("\n")[0]);
  assert.ok((await fetch(`http://127.0.0.1:${port}/json/version`)).ok);
  // A stale marker pointing at a dead port must be ignored and replaced on the next call.
  const r1 = await t.run(["stop"]);
  assert.equal(r1.code, 0, r1.stderr);
  fs.writeFileSync(portFile, "1\n/devtools/browser/stale\n");
  const r2 = await t.run(["ask", "-p", "chatgpt", "--json", "after stale marker"]);
  assert.equal(r2.code, 0, r2.stderr);
  assert.match(t.json(r2).answer, /Received/);
});

test("ask --continue keeps the conversation", async () => {
  const r = await t.run(["ask", "-c", t.conversationUrl, "--json", "Follow-up question"]);
  assert.equal(r.code, 0, r.stderr);
  const result = t.json(r);
  assert.equal(result.provider, "chatgpt");
  assert.match(result.answer, /Previous messages in this chat: 1/);
});

test("sharing project files needs explicit --share; sensitive files are never sent", async () => {
  fs.writeFileSync(path.join(t.project, "sample.ts"), "export const hi = (n: string) => `hi ${n}`;\n");
  fs.writeFileSync(path.join(t.project, ".env"), "TOKEN=abcdefghijklmnop1234567890\n");
  const refused = await t.run(["ask", "-p", "gemini", "--json", "-f", "sample.ts", "Review this"]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stdout + refused.stderr, /leaves your computer|--share/);
  const sensitive = await t.run(["ask", "-p", "gemini", "--json", "--share", "-f", ".env", "Review this"]);
  assert.notEqual(sensitive.code, 0);
  assert.match(sensitive.stdout + sensitive.stderr, /Sensitive path/);
  const ok = await t.run(["ask", "-p", "gemini", "--json", "--share", "-f", "sample.ts", "Review this"]);
  assert.equal(ok.code, 0, ok.stderr);
  const result = t.json(ok);
  assert.equal(result.includedFiles.length, 1);
  assert.ok(Number(result.answer.match(/Received \*\*(\d+)\*\*/)[1]) > 80);
});

test("council runs providers in parallel with no fallback to other accounts", async () => {
  const r = await t.run(["council", "-p", "chatgpt,gemini", "--json", "Which is better?"]);
  assert.equal(r.code, 0, r.stderr);
  const entries = t.json(r);
  assert.equal(entries.length, 2);
  assert.ok(entries.every((e) => e.ok), r.stdout);
});

test("image: exact size JPEG; refuses to overwrite; output outside the project is rejected", async () => {
  const out = path.join(t.project, "img", "hero.jpg");
  const r = await t.run(["image", "-p", "chatgpt", "--json", "a red cube", "-o", "img/hero.jpg", "--size", "640x360"]);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const buf = fs.readFileSync(out);
  assert.deepEqual([buf[0], buf[1]], [0xff, 0xd8]);
  let w = 0, h = 0; for (let o = 2; o < buf.length;) { const m = buf[o + 1]; const len = buf.readUInt16BE(o + 2); if (m >= 0xc0 && m <= 0xc3) { h = buf.readUInt16BE(o + 5); w = buf.readUInt16BE(o + 7); break; } o += 2 + len; }
  assert.deepEqual([w, h], [640, 360]);
  const again = await t.run(["image", "-p", "chatgpt", "--json", "a red cube", "-o", "img/hero.jpg", "--size", "640x360"]);
  assert.notEqual(again.code, 0);
  const outside = await t.run(["image", "-p", "chatgpt", "--json", "x", "-o", "../escape.jpg"]);
  assert.notEqual(outside.code, 0);
  assert.equal(fs.existsSync(path.join(t.project, "..", "escape.jpg")), false);
});

test("rate limit: banner → persisted cooldown; nothing is sent again; no fallback to another provider or account", async () => {
  const limited = t.addReady("limited");
  const r = await t.run(["image", "-p", "limited", "--json", "a cube", "-o", "img/limited.png", "--size", "256x256"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + r.stderr, /RATE_LIMITED/);
  const stored = t.use().getAccount(limited.id);
  assert.equal(stored.status, "limited");
  assert.ok(Date.parse(stored.limitedUntil) > Date.now(), "cooldown persisted");
  assert.equal(fs.existsSync(path.join(t.project, "img", "limited.png")), false);
  // A second client/process is refused during the cooldown before any browser work, and chatgpt is not used instead.
  const again = await t.run(["image", "-p", "limited", "--json", "a cube", "-o", "img/limited2.png"]);
  assert.notEqual(again.code, 0);
  assert.match(again.stdout + again.stderr, /RATE_LIMITED|cooling|cooldown/i);
  assert.equal(fs.existsSync(path.join(t.project, "img", "limited2.png")), false);
});

test("signed-out site → NEEDS_AUTH (exit 3) with resume instructions, no login window loop", async () => {
  t.addReady("loggedout");
  const r = await t.run(["ask", "-p", "loggedout", "--json", "hi"]);
  assert.equal(r.code, 3, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /NEEDS_AUTH/);
  assert.match(r.stdout + r.stderr, /aimorse (login|accounts login)/);
  assert.notEqual(t.use().getAccount("loggedout-1").status, "ready", "status is no longer ready");
});

test("CAPTCHA page → NEEDS_HUMAN (exit 5), never solved or bypassed", async () => {
  t.addReady("captcha");
  const r = await t.run(["ask", "-p", "captcha", "--json", "hi"]);
  assert.equal(r.code, 5, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /NEEDS_HUMAN/);
});

test("possible send: a timeout after the message was accepted is never retried or duplicated; resolve reopens it", async () => {
  const slow = ["ask", "-p", "gemini", "--json", "-t", "8", "MOCK_NO_REPLY please"];
  const first = await t.run(slow);
  assert.notEqual(first.code, 0);
  const subs = await t.run(["submissions"]);
  assert.match(subs.stdout + subs.stderr, /possibly_submitted|may have/i);
  const second = await t.run(slow);
  assert.notEqual(second.code, 0);
  assert.match(second.stdout + second.stderr, /may already have been accepted|not sent again/);
  // And no second message was typed into the conversation: only one record exists for the request.
  const records = fs.readdirSync(path.join(t.home, "submissions")).filter((n) => n.endsWith(".json")).map((n) => JSON.parse(fs.readFileSync(path.join(t.home, "submissions", n), "utf8")));
  const possible = records.filter((r) => r.state === "possibly_submitted" && r.provider === "gemini");
  assert.equal(possible.length, 1, "exactly one unresolved possible submission, no duplicate record");
  const id = possible[0].id;
  const resolved = await t.run(["submissions", "resolve", id, "--not-sent"]);
  assert.equal(resolved.code, 0, resolved.stderr + resolved.stdout);
});

test("MCP server: initialises without a browser or login, structured readiness, correct annotations, stdout is protocol-only", async () => {
  const fresh = await (await import("./helpers.mjs")).setup({ mode: "manual_handoff" });
  const started = Date.now();
  const client = await fresh.mcp();
  assert.ok(Date.now() - started < 8000, "fast init");
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((x) => [x.name, x]));
  for (const name of ["readiness", "prepare_handoff", "import_handoff", "ask_ai", "generate_image", "evidence_ledger", "reproduce_bug", "design_capture", "design_export", "local_model_check"]) assert.ok(byName[name], `tool ${name}`);
  assert.equal(byName.readiness.annotations.readOnlyHint, true);
  assert.equal(byName.ask_ai.annotations.openWorldHint, true, "browser tools are open-world");
  assert.equal(byName.prepare_handoff.annotations.openWorldHint, false, "handoff transmits nothing");
  assert.equal(byName.prepare_handoff.annotations.readOnlyHint, false, "handoff writes local files");
  const ready = await client.callTool({ name: "readiness", arguments: {} });
  const text = JSON.stringify(ready);
  assert.match(text, /manual_handoff/);
  assert.equal(fs.existsSync(path.join(fresh.home, "browser-profile")), false, "no browser was started");
  fs.writeFileSync(path.join(fresh.project, "a.js"), "export const a = 1;\n");
  const handoff = await client.callTool({ name: "prepare_handoff", arguments: { prompt: "Review", files: ["a.js"] } });
  assert.ok(!handoff.isError, JSON.stringify(handoff).slice(0, 400));
  const refused = await client.callTool({ name: "ask_ai", arguments: { prompt: "hi" } });
  assert.equal(refused.isError, true);
  await client.close();
  await fresh.cleanup();
});

test("no TTY: login refuses to open windows and says what to do; setup never launches a browser unattended", async () => {
  const r = await t.run(["login", "chatgpt"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + r.stderr, /interactive|terminal|attended|TTY/i);
});

test("install: browser mode needs attended sign-in first (nothing written when unattended); manual mode installs and uninstalls cleanly in a temp HOME", async () => {
  const fakeHome = path.join(t.work, "fakehome");
  fs.mkdirSync(path.join(fakeHome, ".cursor"), { recursive: true });
  const cfg = path.join(fakeHome, ".cursor", "mcp.json");
  const original = JSON.stringify({ mcpServers: { other: { command: "x" } }, keep: true });
  fs.writeFileSync(cfg, original);
  const env = { HOME: fakeHome, USERPROFILE: fakeHome };
  const refused = await t.run(["install", "cursor"], { env });
  assert.equal(refused.code, 3, refused.stdout + refused.stderr);
  assert.equal(fs.readFileSync(cfg, "utf8"), original, "incomplete sign-in must not write integration config");

  const manualHome = path.join(t.work, "manual-home");
  fs.mkdirSync(manualHome, { recursive: true });
  const manual = { ...env, AIMORSE_HOME: manualHome };
  const inst = await t.run(["install", "cursor"], { env: manual });
  assert.equal(inst.code, 0, inst.stdout + inst.stderr);
  const after = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.ok(after.mcpServers.other && after.keep === true && after.mcpServers.aimorse, JSON.stringify(after));
  const un = await t.run(["uninstall", "cursor"], { env: manual });
  assert.equal(un.code, 0, un.stdout + un.stderr);
  const final = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.ok(final.mcpServers.other && !final.mcpServers.aimorse && final.keep === true);
});

test("redirect to a different origin is blocked after navigation; nothing is typed or sent", async () => {
  const cfgFile = path.join(t.home, "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  cfg.providers.redir = { extends: "chatgpt", name: "Redir", homepage: `${t.base}/redir`, newChatUrl: `${t.base}/redir` };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  t.addReady("redir");
  const before = fs.existsSync(path.join(t.home, "submissions")) ? fs.readdirSync(path.join(t.home, "submissions")).length : 0;
  const r = await t.run(["ask", "-p", "redir", "--json", "-t", "20", "secret prompt text"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + r.stderr, /origin|redirect|not an allowed|localhost/i);
  const after = fs.existsSync(path.join(t.home, "submissions")) ? fs.readdirSync(path.join(t.home, "submissions")).length : 0;
  const open = fs.readdirSync(path.join(t.home, "submissions")).map((n) => JSON.parse(fs.readFileSync(path.join(t.home, "submissions", n), "utf8"))).filter((x) => x.provider === "redir" && x.state === "possibly_submitted");
  assert.equal(open.length, 0, "no possible submission: the prompt was never typed on the foreign origin");
  assert.ok(after >= before);
});

test("reference image upload (file input and native chooser) and resumable batch in IMAGE-PROMPTS.md format", async () => {
  const { makePng } = await import("../mock-site/server.mjs");
  fs.writeFileSync(path.join(t.project, "ref.png"), makePng(1024, 768));
  for (const provider of ["chatgpt", "gemini"]) {
    const r = await t.run(["image", "use the reference", "-o", `site/ref-${provider}.png`, "-r", "ref.png", "-p", provider, "--json", "--share"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(t.json(r).sourceWidth, 1024, `${provider}: attachment not received by the site`);
  }
  fs.copyFileSync(path.join(t.project, "ref.png"), path.join(t.project, "sample-building.png"));
  fs.writeFileSync(path.join(t.project, "IMAGE-PROMPTS.md"), [
    "# Prompts", "### 1. hero", "- **Save as:** `images/hero.jpg`", "- **Size:** 1536x1024", "```text", "A wide hero shot of a modern office.", "```",
    "### 2. card", "- **Save as:** `images/card.png`", "- **Size:** 1024×1024", "```text", "A square product card.", "```",
    "### 3. building-edit", "- **Save as:** `images/building.jpg`", "- **Size:** 1536x1024", "```text", "Attach sample-building.png. Same building at night.", "```",
  ].join("\n"));
  const first = await t.run(["batch", "IMAGE-PROMPTS.md", "-p", "chatgpt", "--json", "--share"], { timeoutMs: 240_000 });
  assert.equal(first.code, 0, first.stdout + first.stderr.slice(-1500));
  assert.equal(t.json(first).generated, 3);
  const again = await t.run(["batch", "IMAGE-PROMPTS.md", "-p", "chatgpt", "--json", "--share"]);
  assert.equal(t.json(again).skipped, 3, "resume skips completed items instead of re-sending");
});

test("stop closes the browser but keeps the saved session profile", async () => {
  const r = await t.run(["stop"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(t.home, "browser-profile")), "profile retained");
});

test("limit wording inside ordinary assistant prose is NOT a trusted signal: no cooldown is recorded", async () => {
  const cfgFile = path.join(t.home, "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  cfg.providers.prose = { extends: "chatgpt", name: "Prose", newChatUrl: `${t.base}/chatgpt?proseLimit=1` };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  const prose = t.addReady("prose");
  const r = await t.run(["ask", "-p", "prose", "--json", "-t", "20", "Create an image of a cube"]);
  assert.doesNotMatch(r.stdout + r.stderr, /RATE_LIMITED/);
  const stored = t.use().getAccount(prose.id);
  assert.notEqual(stored.status, "limited");
  assert.equal(stored.limitedUntil, undefined);
});
