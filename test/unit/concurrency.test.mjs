import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { sandbox, root, mod } from "../helpers/env.mjs";

const worker = path.join(root, "test", "helpers", "worker.mjs");

function run(home, ...args) {
  const child = spawn(process.execPath, [worker, ...args], { env: { ...process.env, AIMORSE_HOME: home, NODE_TEST_CONTEXT: "" }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => (stdout += d)); child.stderr.on("data", (d) => (stderr += d));
  const lines = []; const waiters = [];
  child.stdout.on("data", () => { for (const w of waiters.splice(0)) w(); });
  const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, stdout: stdout.trim(), stderr })));
  const firstLine = async () => { while (!stdout.includes("\n")) await new Promise((r) => { waiters.push(r); setTimeout(r, 200); }); return stdout.split("\n")[0].trim(); };
  return { child, exited, firstLine, lines };
}
const done = async (p) => { const r = await p.exited; assert.equal(r.code, 0, r.stderr || r.stdout); return r.stdout; };

test("two+ independent processes: a lease gives mutual exclusion (no interleaved critical sections)", async () => {
  const s = sandbox();
  const lease = path.join(s.home, "locks", "shared-account.lock");
  const log = path.join(s.base, "critical.log");
  fs.writeFileSync(log, "");
  await Promise.all([1, 2, 3, 4].map(() => done(run(s.home, "critical", lease, log, "15"))));
  const lines = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.equal(lines.length, 4 * 15 * 2);
  for (let i = 0; i < lines.length; i += 2) {
    const [a, pidA] = lines[i].split(" "), [b, pidB] = lines[i + 1].split(" ");
    assert.equal(a, "enter"); assert.equal(b, "exit"); assert.equal(pidA, pidB, `sections interleaved at line ${i}`);
  }
  assert.equal(fs.existsSync(lease), false, "lease released at the end");
  s.cleanup();
});

test("a live holder is never stolen; a SIGKILLed holder is diagnosed orphan and recovered by the next process", async () => {
  const s = sandbox();
  const lease = path.join(s.home, "locks", "acct.lock");
  const holder = run(s.home, "hold", lease);
  assert.equal(await holder.firstLine(), "ACQUIRED");
  const storage = await mod("storage");
  process.env.AIMORSE_HOME = s.home;
  assert.equal(storage.diagnoseLease(lease).state, "held");
  assert.equal(storage.recoverLease(lease).recovered, false, "live holder cannot be recovered");
  assert.equal(storage.recoverLease(lease, { force: true }).recovered, false, "force does not override a live holder");
  assert.equal(await done(run(s.home, "try", lease)), "BUSY");
  holder.child.kill("SIGKILL");
  await holder.exited;
  assert.ok(fs.existsSync(lease), "crash leaves the lock behind");
  assert.equal(storage.diagnoseLease(lease).state, "orphan");
  assert.equal(await done(run(s.home, "try", lease)), "ACQUIRED", "next process recovers the provably dead owner");
  assert.equal(fs.existsSync(lease), false);
  s.cleanup();
});

test("ambiguous locks (no owner record / another host / not a directory) are not taken over automatically", async () => {
  const s = sandbox();
  const storage = await mod("storage");
  process.env.AIMORSE_HOME = s.home;
  const dir = path.join(s.home, "locks");
  fs.mkdirSync(dir, { recursive: true });
  const noOwner = path.join(dir, "no-owner.lock"); fs.mkdirSync(noOwner);
  const old = new Date(Date.now() - 3600_000); fs.utimesSync(noOwner, old, old);
  assert.equal(storage.diagnoseLease(noOwner).state, "ambiguous");
  assert.equal(await done(run(s.home, "try", noOwner)), "BUSY");
  assert.equal(storage.recoverLease(noOwner).recovered, false);
  assert.equal(storage.recoverLease(noOwner, { force: true }).recovered, true, "explicit force recovers an ambiguous lock");

  const foreign = path.join(dir, "foreign.lock"); fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, "owner.json"), JSON.stringify({ version: 1, pid: 999999, host: "some-other-machine", token: "t", startedAt: new Date().toISOString() }));
  assert.equal(storage.diagnoseLease(foreign).state, "held", "owner on another host cannot be verified dead");
  assert.equal(await done(run(s.home, "try", foreign)), "BUSY");

  const file = path.join(dir, "file.lock"); fs.writeFileSync(file, "x");
  assert.equal(storage.diagnoseLease(file).state, "ambiguous");
  assert.equal(await done(run(s.home, "try", file)), "BUSY");
  s.cleanup();
});

test("graceful termination (SIGTERM) releases the lease; a young lock without an owner is treated as initialising", async () => {
  const s = sandbox();
  const lease = path.join(s.home, "locks", "term.lock");
  const holder = run(s.home, "block", lease);
  assert.equal(await holder.firstLine(), "ACQUIRED");
  holder.child.kill("SIGTERM");
  const r = await holder.exited;
  assert.match(r.stdout, /TERMINATED/);
  assert.equal(fs.existsSync(lease), false);
  const young = path.join(s.home, "locks", "young.lock"); fs.mkdirSync(young);
  const storage = await mod("storage"); process.env.AIMORSE_HOME = s.home;
  assert.equal(storage.diagnoseLease(young).state, "held");
  s.cleanup();
});

test("concurrent account updates from separate processes lose nothing and never corrupt the store", async () => {
  const s = sandbox();
  await Promise.all(["chatgpt", "gemini", "claude"].map((p) => done(run(s.home, "add", p, "3"))));
  await Promise.all([1, 2, 3].map(() => done(run(s.home, "add", "chatgpt", "2"))));
  const accounts = await mod("accounts"); process.env.AIMORSE_HOME = s.home;
  const all = accounts.listAccounts();
  assert.equal(all.filter((a) => a.provider === "chatgpt").length, 9, "3 + 3*2 chatgpt accounts, all windows unique");
  assert.equal(new Set(all.map((a) => a.id)).size, all.length);
  assert.equal(accounts.inspectStore().ok, true);
  assert.deepEqual(fs.readdirSync(s.home).filter((n) => n.includes(".corrupt")), []);
  s.cleanup();
});

test("a cooldown recorded by one process is seen by another (and by a restart), and only ever extends", async () => {
  const s = sandbox();
  const accounts = await mod("accounts"); process.env.AIMORSE_HOME = s.home;
  const a = accounts.addAccount("chatgpt", "free");
  await done(run(s.home, "limit", a.id, "7200"));
  const seen = JSON.parse(await done(run(s.home, "status", a.id)));
  assert.equal(seen.status, "limited");
  const first = Date.parse(seen.limitedUntil);
  await done(run(s.home, "limit", a.id, "60")); // a shorter value from another client
  const after = JSON.parse(await done(run(s.home, "status", a.id)));
  assert.equal(Date.parse(after.limitedUntil), first, "shorter limit does not shorten the cooldown");
  accounts.updateAccount(a.id, { limitedUntil: new Date(Date.now() + 1000).toISOString(), status: "ready" });
  const again = JSON.parse(await done(run(s.home, "status", a.id)));
  assert.equal(Date.parse(again.limitedUntil), first, "user-supplied reset and a ready-status refresh cannot shorten it");
  assert.equal(again.status, "limited");
  s.cleanup();
});
