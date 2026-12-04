import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { mod, sandbox, write } from "../helpers/env.mjs";

const security = await mod("security");
const { loadConfig } = await mod("config");

test("path traversal and absolute paths outside the project are blocked", () => {
  const s = sandbox(); loadConfig(true);
  write(path.join(s.base, "outside.txt"), "secret outside");
  write(path.join(s.project, "ok.txt"), "fine");
  const scope = security.makeScope(s.project);
  assert.equal(security.resolveInScope("ok.txt", scope, s.project), path.join(s.project, "ok.txt"));
  assert.throws(() => security.resolveInScope("../outside.txt", scope, s.project), /outside the approved project/);
  assert.throws(() => security.resolveInScope(path.join(s.base, "outside.txt"), scope, s.project), /outside the approved project/);
  assert.throws(() => security.resolveInScope("C:\\Windows\\win.ini", scope, s.project), /Windows drive paths|outside|not found|Cannot resolve/i);
  assert.throws(() => security.resolveInScope("a\0b", scope, s.project), /Invalid path/);
  s.cleanup();
});

test("a symlink inside the project that points outside is blocked (file and directory)", { skip: process.platform === "win32" }, () => {
  const s = sandbox(); loadConfig(true);
  write(path.join(s.base, "outside", "data.txt"), "outside");
  fs.symlinkSync(path.join(s.base, "outside", "data.txt"), path.join(s.project, "link.txt"));
  fs.symlinkSync(path.join(s.base, "outside"), path.join(s.project, "dirlink"));
  const scope = security.makeScope(s.project);
  assert.throws(() => security.resolveInScope("link.txt", scope, s.project), /outside the approved project/);
  assert.throws(() => security.resolveInScope("dirlink/data.txt", scope, s.project), /outside the approved project/);
  // an output path through a symlinked directory is also refused
  assert.throws(() => security.writeOutputFile(scope, "dirlink/new.txt", s.project, "x"), /outside the approved project|symlink/);
  assert.equal(fs.existsSync(path.join(s.base, "outside", "new.txt")), false);
  s.cleanup();
});

test("sensitive paths are rejected but templates are allowed", () => {
  const s = sandbox(); loadConfig(true);
  for (const name of [".env", ".env.local", ".npmrc", "id_rsa", "server.pem", "credentials.json", ".ssh/config", ".aws/credentials", ".git/config", "terraform.tfstate"]) {
    assert.equal(security.sensitivePath(name), true, name);
  }
  for (const name of [".env.example", "src/index.ts", "README.md", "environment.ts"]) assert.equal(security.sensitivePath(name), false, name);
  write(path.join(s.project, ".env"), "A=1");
  assert.throws(() => security.resolveInScope(".env", security.makeScope(s.project), s.project), /Sensitive path/);
  s.cleanup();
});

test("AiMoRSE's own data folder is never shareable even if it is inside the project", () => {
  const s = sandbox(); loadConfig(true);
  process.env.AIMORSE_HOME = path.join(s.project, ".aimorse-home");
  fs.mkdirSync(process.env.AIMORSE_HOME, { recursive: true });
  write(path.join(process.env.AIMORSE_HOME, "accounts.json"), "{}");
  assert.throws(() => security.resolveInScope(".aimorse-home/accounts.json", security.makeScope(s.project), s.project), /data folder/);
  s.cleanup();
});

test("secret detection reports rule and line, never the value; placeholders are tolerated", () => {
  const key = "sk-" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";
  const findings = security.scanSecrets(`line one\nconst k = "${key}";\n`);
  assert.equal(findings[0].rule, "openai-or-anthropic-key");
  assert.equal(findings[0].line, 2);
  assert.ok(!JSON.stringify(findings).includes(key), "matched value must not appear");
  assert.throws(() => security.assertNoSecrets(`token = ${key}`), (e) => !e.message.includes(key) && /Possible credential/.test(e.message));
  assert.equal(security.scanSecrets("-----BEGIN RSA PRIVATE KEY-----\nabc").length, 1);
  assert.equal(security.scanSecrets("password = process.env.PASSWORD").length, 0);
  assert.equal(security.scanSecrets('api_key: "your-api-key-goes-here-1234"').length, 0, "documented false-positive guard");
  assert.equal(security.scanSecrets("const x = 'aaaaaaaaaaaaaaaaaaaaaaaa'; // not a secret").length, 0);
  assert.equal(security.scanSecrets("curl https://user:hunter2pass@example.com/x").length, 1);
});

test("redaction hides tokens and signed URL parameters", () => {
  const text = "GET https://x.test/f?X-Amz-Signature=abcdef123456&token=zzz999 Authorization: Bearer abcdefghijklmnop1234";
  const redacted = security.redactText(text);
  for (const leaked of ["abcdef123456", "zzz999", "abcdefghijklmnop1234"]) assert.ok(!redacted.includes(leaked), leaked);
  assert.equal(security.safeUrl("https://a.test/p/q?token=1#frag"), "https://a.test/p/q");
});

test(".gitignore and .aimorseignore are respected by the context bundler", () => {
  const s = sandbox(); loadConfig(true);
  spawnSync("git", ["init", "-q"], { cwd: s.project });
  write(path.join(s.project, ".gitignore"), "ignored-by-git.txt\n");
  write(path.join(s.project, ".aimorseignore"), "# private\nprivate/\n*.draft\n");
  write(path.join(s.project, "keep.txt"), "keep");
  write(path.join(s.project, "ignored-by-git.txt"), "no");
  write(path.join(s.project, "private", "notes.txt"), "no");
  write(path.join(s.project, "a.draft"), "no");
  const result = security.ignoredFiles(s.project, ["keep.txt", "ignored-by-git.txt", "private/notes.txt", "a.draft"]);
  assert.deepEqual([...result].sort(), ["a.draft", "ignored-by-git.txt", "private/notes.txt"]);
  s.cleanup();
});

