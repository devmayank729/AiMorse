// Child-process worker for the concurrency tests: `node worker.mjs <op> ...args` (AIMORSE_HOME comes from the environment).
import fs from "node:fs";
import { mod } from "./env.mjs";

const [op, ...args] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const storage = await mod("storage");
const accounts = await mod("accounts");
const out = (line) => process.stdout.write(line + "\n");

if (op === "critical") {
  // critical <lease> <log> <rounds>: enter/exit markers must never interleave between processes.
  const [lease, log, rounds] = args;
  for (let i = 0; i < Number(rounds); i++) {
    let release;
    while (!(release = storage.tryLease(lease, "critical"))) await sleep(2 + Math.random() * 8);
    fs.appendFileSync(log, `enter ${process.pid}\n`);
    await sleep(3);
    fs.appendFileSync(log, `exit ${process.pid}\n`);
    release();
  }
  out("DONE");
} else if (op === "hold") {
  // hold <lease>: acquire and wait to be killed.
  const release = storage.tryLease(args[0], "hold");
  out(release ? "ACQUIRED" : "BUSY");
  if (release) await sleep(60_000);
} else if (op === "try") {
  const release = storage.tryLease(args[0], "try");
  out(release ? "ACQUIRED" : "BUSY");
  release?.();
} else if (op === "add") {
  for (let i = 0; i < Number(args[1]); i++) accounts.addAccount(args[0], "free");
  out("DONE");
} else if (op === "limit") {
  accounts.recordLimit(args[0], { kind: "absolute", until: new Date(Date.now() + Number(args[1]) * 1000), confidence: "high", note: "test" }, "banner");
  out("DONE");
} else if (op === "status") {
  const a = accounts.getAccount(args[0]);
  out(JSON.stringify({ status: a?.status, limitedUntil: a?.limitedUntil }));
} else if (op === "rewrite") {
  // rewrite <file> <ms>: alternately rewrite a file in place (same size) to race a reader.
  const [file, ms] = args;
  const line = (c) => (c.repeat(99) + "\n");
  const versions = ["a", "b"].map((c) => Array.from({ length: 200 }, () => line(c)).join(""));
  out("STARTED");
  const end = Date.now() + Number(ms);
  for (let i = 0; !(i % 50 === 0 && Date.now() > end); i++) fs.writeFileSync(file, versions[i % 2]);
  out("DONE");
} else if (op === "block") {
  // block <ms>: wait on a signal-aware timer (cancellation test).
  process.on("SIGTERM", () => { storage.releaseAllLeases(); out("TERMINATED"); process.exit(0); });
  const release = storage.tryLease(args[0], "block");
  out(release ? "ACQUIRED" : "BUSY");
  await sleep(60_000);
}
