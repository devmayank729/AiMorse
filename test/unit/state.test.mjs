import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mod, sandbox, write } from "../helpers/env.mjs";

const rl = await mod("ratelimit");
const storage = await mod("storage");
const accounts = await mod("accounts");
const { loadConfig } = await mod("config");
const NOW = new Date("2026-12-04T10:00:00Z");

test("rate-limit parsing: relative, absolute, Retry-After, localized, ambiguous and unknown", () => {
  let r = rl.parseLimitMessage("You've hit the limit. Try again in 2 hours 30 minutes.", NOW);
  assert.equal(r.kind, "relative"); assert.equal(r.until.toISOString(), "2026-12-04T12:30:00.000Z"); assert.equal(r.confidence, "high");
  r = rl.parseLimitMessage("Veuillez réessayer dans 45 minutes", NOW);
  assert.equal(r.until.toISOString(), "2026-12-04T10:45:00.000Z");
  r = rl.parseLimitMessage("Inténtalo de nuevo en 3 horas", NOW);
  assert.equal(r.until.getTime() - NOW.getTime(), 3 * 3600_000, "Spanish relative duration");
  r = rl.parseLimitMessage("Bitte versuchen Sie es in 3 Stunden erneut", NOW);
  assert.equal(r.until.toISOString(), "2026-12-04T13:00:00.000Z");
  r = rl.parseLimitMessage("Limit reached. Resets at 2026-12-05T08:00:00+05:30", NOW);
  assert.equal(r.kind, "absolute"); assert.equal(r.until.toISOString(), "2026-12-05T02:30:00.000Z"); assert.equal(r.confidence, "high");
  r = rl.parseLimitMessage("Try again after 18:00 UTC", NOW);
  assert.equal(r.until.toISOString(), "2026-12-04T18:00:00.000Z"); assert.equal(r.confidence, "high");
  r = rl.parseLimitMessage("Try again at 9:00 AM (America/New_York)", NOW);
  assert.equal(r.until.toISOString(), "2026-12-04T14:00:00.000Z", "9 AM EST (UTC-5) is still ahead of 05:00 EST today");
  r = rl.parseLimitMessage("Try again at 9:00 AM (Asia/Kolkata)", new Date("2026-12-04T23:00:00Z"));
  assert.equal(r.until.toISOString(), "2026-12-05T03:30:00.000Z", "the date is the one in Kolkata (Dec 5), not the UTC date");
  r = rl.parseLimitMessage("Try again at 4:00 AM (America/New_York)", NOW);
  assert.equal(r.until.toISOString(), "2026-12-05T09:00:00.000Z", "already past today in that zone → tomorrow");
  r = rl.parseLimitMessage("Try again at 3:00 PM", NOW);
  assert.equal(r.confidence, "low"); assert.match(r.note, /time zone/);
  r = rl.parseLimitMessage("Resets at 5:00 PM CST", NOW);
  assert.equal(r.confidence, "low"); assert.match(r.note, /ambiguous/);
  r = rl.parseLimitMessage("You have reached your weekly limit.", NOW);
  assert.deepEqual([r.kind, r.confidence], ["weekly", "none"]);
  r = rl.parseLimitMessage("You have reached your daily limit.", NOW);
  assert.deepEqual([r.kind, r.confidence], ["daily", "none"]);
  r = rl.parseLimitMessage("Something went wrong", NOW);
  assert.deepEqual([r.kind, r.confidence], ["unknown", "none"]);
  assert.equal(rl.parseRetryAfter("120", NOW).until.toISOString(), "2026-12-04T10:02:00.000Z");
  assert.equal(rl.parseRetryAfter("Fri, 04 Dec 2026 11:00:00 GMT", NOW).until.toISOString(), "2026-12-04T11:00:00.000Z");
  assert.equal(rl.parseRetryAfter("-5", NOW), undefined);
  // unknown reset → conservative default, flagged as unknown
  const c = rl.cooldownUntil(rl.parseLimitMessage("limit", NOW), 60, NOW);
  assert.equal(c.known, false); assert.equal(c.until.toISOString(), "2026-12-04T11:00:00.000Z");
});

