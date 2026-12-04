// Real headless Chrome against LOCAL pages: bug reproduction (before/after, redaction) and the design workbench.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { mod, sandbox } from "../helpers/env.mjs";

const repro = await mod("repro");
const design = await mod("design");
const state = { fixed: false, seen: [] };
let server, port, s;

before(async () => {
  s = sandbox();
  server = http.createServer((req, res) => {
    state.seen.push({ url: req.url, auth: req.headers.authorization, cookie: req.headers.cookie });
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/api/save") { res.statusCode = state.fixed ? 200 : 500; res.end("{}"); return; }
    if (url.pathname === "/app") {
      res.setHeader("set-cookie", "session=cookie-secret-123; Path=/");
      res.setHeader("content-type", "text/html");
      res.end(`<!doctype html><title>app</title><input id="pw" type="password"><button id="go">Save</button><p id="status"></p>
<img src="http://localhost:${port}/never-fetched.png" alt="">
<script>
document.getElementById("go").onclick = async () => {
  const r = await fetch("/api/save?token=query-secret-999", { method: "POST", headers: { authorization: "Bearer header-secret-abc" }, body: "body-secret-xyz" });
  if (!r.ok) { console.error("save failed with status " + r.status + " token=sk-" + "Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp"); throw new Error("Save failed: " + r.status); }
  document.getElementById("status").textContent = "Saved!";
};
</script>`);
      return;
    }
    if (url.pathname === "/ref") {
      res.setHeader("content-type", "text/html");
      res.end(`<!doctype html><style>.cta{color:#fff;background:#2563eb;border-radius:10px;padding:12px 20px;font:600 16px Inter,sans-serif;border:0}.cta:hover{background:#1d4ed8}</style><button class="cta" id="cta">Start free</button>`);
      return;
    }
    res.statusCode = 404; res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
});
after(() => { server?.close(); s?.cleanup(); });

const steps = [
  { action: "goto", url: "/app" },
  { action: "fill", selector: "#pw", value: "hunter2-super-secret", secret: true },
  { action: "click", selector: "#go" },
  { action: "expectText", selector: "#status", text: "Saved!" },
];

test("repro: failing flow is reproduced BEFORE the fix, passes AFTER, with sanitized capture", async () => {
  state.fixed = false;
  const base = `http://127.0.0.1:${port}`;
  const before = await repro.reproduce({ title: "Save fails", url: `${base}/app`, steps, baseDir: s.project, phase: "before" });
  assert.match(before.verdict, /REPRODUCED/);
  assert.equal(before.run.ok, false);
  assert.ok(before.run.events.some((e) => e.kind === "http-error" && /500/.test(e.text)), JSON.stringify(before.run.events));
  assert.ok(before.run.events.some((e) => e.kind === "page-error" || e.kind === "console-error"));
  assert.ok(before.run.events.some((e) => /blocked non-local request/.test(e.text)), "other-origin request was blocked, not fetched");

  const dump = fs.readFileSync(before.reportPath, "utf8") + fs.readFileSync(before.specPath, "utf8");
  for (const secret of ["hunter2-super-secret", "cookie-secret-123", "header-secret-abc", "body-secret-xyz", "query-secret-999", "Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp"]) assert.ok(!dump.includes(secret), `leaked ${secret}`);
  assert.match(fs.readFileSync(before.specPath, "utf8"), /REPRO_SECRET_1/, "typed secret becomes an env lookup in the exported test");
  assert.ok(!state.seen.some((r) => r.url.includes("never-fetched")), "no request reached the foreign origin");

  state.fixed = true;
  const afterRun = await repro.reproduce({ title: "Save fails", url: `${base}/app`, steps, baseDir: s.project, phase: "after" });
  assert.match(afterRun.verdict, /FIXED/);
  assert.equal(afterRun.run.events.filter((e) => e.kind === "page-error" || e.kind === "console-error").length, 0);
});

test("repro: non-local URLs, steps that leave the origin and oversized plans are refused before a browser starts", async () => {
  await assert.rejects(repro.reproduce({ title: "x", url: "https://example.com/", steps, baseDir: s.project }), (e) => e.code === "POLICY_BLOCKED");
  await assert.rejects(repro.reproduce({ title: "x", url: "http://user:pw@127.0.0.1:1/", steps, baseDir: s.project }), (e) => e.code === "POLICY_BLOCKED");
  await assert.rejects(repro.runSteps("x", `http://127.0.0.1:${port}/app`, [{ action: "goto", url: "http://localhost:1/x" }]), (e) => e.code === "POLICY_BLOCKED");
  await assert.rejects(repro.runSteps("x", `http://127.0.0.1:${port}/app`, Array.from({ length: 101 }, () => ({ action: "wait", ms: 1 }))), /At most 100/);
});

test("design workbench: captures one element, refuses a second pick on the same site, exports tokens + brief", async () => {
  const pick = await design.capturePick({ url: `http://127.0.0.1:${port}/ref`, selector: "#cta", reason: "Clear primary call to action", behaviorNotes: ["darkens on hover"], baseDir: s.project });
  assert.equal(pick.site, "127.0.0.1");
  assert.equal(pick.styles["background-color"], "rgb(37, 99, 235)");
  assert.ok(pick.hoverChanges["background-color"], "hover difference recorded");
  await assert.rejects(design.capturePick({ url: `http://127.0.0.1:${port}/ref`, selector: "#cta", reason: "again", baseDir: s.project }), /at most one element per reference site|already has a selected element/i);
  await assert.rejects(design.capturePick({ url: "http://example.com/", selector: "a", reason: "x", baseDir: s.project }), (e) => e.code === "POLICY_BLOCKED");
  await assert.rejects(design.capturePick({ url: `http://127.0.0.1:${port}/ref`, selector: "#cta", reason: "", baseDir: s.project, replace: true }), /reason is required/);
  const out = design.exportWorkbench({ baseDir: s.project });
  const tokens = JSON.parse(fs.readFileSync(out.tokensPath, "utf8"));
  assert.equal(tokens.color.accent.$value, "#2563eb");
  const brief = fs.readFileSync(out.briefPath, "utf8");
  assert.match(brief, /Responsive checks/); assert.match(brief, /Accessibility checks/); assert.match(brief, /Clear primary call to action/); assert.match(brief, /127\.0\.0\.1/);
});