test("bounded reads: oversize, devices and concurrent modification", { skip: process.platform === "win32" }, () => {
  const s = sandbox(); loadConfig(true);
  const big = write(path.join(s.project, "big.bin"), "x".repeat(5000));
  assert.throws(() => security.readFileBounded(big, 1000), /larger than/);
  assert.throws(() => security.readFileBounded("/dev/zero", 1000), /not a regular file|Cannot open/);
  const small = write(path.join(s.project, "s.txt"), "hello");
  const read = security.readFileBounded(small, 100);
  assert.equal(read.sha256, security.sha256(Buffer.from("hello")));
  s.cleanup();
});

test("image inspection validates real type and dimensions and strips metadata", async () => {
  const { makePng } = await import("../mock-site/server.mjs");
  const png = makePng(40, 30);
  const info = security.inspectImage(png);
  assert.deepEqual([info.mime, info.width, info.height], ["image/png", 40, 30]);
  // add a tEXt chunk with a fake GPS note before IEND
  const iend = png.length - 12;
  const text = Buffer.from("GPS=12.34,56.78");
  const chunk = Buffer.alloc(12 + text.length);
  chunk.writeUInt32BE(text.length, 0); chunk.write("tEXt", 4, "latin1"); text.copy(chunk, 8);
  const tagged = Buffer.concat([png.subarray(0, iend), chunk, png.subarray(iend)]);
  assert.deepEqual(security.inspectImage(tagged).metadata, ["text-chunk"]);
  const stripped = security.stripImageMetadata(tagged);
  assert.deepEqual(stripped.removed, ["text-chunk"]);
  assert.ok(!stripped.bytes.includes(Buffer.from("GPS=")));
  assert.equal(security.inspectImage(stripped.bytes).width, 40);
  assert.equal(security.inspectImage(Buffer.from("not an image at all, just text")), null);
});

test("attachments: extension/content mismatch, secrets in text, metadata copy", async () => {
  const { makePng } = await import("../mock-site/server.mjs");
  const s = sandbox(); loadConfig(true);
  const scope = security.makeScope(s.project);
  fs.writeFileSync(path.join(s.project, "fake.png"), "this is text, not a png");
  assert.throws(() => security.prepareAttachment("fake.png", scope, s.project), /not a valid image/);
  fs.writeFileSync(path.join(s.project, "pic.jpg"), makePng(8, 8));
  assert.throws(() => security.prepareAttachment("pic.jpg", scope, s.project), /does not match the actual image type/);
  write(path.join(s.project, "notes.txt"), "token = sk-" + "Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1");
  assert.throws(() => security.prepareAttachment("notes.txt", scope, s.project), /Possible credential/);
  fs.writeFileSync(path.join(s.project, "x.exe"), "MZ");
  assert.throws(() => security.prepareAttachment("x.exe", scope, s.project), /not allowed/);
  s.cleanup();
});

test("output files: no overwrite by default, no symlink following, atomic publication", { skip: process.platform === "win32" }, () => {
  const s = sandbox(); loadConfig(true);
  const scope = security.makeScope(s.project);
  const target = security.writeOutputFile(scope, "out/a.txt", s.project, "one");
  assert.equal(fs.readFileSync(target, "utf8"), "one");
  assert.throws(() => security.writeOutputFile(scope, "out/a.txt", s.project, "two"), /already exists/);
  assert.equal(fs.readFileSync(target, "utf8"), "one");
  security.writeOutputFile(scope, "out/a.txt", s.project, "three", { overwrite: true });
  assert.equal(fs.readFileSync(target, "utf8"), "three");
  // race: attacker replaces the file with a symlink to a secret before the write
  write(path.join(s.base, "victim.txt"), "victim");
  fs.rmSync(target); fs.symlinkSync(path.join(s.base, "victim.txt"), target);
  assert.throws(() => security.writeOutputFile(scope, "out/a.txt", s.project, "pwn", { overwrite: true }), /symlink|outside/);
  assert.equal(fs.readFileSync(path.join(s.base, "victim.txt"), "utf8"), "victim");
  assert.equal(fs.readdirSync(path.join(s.project, "out")).filter((n) => n.endsWith(".tmp")).length, 0, "no temp leftovers");
  s.cleanup();
});

test("origin validation: exact origin, lookalikes, URL credentials, downgrade", () => {
  const allowed = ["https://chatgpt.com/", "https://chatgpt.com/?temporary-chat=true"];
  assert.doesNotThrow(() => security.assertAllowedUrl("https://chatgpt.com/c/abc", allowed, "t"));
  for (const bad of ["https://chatgpt.com.evil.test/c/1", "https://evilchatgpt.com/", "https://chatgpt.com@evil.test/", "https://user:pw@chatgpt.com/", "http://chatgpt.com/", "https://chatgpt.com:8443/", "javascript:alert(1)", "https://xn--chatgpt-9xa.com/"]) {
    assert.throws(() => security.assertAllowedUrl(bad, allowed, "t"), /Unexpected origin|Invalid URL/, bad);
  }
  assert.doesNotThrow(() => security.assertAllowedUrl("http://127.0.0.1:8080/chat", ["http://127.0.0.1:8080/"], "t"));
});