test("corrupted state is preserved, never overwritten, and reported", () => {
  const s = sandbox(); loadConfig(true);
  const file = path.join(s.home, "accounts.json");
  fs.writeFileSync(file, "{ this is not json");
  assert.throws(() => accounts.addAccount("chatgpt", "free"), /unreadable or invalid/);
  assert.equal(fs.readFileSync(file, "utf8"), "{ this is not json", "original untouched");
  assert.ok(fs.readdirSync(s.home).some((n) => n.startsWith("accounts.json.corrupt-")), "recovery copy kept");
  // schema-invalid (wrong id) is also rejected, not silently dropped
  fs.writeFileSync(file, JSON.stringify({ version: 1, accounts: [{ id: "x", provider: "chatgpt", window: 1, tier: "free", status: "ready" }] }));
  assert.throws(() => accounts.listAccounts("chatgpt"), /invalid/);
  assert.equal(accounts.inspectStore().ok, false);
  s.cleanup();
});

test("implicit accounts have an UNKNOWN plan; free-only excludes them until identified", async () => {
  const s = sandbox(); loadConfig(true);
  const { accountDecision } = await mod("admission");
  const implicit = accounts.listAccounts("chatgpt")[0];
  assert.equal(implicit.tier, "unknown");
  assert.match(accountDecision(implicit).reason, /not identified as free/);
  const added = accounts.addAccount("chatgpt", accounts.normalizeTier("free"));
  accounts.markReady(added.id);
  assert.equal(accountDecision(accounts.getAccount(added.id)).eligible, true);
  const paid = accounts.addAccount("chatgpt", "plus");
  accounts.markReady(paid.id);
  assert.match(accountDecision(accounts.getAccount(paid.id)).reason, /not free/);
  // never-verified free account is not eligible (no attended sign-in)
  const fresh = accounts.addAccount("gemini", "free");
  assert.equal(accountDecision(accounts.getAccount(fresh.id)).code, "NEEDS_AUTH");
  s.cleanup();
});

test("cooldowns persist, only extend, survive login checks and logout status updates", () => {
  const s = sandbox(); loadConfig(true);
  const a = accounts.addAccount("chatgpt", "free"); accounts.markReady(a.id);
  const first = accounts.recordLimit(a.id, { kind: "absolute", until: new Date(Date.now() + 3 * 3600_000), confidence: "high", note: "t" }, "banner");
  const shorter = accounts.recordLimit(a.id, { kind: "absolute", until: new Date(Date.now() + 600_000), confidence: "high", note: "user" }, "user");
  assert.equal(shorter.until, first.until, "a shorter value never shortens an active cooldown");
  accounts.markReady(a.id);
  accounts.updateAccount(a.id, { status: "logged_out" });
  accounts.markNeedsAuth(a.id);
  const now = accounts.getAccount(a.id);
  assert.equal(now.status, "limited"); assert.equal(now.limitedUntil, first.until);
  // unknown reset: marked as a precaution, not a quota reading
  const b = accounts.addAccount("gemini", "free");
  const unknown = accounts.recordLimit(b.id, rl.parseLimitMessage("limit reached"), "banner");
  assert.equal(unknown.known, false); assert.match(unknown.note, /reset time unknown/);
  // persisted on disk (another client / restart sees it)
  assert.ok(JSON.parse(fs.readFileSync(path.join(s.home, "accounts.json"), "utf8")).accounts.find((x) => x.id === a.id).limitedUntil);
  s.cleanup();
});

test("lease: live owner is held, dead owner is recovered, ambiguous is never stolen", () => {
  const s = sandbox(); loadConfig(true);
  const file = path.join(s.home, "leases", "x.lock");
  const release = storage.tryLease(file);
  assert.ok(release);
  assert.equal(storage.tryLease(file), null, "live lock is not stolen");
  assert.equal(storage.diagnoseLease(file).state, "held");
  release();
  assert.equal(storage.diagnoseLease(file).state, "free");
  // orphan: owner pid does not exist
  fs.mkdirSync(file, { recursive: true });
  fs.writeFileSync(path.join(file, "owner.json"), JSON.stringify({ version: 1, pid: 2 ** 22 - 3, host: os.hostname(), token: "t", startedAt: "x" }));
  assert.equal(storage.diagnoseLease(file).state, "orphan");
  const again = storage.tryLease(file);
  assert.ok(again, "orphan is recovered on acquisition");
  again();
  // owner on another host: ambiguous → never stolen
  fs.mkdirSync(file, { recursive: true });
  fs.writeFileSync(path.join(file, "owner.json"), JSON.stringify({ version: 1, pid: 1, host: "some-other-host", token: "t", startedAt: "x" }));
  assert.equal(storage.tryLease(file), null);
  assert.equal(storage.recoverLease(file).recovered, false);
  // missing owner record, old → ambiguous; recovered only with force
  fs.rmSync(file, { recursive: true }); fs.mkdirSync(file);
  fs.utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  assert.equal(storage.diagnoseLease(file).state, "ambiguous");
  assert.equal(storage.tryLease(file), null);
  assert.equal(storage.recoverLease(file).recovered, false);
  assert.equal(storage.recoverLease(file, { force: true }).recovered, true);
  s.cleanup();
});

test("private files are 0600 and existing artifacts can be tightened", { skip: process.platform === "win32" }, () => {
  const s = sandbox(); loadConfig(true);
  storage.writePrivateJson(path.join(s.home, "x.json"), { a: 1 });
  assert.equal(fs.statSync(path.join(s.home, "x.json")).mode & 0o777, 0o600);
  const old = write(path.join(s.home, "debug", "old.png"), "png"); fs.chmodSync(old, 0o644);
  const report = storage.tightenPermissions(s.home);
  assert.ok(report.changed >= 1);
  assert.equal(fs.statSync(old).mode & 0o077, 0);
  s.cleanup();
});

test("config validation: unsafe browser flags, removed rotation setting, bad ranges, unknown mode", () => {
  for (const [config, pattern] of [
    [{ browserArgs: ["--no-sandbox"] }, /not allowed/],
    [{ browserArgs: ["--remote-debugging-port=9222"] }, /not allowed/],
    [{ browserArgs: ["--disable-web-security"] }, /not allowed/],
    [{ safety: { rotateOnLimit: true } }, /no longer supported/],
    [{ safety: { browserAutomation: true } }, /replaced by/],
    [{ mode: "yolo" }, /mode must be/],
    [{ pacing: { minGapMs: -1 } }, /pacing\.minGapMs/],
    [{ localModel: { numCtx: 3 } }, /numCtx/],
    [{ evidence: { allow: ["rm -rf /; echo"] } }, /evidence\.allow/],
  ]) {
    const s = sandbox(config);
    assert.throws(() => loadConfig(true), pattern, JSON.stringify(config));
    s.cleanup();
  }
  const s = sandbox({ browserArgs: ["--lang=en-US"] });
  assert.equal(loadConfig(true).mode, "manual_handoff", "default mode");
  s.cleanup();
});

test("submission ledger: possibly-submitted blocks identical resends until resolved", async () => {
  const s = sandbox(); loadConfig(true);
  const sub = await mod("submissions");
  const key = sub.requestKey(["chatgpt", "prompt-hash"]);
  const first = sub.beginSubmission({ key, provider: "chatgpt", account: "chatgpt-1", kind: "text" });
  assert.equal(first.state, "unsent");
  sub.dropSubmission(first.id);
  const second = sub.beginSubmission({ key, provider: "chatgpt", account: "chatgpt-1", kind: "text" });
  sub.updateSubmission(second.id, { state: "possibly_submitted", conversationUrl: "https://chatgpt.com/c/abc" });
  assert.throws(() => sub.beginSubmission({ key, provider: "chatgpt", account: "chatgpt-1", kind: "text" }), (e) => e.submissionMayHaveOccurred === true && /may already have been accepted/.test(e.message));
  sub.resolveSubmission(second.id, "not_sent");
  assert.doesNotThrow(() => sub.beginSubmission({ key, provider: "chatgpt", account: "chatgpt-1", kind: "text" }));
  // a different request is unaffected
  assert.doesNotThrow(() => sub.beginSubmission({ key: sub.requestKey(["other"]), provider: "chatgpt", account: "chatgpt-1", kind: "text" }));
  s.cleanup();
});
