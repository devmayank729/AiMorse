import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { Command, Option } from "commander";
import { c, banner, bad, err, info, ok, out, printError, Status, warn } from "./cli/ui.js";
import {
  addAccount,
  describeAccount,
  getAccount,
  inventoryConfirmed,
  listAccounts,
  markReady,
  normalizeTier,
  removeAccount,
  setInventory,
  statusLabel,
  updateAccount,
  windowsInUse,
  TIERS,
  type Account,
  type InventoryEntry,
} from "./core/accounts.js";
import { detachAll, findBrowser, launchPlainBrowser, runningBrowserPort, startPagePath, stopWindows } from "./core/browser.js";
import { loadConfig, writeConfigTemplate } from "./core/config.js";
import { diagnoseLease, listLocks, recoverLease } from "./core/storage.js";
import { listSubmissions, resolveSubmission } from "./core/submissions.js";
import { AUTHOR, CLI_NAME, ISSUES_URL, NAME, VERSION } from "./core/constants.js";
import { EXIT_CODES, AiMorseError, toAiMorseError } from "./core/errors.js";
import { setConsoleLevel } from "./core/logger.js";
import { paths } from "./core/paths.js";
import { resolvePath } from "./core/util.js";
import { ask, askCouncil, formatAskResult, formatCouncil, secondOpinion } from "./features/ask.js";
import { formatBatchSummary, parseManifest, runBatch } from "./features/batch.js";
import { generateImage, parseSize } from "./features/images.js";
import { formatJob, getJob, listJobs } from "./features/jobs.js";
import { planWork } from "./features/plan.js";
import { prepareAccounts } from "./features/signin.js";
import { importHandoff, prepareHandoff } from "./features/handoff.js";
import { readiness, reportRateLimit } from "./features/readiness.js";
import { logoutAccount, removeProfile } from "./features/logout.js";
import { privacyClean, privacyStatus, privacyTighten } from "./features/privacy.js";
import { runLedger } from "./features/ledger.js";
import { reproduce, type Step } from "./features/repro.js";
import { capturePick, exportWorkbench, listPicks } from "./features/design.js";
import { askLocalModel, checkLocalModel } from "./providers/local.js";
import { REVIEW_TASKS, type ReviewTask } from "./features/templates.js";
import { CLIENTS, genericConfigSnippet, serverEntry, type Scope } from "./install/clients.js";
import { inspectLogin, openTab } from "./providers/engine.js";
import { getProvider, listProviders, normalizeProviderId } from "./providers/registry.js";

// ---------------------------------------------------------------- plumbing

async function finish(code = 0): Promise<never> {
  await detachAll().catch(() => undefined);
  process.exit(code);
}

function fail(error: unknown): Promise<never> {
  const failure = toAiMorseError(error);
  printError(failure);
  if (failure.code === "INTERNAL") err(c.gray(`  If this keeps happening, please report it: ${ISSUES_URL}`));
  return finish(EXIT_CODES[failure.code] ?? 1);
}

/** Wraps a command: Ctrl+C cancels cleanly (closes the tab) and errors become friendly messages. */
function action<A extends unknown[]>(fn: (signal: AbortSignal, ...args: A) => Promise<void>) {
  return async (...args: A) => {
    const controller = new AbortController();
    const onInterrupt = () => {
      if (controller.signal.aborted) process.exit(130);
      err(c.yellow("\nCancelling… (press Ctrl+C again to force quit)"));
      controller.abort(new AiMorseError("CANCELLED", "Cancelled by user."));
    };
    process.on("SIGINT", onInterrupt);
    try {
      await fn(controller.signal, ...args);
      await finish(0);
    } catch (error) {
      await fail(error);
    }
  };
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function promptFrom(words: string[] | undefined, required = true): Promise<string> {
  let prompt = (words ?? []).join(" ").trim();
  if (!prompt || prompt === "-") {
    const piped = await readStdin();
    prompt = prompt === "-" ? piped : piped || prompt;
  }
  if (!prompt.trim() && required) throw new AiMorseError("INVALID_INPUT", "Give a prompt as an argument or pipe it via stdin.");
  return prompt.trim();
}

const list = (value: string, previous: string[] = []) => [...previous, ...value.split(",").map((v) => v.trim()).filter(Boolean)];

async function question(text: string, fallback = ""): Promise<string> {
  if (!process.stdin.isTTY) return fallback;
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question(text)).trim();
    return answer || fallback;
  } finally {
    rl.close();
  }
}

async function confirm(text: string, defaultYes = true): Promise<boolean> {
  const answer = await question(`${text} ${c.gray(defaultYes ? "[Y/n]" : "[y/N]")} `, defaultYes ? "y" : "n");
  return /^y/i.test(answer);
}

// ---------------------------------------------------------------- accounts & login

function printAccounts(accounts: Account[]) {
  if (!accounts.length) {
    info("No accounts.");
    return;
  }
  for (const account of accounts) {
    const state = statusLabel(account);
    const line = `${account.id.padEnd(14)} ${account.tier.padEnd(8)} window ${String(account.window).padEnd(3)} ${account.label ? `"${account.label}" ` : ""}${c.gray(state)}`;
    if (account.status === "ready") ok(line);
    else if (account.status === "logged_out") bad(line);
    else if (account.status === "limited" || account.status === "pending_login") warn(line);
    else info(line);
  }
}

/** Sign-in is attended: it needs a person at an interactive terminal with a display. Never run from an unattended host. */
function assertAttended() {
  // No environment-variable escape hatch: an unattended run (agent, CI, cron, headless) must never open a sign-in window.
  const noDisplay = process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  if (!process.stdin.isTTY || !process.stdout.isTTY || noDisplay) {
    throw new AiMorseError("NEEDS_AUTH", `Sign-in must be done by a person at an interactive terminal${noDisplay ? " with a graphical display" : ""}. Nothing was opened.`, {
      hint: `Run \`${CLI_NAME} login <account>\` yourself in a normal terminal window.`,
    });
  }
}

function assertBrowserMode() {
  if (loadConfig().mode !== "experimental_browser") {
    throw new AiMorseError("POLICY_BLOCKED", `Website sign-in is only used in mode "experimental_browser" (current mode: ${loadConfig().mode}). Manual handoff and local-model workflows need no login.`, {
      hint: `Opt in deliberately by setting "mode": "experimental_browser" in ${paths.config}, only for providers whose terms allow automation.`,
    });
  }
}

async function loginFlow(target: { providers?: string[]; accountIds?: string[] }, options: { plain?: boolean; windowSec?: number; force?: boolean }, signal?: AbortSignal) {
  assertBrowserMode();
  assertAttended();
  if (options.plain) {
    const accounts = target.accountIds?.length
      ? target.accountIds.map((id) => getAccount(id)).filter((a): a is Account => Boolean(a))
      : (target.providers ?? ["chatgpt", "gemini"]).flatMap((p) => listAccounts(getProvider(p).id).slice(0, 1));
    const windows = [...new Set(accounts.map((a) => a.window))];
    for (const window of windows) {
      if (await runningBrowserPort(window)) {
        throw new AiMorseError("PROFILE_IN_USE", `${CLI_NAME} window ${window} is running. Close it first with: ${CLI_NAME} stop`, { hint: undefined });
      }
      const urls = accounts.filter((a) => a.window === window).map((a) => getProvider(a.provider).homepage);
      const { exited } = await launchPlainBrowser(urls, window);
      info(`A normal browser window (window ${window}) opened with ${accounts.filter((a) => a.window === window).map((a) => a.id).join(", ")}.`);
      info("Sign in, then quit that browser window completely (on macOS: Cmd+Q). Waiting…");
      await exited;
      for (const account of accounts.filter((a) => a.window === window)) updateAccount(account.id, { status: "unknown" });
      ok(`Window ${window} closed — sign-ins are saved.`);
    }
    info(`Verify with: ${CLI_NAME} status`);
    return;
  }

  err(c.gray(`  Sign in normally (Google / email / passkey). ${CLI_NAME} never sees your password. Sign-ins are saved — you only do this once per account.`));
  err(c.gray(`  Google refuses sign-in? Run: ${CLI_NAME} stop && ${CLI_NAME} login gemini --plain`));
  const status = new Status();
  status.start("checking saved sign-ins…");
  try {
    const result = await prepareAccounts({
      providers: target.providers,
      accountIds: target.accountIds,
      windowSec: options.windowSec,
      force: options.force ?? true,
      signal,
      onProgress: status.update,
    });
    status.stop();
    for (const account of [...result.alreadyReady, ...result.ready]) ok(`${account.id}: signed in`);
    for (const account of result.limited) warn(`${account.id}: signed in, resting after a usage limit`);
    for (const item of result.notReady) bad(`${item.account.id}: ${item.reason}`);
    if (result.notReady.length || (!result.ready.length && !result.alreadyReady.length)) {
      throw new AiMorseError(result.limited.length ? "RATE_LIMITED" : "NEEDS_AUTH", "Sign-in preflight did not complete. Client integration was not installed by setup.");
    }
  } finally {
    status.stop();
  }
}

async function askNumber(text: string, fallback: number): Promise<number> {
  const answer = await question(text, String(fallback));
  const value = Number.parseInt(answer, 10);
  return Number.isFinite(value) && value >= 0 ? Math.min(value, 9) : fallback;
}

async function inventoryWizard(): Promise<Account[]> {
  info(c.bold("Which AI accounts do you have?"));
  err(c.gray("  This is saved permanently. Account #2 of a site opens in its own window, so you can use several accounts in parallel."));
  err(c.gray(`  Plans: ${TIERS.filter((t) => t !== "unknown").join(" / ")} (go/advanced → plus, max/ultra → pro, business → team)`));
  const entries: InventoryEntry[] = [];
  for (const provider of listProviders().filter((p) => p.stability !== "custom")) {
    const defaultCount = ["chatgpt", "gemini"].includes(provider.id) ? 1 : 0;
    const count = await askNumber(`  How many ${c.bold(provider.name)} accounts? ${c.gray(`[${defaultCount}]`)} `, defaultCount);
    for (let i = 1; i <= count; i++) {
      const plan = await question(`    Plan of ${provider.name} account #${i}? ${c.gray("[unknown: excluded in free-only mode]")} `, "unknown");
      const label = await question(`    A name for it ${c.gray("(optional, e.g. college)")} `, "");
      entries.push({ provider: provider.id, tier: normalizeTier(plan), label: label || undefined });
    }
  }
  if (!entries.length) {
    warn("No accounts entered — keeping the defaults.");
    return [];
  }
  const saved = setInventory(entries);
  ok(`Saved ${saved.length} account(s):`);
  printAccounts(saved);
  return saved;
}

// ---------------------------------------------------------------- program

const program = new Command();
program
  .name(CLI_NAME)
  .description(`${NAME} — free, privacy-first AI workflows for coding agents. ${c.gray(`developed by ${AUTHOR}`)}`)
  .version(`${CLI_NAME} v${VERSION} — developed by ${AUTHOR}`, "-v, --version")
  .option("--verbose", "show debug logs")
  .hook("preAction", (command) => {
    if (command.opts().verbose) setConsoleLevel("debug");
  })
  .addHelpText("beforeAll", () => (process.argv.length <= 2 || process.argv.includes("--help") || process.argv.includes("-h") ? banner() : ""))
  .addHelpText(
    "after",
    `
${c.bold("Quick start")}
  $ ${CLI_NAME} setup                     ${c.gray("# install into your agents + sign in")}
  $ ${CLI_NAME} ask "Explain this regex: ^(?=.*\\d).{8,}$" -p gemini
  $ ${CLI_NAME} review --diff -p chatgpt,gemini
  $ ${CLI_NAME} image "cozy cafe interior, morning light" -o public/hero.jpg --size 1920x1080

${c.gray(`Docs & issues: ${ISSUES_URL.replace(/\/issues$/, "")}`)}`,
  );

program.command("logout <account>")
  .description("clear one provider's browser storage; preserve known rate-limit cooldowns")
  .action(action(async (_signal, account: string) => out(JSON.stringify(await logoutAccount(account), null, 2))));

program.command("preflight")
  .description("local readiness report: policies, saved sessions and cooldowns (no browser or network)")
  .action(action(async () => out(JSON.stringify(readiness(), null, 2))));

program.command("handoff <prompt>")
  .description("prepare a manual handoff packet for a free AI website. Nothing is sent; you review and paste it yourself")
  .option("-p, --provider <id>", "which website you will use (default from config)")
  .option("-f, --file <paths>", "project files/folders to include", list)
  .option("-d, --diff", "include the uncommitted git diff")
  .option("--criteria <text...>", "acceptance criteria the answer must satisfy")
  .action(action(async (_signal, prompt: string, options: { provider?: string; file?: string[]; diff?: boolean; criteria?: string[] }) => {
    out(JSON.stringify(prepareHandoff({ provider: options.provider, prompt, files: options.file, includeGitDiff: options.diff, acceptanceCriteria: options.criteria, baseDir: process.cwd() }), null, 2));
  }));

program.command("import-handoff <id> <answerFile>")
  .description("import the answer you saved inside the project, if the sources are unchanged (output is untrusted advice)")
  .action(action(async (_signal, id: string, answerFile: string) => {
    out(JSON.stringify(importHandoff({ id, answerFile, baseDir: process.cwd() }), null, 2));
  }));

program.command("rate-limit <account> <resetAt>")
  .description("record a provider reset time (ISO timestamp with timezone); never shortens cooldowns")
  .action(action(async (_signal, account: string, resetAt: string) => out(JSON.stringify(reportRateLimit(account, resetAt), null, 2))));

program
  .command("setup")
  .description("guided setup: check your system and connect your coding agents (website sign-in only if you opt into browser mode)")
  .option("-y, --yes", "accept defaults without asking")
  .action(
    action(async (_signal, options: { yes?: boolean }) => {
      err(banner());
      const major = Number(process.versions.node.split(".")[0]);
      if (major < 20) throw new AiMorseError("INVALID_INPUT", `Node.js ${process.versions.node} is too old; install Node 20 or newer.`);
      ok(`Node.js ${process.versions.node}`);
      const mode = loadConfig().mode;
      ok(`Mode: ${mode}${mode === "manual_handoff" ? " (default: nothing is automated, no website login needed)" : ""}`);
      if (mode === "experimental_browser") {
        const browser = findBrowser();
        if (!browser) throw new AiMorseError("BROWSER_NOT_FOUND", "No Chrome / Edge / Brave / Chromium found.");
        ok(`Browser: ${browser.label} ${c.gray(browser.path)}`);
        info(c.bold("Attended sign-in comes first: the integration is written only after it succeeds"));
        const saved = options.yes || !process.stdin.isTTY ? [] : await inventoryWizard();
        const eligible = (saved.length ? saved : listProviders().flatMap((p) => listAccounts(p.id))).filter((account) => !loadConfig().safety.freeOnly || account.tier === "free");
        if (!eligible.length) throw new AiMorseError("NO_ACCOUNT", "Free-only mode needs at least one account you identified as free. Nothing was installed.", { hint: `Run \`${CLI_NAME} accounts add <provider> --plan free\`.` });
        await loginFlow({ accountIds: eligible.map((account) => account.id) }, { windowSec: 600 }, _signal);
      } else if (mode === "local_model") {
        try { const status = await checkLocalModel(_signal); (status.modelAvailable ? ok : warn)(`Local model ${status.model || "(not set)"} at ${status.endpoint}: ${status.modelAvailable ? "available" : "not available"}`); }
        catch (error) { warn(`Local model: ${toAiMorseError(error).message}`); }
      }
      info(c.bold("Connect your coding agents"));
      const entry = serverEntry();
      const detected = CLIENTS.filter((client) => client.detect());
      if (!detected.length) warn(`No supported agent detected. You can still use the CLI, or run \`${CLI_NAME} install --print\` for a config snippet.`);
      for (const client of detected) {
        if (!options.yes && !(await confirm(`  Add ${NAME} to ${c.bold(client.name)}?`))) continue;
        const result = client.apply(entry, "user", process.cwd(), false);
        (result.ok ? ok : warn)(`${client.name}: ${result.message}`);
      }
      err("");
      ok(c.bold("Setup complete. Restart your coding agent, then try asking it:"));
      err(c.gray('   "Prepare a manual handoff to review src"'));
    }),
  );

program
  .command("login")
  .description("sign in to AI sites (every saved account of these providers; default: chatgpt gemini)")
  .argument("[providers...]", "provider ids")
  .option("-a, --account <ids>", "specific account ids, e.g. chatgpt-2", list)
  .option("--plain", "open a normal browser window without the agent bridge (most compatible with Google sign-in)")
  .option("-w, --window <sec>", "how long to wait for sign-in", "600")
  .action(
    action(async (signal, providers: string[], options: { account?: string[]; plain?: boolean; window: string }) => {
      const target = options.account?.length ? { accountIds: options.account } : { providers: providers.length ? providers : ["chatgpt", "gemini"] };
      await loginFlow(target, { plain: options.plain, windowSec: Number(options.window) }, signal);
    }),
  );

const accounts = program.command("accounts").description("your AI accounts: list, set up, add, remove, sign in");

accounts
  .command("list", { isDefault: true })
  .description("list saved accounts and their status")
  .action(
    action(async () => {
      if (!inventoryConfirmed()) info(`Accounts not described yet — using one default account per site. Run \`${CLI_NAME} accounts setup\`.`);
      printAccounts(listProviders().flatMap((p) => listAccounts(p.id)));
    }),
  );

accounts
  .command("setup")
  .description("describe every account you own (saved permanently)")
  .action(
    action(async () => {
      if (!process.stdin.isTTY) throw new AiMorseError("INVALID_INPUT", `Run \`${CLI_NAME} accounts setup\` in an interactive terminal, or use \`${CLI_NAME} accounts add\`.`);
      await inventoryWizard();
    }),
  );

accounts
  .command("add")
  .description("add one account")
  .argument("<provider>", "provider id")
  .option("-t, --tier <plan>", "free / plus / pro / team. Leave unset if you are not sure: unknown plans are excluded in free-only mode")
  .option("--plan <plan>", "same as --tier")
  .option("-l, --label <name>", "a name you recognise")
  .action(
    action(async (_signal, provider: string, options: { tier?: string; plan?: string; label?: string }) => {
      const account = addAccount(getProvider(normalizeProviderId(provider)).id, normalizeTier(options.plan ?? options.tier), options.label);
      ok(`Added ${describeAccount(account)}. Sign in with: ${CLI_NAME} login --account ${account.id}`);
    }),
  );

accounts
  .command("remove")
  .description("remove an account (its saved sign-in stays in its window profile)")
  .argument("<id>", "account id, e.g. chatgpt-2")
  .action(
    action(async (_signal, id: string) => {
      if (!removeAccount(id)) throw new AiMorseError("INVALID_INPUT", `No saved account "${id}".`);
      ok(`Removed ${id}.`);
    }),
  );

accounts
  .command("login")
  .description("sign in to specific accounts with a time window (what agents use before big jobs)")
  .argument("[ids...]", "account ids (default: all)")
  .option("-w, --window <sec>", "sign-in window in seconds", "300")
  .action(
    action(async (signal, ids: string[], options: { window: string }) => {
      await loginFlow(ids.length ? { accountIds: ids } : {}, { windowSec: Number(options.window), force: false }, signal);
    }),
  );

program
  .command("plan")
  .description("size a job and see which accounts to use")
  .option("-i, --images <n>", "number of images", "0")
  .option("-r, --requests <n>", "number of AI requests", "0")
  .option("--heavy", "long reasoning / big context")
  .option("-p, --providers <ids>", "limit to these providers", list)
  .action(
    action(async (_signal, options: { images: string; requests: string; heavy?: boolean; providers?: string[] }) => {
      const plan = planWork({ images: Number(options.images), textRequests: Number(options.requests), heavy: options.heavy, providers: options.providers });
      out(plan.text);
    }),
  );

program
  .command("status")
  .description("show browser windows and which accounts are signed in")
  .option("--no-check", "do not open the sites to check sign-in")
  .action(
    action(async (_signal, options: { check: boolean }) => {
      for (const window of windowsInUse()) {
        const port = await runningBrowserPort(window);
        (port ? ok : info)(`Window ${window}: ${port ? `running (DevTools on 127.0.0.1:${port})` : "not running (starts automatically when needed)"}`);
      }
      const all = listProviders().flatMap((p) => listAccounts(p.id));
      if (options.check) {
        const status = new Status();
        status.start(`checking ${all.length} account(s) silently…`);
        await Promise.all(
          all.map(async (account) => {
            const state = await inspectLogin(getProvider(account.provider), account.window).catch(() => "unknown" as const);
            if (state === "logged_in") markReady(account.id);
            else if (state === "logged_out") updateAccount(account.id, { status: "logged_out" });
          }),
        );
        status.stop();
      }
      printAccounts(listProviders().flatMap((p) => listAccounts(p.id)));
      if (listProviders().flatMap((p) => listAccounts(p.id)).some((a) => a.status === "logged_out")) {
        info(`Sign in with: ${CLI_NAME} login --account <id>   (or ${CLI_NAME} accounts login)`);
      }
    }),
  );

program
  .command("ask")
  .description("ask one AI and print its answer (Markdown)")
  .argument("[prompt...]", 'the prompt ("-" or omit to read from stdin)')
  .option("-p, --provider <id>", "provider id (default from config)")
  .option("-f, --file <paths>", "files/directories to include as context (repeatable, comma-separated)", list)
  .option("-a, --attach <paths>", "files to upload as attachments (repeatable)", list)
  .option("-c, --continue <url>", "continue a conversation URL printed by a previous answer")
  .option("--private", "use a temporary chat where supported")
  .option("--account <id>", "use one specific account, e.g. chatgpt-2")
  .option("--heavy", "prefer your highest-plan account")
  .option("--share", "browser mode: confirm that the files/attachments you pass leave your computer for the website")
  .option("-t, --timeout <sec>", "max seconds to wait")
  .option("--json", "print JSON instead of Markdown")
  .action(
    action(async (signal, words: string[], options) => {
      const prompt = await promptFrom(words);
      const status = new Status();
      status.start("starting…");
      try {
        const result = await ask({
          provider: options.provider,
          prompt,
          files: options.file,
          attachments: options.attach,
          conversationUrl: options.continue,
          privateChat: options.private,
          accountId: options.account,
          heavy: options.heavy,
          shareContext: options.share,
          timeoutSec: options.timeout ? Number(options.timeout) : undefined,
          baseDir: process.cwd(),
          signal,
          onProgress: status.update,
        });
        status.stop();
        out(options.json ? JSON.stringify(result, null, 2) : formatAskResult(result));
      } finally {
        status.stop();
      }
    }),
  );

program
  .command("council")
  .description("ask several AIs the same question in parallel")
  .argument("[prompt...]", "the question")
  .option("-p, --providers <ids>", "comma-separated provider ids", list)
  .option("-f, --file <paths>", "files/directories to include as context", list)
  .option("--share", "browser mode: confirm that the files you pass leave your computer for the websites")
  .option("-t, --timeout <sec>", "max seconds to wait")
  .option("--json", "print JSON")
  .action(
    action(async (signal, words: string[], options) => {
      const prompt = await promptFrom(words);
      const status = new Status();
      status.start("asking the council…");
      try {
        const entries = await askCouncil({
          prompt,
          providers: options.providers,
          files: options.file,
          shareContext: options.share,
          timeoutSec: options.timeout ? Number(options.timeout) : undefined,
          baseDir: process.cwd(),
          signal,
          onProgress: status.update,
        });
        status.stop();
        out(options.json ? JSON.stringify(entries, null, 2) : formatCouncil(entries));
        if (entries.every((e) => !e.ok)) process.exitCode = 1;
      } finally {
        status.stop();
      }
    }),
  );

program
  .command("review")
  .description("second opinion: code review, plan, debug, security, architecture or tests")
  .argument("[files...]", "files or directories to review")
  .addOption(new Option("-k, --task <task>", "what kind of review").choices(REVIEW_TASKS).default("review"))
  .option("-d, --diff", "include uncommitted git changes")
  .option("-q, --question <text>", "what to focus on / plan text / error message")
  .option("-p, --providers <ids>", "reviewer provider ids, comma-separated", list)
  .option("--share", "browser mode: confirm that the files/diff leave your computer for the website")
  .option("-t, --timeout <sec>", "max seconds to wait")
  .option("--json", "print JSON")
  .action(
    action(async (signal, files: string[], options) => {
      const status = new Status();
      status.start("preparing review…");
      try {
        const entries = await secondOpinion({
          task: options.task as ReviewTask,
          question: options.question,
          files,
          includeGitDiff: options.diff,
          providers: options.providers,
          shareContext: options.share,
          timeoutSec: options.timeout ? Number(options.timeout) : undefined,
          baseDir: process.cwd(),
          signal,
          onProgress: status.update,
        });
        status.stop();
        out(options.json ? JSON.stringify(entries, null, 2) : formatCouncil(entries));
        if (entries.every((e) => !e.ok)) process.exitCode = 1;
      } finally {
        status.stop();
      }
    }),
  );

program
  .command("image")
  .description("generate an image and save it at an exact size")
  .argument("<prompt...>", "image description")
  .requiredOption("-o, --out <path>", "output file (.png .jpg .jpeg .webp)")
  .option("-s, --size <WxH>", "exact size, e.g. 1536x1024")
  .option("--aspect <ratio>", "aspect ratio, e.g. 16:9 (when --size is not given)")
  .addOption(new Option("--fit <mode>", "how to reach the exact size").choices(["cover", "contain", "fill", "none"]))
  .option("-p, --provider <id>", 'provider id or "auto" (fallback chain)', "auto")
  .option("-r, --ref <paths>", "reference image(s) to upload", list)
  .option("--overwrite", "replace an existing file")
  .option("--share", "confirm that reference images leave your computer for the website")
  .option("--account <id>", "use one specific account, e.g. gemini-2")
  .option("-t, --timeout <sec>", "max seconds to wait")
  .option("--json", "print JSON")
  .action(
    action(async (signal, words: string[], options) => {
      const size = parseSize(options.size);
      if (options.size && !size) throw new AiMorseError("INVALID_INPUT", `Invalid --size "${options.size}". Use WIDTHxHEIGHT, e.g. 1536x1024.`);
      const status = new Status();
      status.start("starting…");
      try {
        const result = await generateImage({
          prompt: words.join(" "),
          outputPath: options.out,
          baseDir: process.cwd(),
          provider: options.provider,
          width: size?.width,
          height: size?.height,
          aspectRatio: options.aspect,
          fit: options.fit,
          references: options.ref,
          overwrite: options.overwrite,
          shareContext: options.share,
          accountId: options.account,
          timeoutSec: options.timeout ? Number(options.timeout) : undefined,
          signal,
          onProgress: status.update,
        });
        status.stop();
        if (options.json) out(JSON.stringify(result, null, 2));
        else {
          ok(`Saved ${c.bold(result.path)}`);
          info(`${result.width}×${result.height} ${result.format.toUpperCase()} · ${(result.bytes / 1024).toFixed(0)} KB · ${result.providerName}${result.account ? ` [${result.account}]` : ""} · ${Math.round(result.durationMs / 1000)}s`);
          for (const warning of result.warnings) warn(warning);
          out(result.path);
        }
      } finally {
        status.stop();
      }
    }),
  );

program
  .command("batch")
  .description("generate every image in a manifest (IMAGE-PROMPTS.md or .json) — resumable")
  .argument("<manifest>", "path to the manifest")
  .option("-p, --provider <id>", 'provider for all items ("auto" = fallback chain)', "auto")
  .option("--share", "confirm that reference images leave your computer for the website")
  .option("--dry-run", "only show what would be generated")
  .option("--json", "print the summary as JSON")
  .action(
    action(async (signal, manifest: string, options) => {
      const file = resolvePath(manifest, process.cwd());
      const items = parseManifest(file);
      info(`${items.length} images in ${path.basename(file)} ${c.gray("(existing files are skipped)")}`);
      const summary = await runBatch(items, {
        baseDir: process.cwd(),
        shareContext: options.share,
        provider: options.provider,
        dryRun: options.dryRun,
        signal,
        failedLog: path.join(path.dirname(file), `${NAME}-failed.log`),
        onProgress: (message) => err(`${c.gray(new Date().toISOString().slice(11, 19))} ${message}`),
      });
      if (options.json) out(JSON.stringify(summary, null, 2));
      else out(formatBatchSummary(summary));
      if (summary.failed || summary.stoppedReason) process.exitCode = 1;
    }),
  );

program
  .command("providers")
  .description("list supported AI providers and their capabilities")
  .action(
    action(async () => {
      for (const p of listProviders()) {
        const caps = Object.entries(p.capabilities)
          .filter(([, on]) => on)
          .map(([name]) => name)
          .join(", ");
        out(`${p.id.padEnd(12)} ${p.name.padEnd(12)} ${caps.padEnd(20)} ${p.stability}`);
      }
    }),
  );

program
  .command("install")
  .description("add aimorse to your coding agents (Claude Code, Cursor, Codex, Antigravity, Gemini CLI, VS Code, Windsurf, Claude Desktop)")
  .argument("[clients...]", `client ids: ${CLIENTS.map((client) => client.id).join(", ")} (default: all detected)`)
  .option("--project", "write project-level config in the current folder instead of user-level")
  .option("--all", "install into every supported client, detected or not")
  .option("--npx", "launch via npx instead of this installation's absolute path")
  .option("--dry-run", "show what would change")
  .option("--print", "just print a generic MCP config snippet")
  .action(
    action(async (_signal, clients: string[], options) => {
      const entry = serverEntry(options.npx);
      if (options.print) {
        out(genericConfigSnippet(entry));
        return;
      }
      const unknown = clients.filter((id) => !CLIENTS.some((client) => client.id === id));
      if (unknown.length) throw new AiMorseError("INVALID_INPUT", `Unknown client(s): ${unknown.join(", ")}. Known: ${CLIENTS.map((x) => x.id).join(", ")}`);
      const targets = clients.length ? CLIENTS.filter((client) => clients.includes(client.id)) : options.all ? CLIENTS : CLIENTS.filter((client) => client.detect());
      if (!targets.length) {
        warn("No supported coding agent detected. Name one explicitly (e.g. `aimorse install cursor`) or use --print.");
        return;
      }
      const scope: Scope = options.project ? "project" : "user";
      // Integration config is written only after any required attended sign-in has actually succeeded.
      if (!options.dryRun && loadConfig().mode === "experimental_browser") await loginFlow({ providers: [loadConfig().defaults.textProvider] }, { force: true }, _signal);
      info(`Server command: ${c.gray([entry.command, ...entry.args].join(" "))}`);
      let anyOk = false;
      for (const client of targets) {
        const result = client.apply(entry, scope, process.cwd(), Boolean(options.dryRun));
        anyOk ||= result.ok;
        (result.ok ? ok : warn)(`${client.name}: ${result.message}`);
      }
      if (anyOk && !options.dryRun) info("Restart your agent (or reload its MCP servers) to pick up aimorse.");
    }),
  );

program
  .command("uninstall")
  .description("remove aimorse from your coding agents' MCP config")
  .argument("[clients...]", "client ids (default: all)")
  .option("--project", "remove from project-level config in the current folder")
  .action(
    action(async (_signal, clients: string[], options) => {
      const targets = clients.length ? CLIENTS.filter((client) => clients.includes(client.id)) : CLIENTS;
      for (const client of targets) {
        const result = client.apply(null, options.project ? "project" : "user", process.cwd(), false);
        if (result.action !== "unchanged") (result.ok ? ok : warn)(`${client.name}: ${result.message}`);
      }
      info(`Saved sign-ins were not touched. Remove one provider's data with \`${CLI_NAME} logout <account>\`, or a whole browser profile with \`${CLI_NAME} profile remove <window> --yes\`.`);
    }),
  );

program
  .command("doctor")
  .description("diagnose your setup")
  .action(
    action(async () => {
      err(banner());
      const major = Number(process.versions.node.split(".")[0]);
      (major >= 20 ? ok : bad)(`Node.js ${process.versions.node} ${major >= 20 ? "" : "(need 20+)"}`);
      try {
        const browser = findBrowser();
        if (browser) {
          ok(`Browser: ${browser.label} ${c.gray(browser.path)}`);
          if (browser.isSnap) warn("Snap-packaged browser: if it fails to start, set AIMORSE_HOME to a non-hidden folder (e.g. ~/aimorse-data).");
        } else bad("No Chrome / Edge / Brave / Chromium found — install one or set AIMORSE_BROWSER_PATH.");
      } catch (error) {
        bad(toAiMorseError(error).message);
      }
      try {
        fs.mkdirSync(paths.home, { recursive: true });
        fs.accessSync(paths.home, fs.constants.W_OK);
        ok(`Data folder: ${paths.home}`);
      } catch {
        bad(`Data folder not writable: ${paths.home} (set AIMORSE_HOME)`);
      }
      try {
        loadConfig(true);
        ok(`Config: ${fs.existsSync(paths.config) ? paths.config : `defaults (create one with \`${CLI_NAME} config --init\`)`}`);
      } catch (error) {
        bad(toAiMorseError(error).message);
      }
      const port = await runningBrowserPort();
      info(`${CLI_NAME} browser: ${port ? `running on 127.0.0.1:${port}` : "not running (starts on demand)"}`);
      const saved = listProviders().flatMap((p) => listAccounts(p.id));
      info(`Accounts: ${inventoryConfirmed() ? `${saved.length} saved` : "default (run `aimorse accounts setup` to add several)"} — see \`${CLI_NAME} accounts\``);
      err("");
      info(c.bold("Coding agents"));
      for (const client of CLIENTS) {
        const detected = client.detect();
        const preview = client.apply(serverEntry(), "user", process.cwd(), true);
        if (!detected) err(`  ${c.gray("–")} ${client.name} ${c.gray("not detected")}`);
        else if (preview.action === "unchanged") ok(`${client.name}: connected`);
        else warn(`${client.name}: detected, not connected — run \`${CLI_NAME} install ${client.id}\``);
      }
      err(c.gray(`\nLogs: ${path.join(paths.logs, "aimorse.log")} · Debug screenshots: ${paths.debug}`));
    }),
  );

program
  .command("config")
  .description("show or create the config file (selectors, defaults, custom providers)")
  .option("--init", "create a commented config file")
  .option("--path", "print the config path only")
  .action(
    action(async (_signal, options: { init?: boolean; path?: boolean }) => {
      if (options.path) return out(paths.config);
      if (options.init) {
        const result = writeConfigTemplate(false);
        (result.created ? ok : info)(`${result.created ? "Created" : "Already exists:"} ${result.path}`);
        return;
      }
      out(JSON.stringify(loadConfig(), null, 2));
    }),
  );

program
  .command("jobs")
  .description("list background jobs started by agents, or show one")
  .argument("[id]", "job id")
  .action(
    action(async (_signal, id?: string) => {
      if (id) {
        const record = getJob(id);
        if (!record) throw new AiMorseError("INVALID_INPUT", `Unknown job ${id}`);
        out(formatJob(record));
        return;
      }
      const jobs = listJobs(20);
      if (!jobs.length) return info("No jobs yet.");
      for (const job of jobs) out(`${job.id}  ${job.state.padEnd(9)} ${job.kind.padEnd(22)} ${job.title}`);
    }),
  );

program
  .command("open")
  .description("open the aimorse browser window (e.g. to check a provider or solve a CAPTCHA)")
  .argument("[provider]", "provider to open")
  .option("-w, --window <n>", "account window number", "1")
  .action(
    action(async (_signal, provider: string | undefined, options: { window: string }) => {
      const window = Math.max(1, Number(options.window) || 1);
      const url = provider ? getProvider(provider).homepage : pathToFileURL(startPagePath(window)).href;
      await openTab(url, window);
      ok(`Opened ${provider ?? NAME} in ${CLI_NAME} window ${window}.`);
    }),
  );

program
  .command("stop")
  .description("close all aimorse browser windows (sign-ins stay saved)")
  .action(
    action(async () => {
      const stopped = await stopWindows(windowsInUse());
      (stopped.length ? ok : info)(stopped.length ? `Browser closed (window${stopped.length > 1 ? "s" : ""} ${stopped.join(", ")}).` : "Browser was not running.");
    }),
  );

program
  .command("mcp")
  .description("start the MCP server on stdio (this is what your coding agent runs)")
  .action(async () => {
    const { startMcpServer } = await import("./mcp/server.js");
    await startMcpServer();
  });


// ---------------------------------------------------------------- concurrency, submissions, privacy

program
  .command("locks")
  .description("diagnose lock files; recover provably orphaned ones (a live or ambiguous lock is never taken over)")
  .option("--recover", "remove locks whose owner process provably no longer exists")
  .option("--force-ambiguous", "also remove locks with a missing/unreadable owner record (only if you are sure nothing is running)")
  .action(action(async (_signal, options: { recover?: boolean; forceAmbiguous?: boolean }) => {
    const locks = listLocks();
    if (!locks.length) return info("No locks.");
    for (const file of locks) {
      const diagnosis = options.recover ? recoverLease(file, { force: options.forceAmbiguous }).diagnosis : diagnoseLease(file);
      const line = `${path.relative(paths.home, file)}  ${diagnosis.state}  ${c.gray(diagnosis.reason)}`;
      (diagnosis.state === "held" ? info : diagnosis.state === "free" ? ok : warn)(line);
    }
    if (!options.recover && locks.some((l) => ["orphan", "ambiguous"].includes(diagnoseLease(l).state))) info(`Recover with: ${CLI_NAME} locks --recover`);
  }));

const submissions = program.command("submissions").description("requests that may already have reached a website (never retried automatically)");
submissions.command("list", { isDefault: true }).action(action(async () => {
  const all = listSubmissions();
  if (!all.length) return info("No submission records.");
  for (const r of all.slice(0, 50)) out(`${r.id}  ${r.state.padEnd(20)} ${r.provider}/${r.account}  ${r.startedAt}${r.conversationUrl ? "  " + r.conversationUrl : ""}`);
}));
submissions.command("resolve <id>")
  .description("record what you found after inspecting the existing conversation")
  .option("--received", "the answer/image was produced; do not resend")
  .option("--not-sent", "the provider never received it; allow sending again")
  .action(action(async (_signal, id: string, options: { received?: boolean; notSent?: boolean }) => {
    if (!!options.received === !!options.notSent) throw new AiMorseError("INVALID_INPUT", "Choose exactly one of --received or --not-sent.");
    out(JSON.stringify(resolveSubmission(id, options.received ? "received" : "not_sent"), null, 2));
  }));

const privacy = program.command("privacy").description("what is stored locally, retention and deletion");
privacy.command("status", { isDefault: true }).action(action(async () => out(JSON.stringify(privacyStatus(), null, 2))));
privacy.command("clean")
  .description("delete handoffs, jobs, debug files, logs and temporary copies older than the retention period")
  .option("--days <n>", "override retention days")
  .option("--everything", "delete all of it regardless of age")
  .option("--only <areas...>", "limit to: handoffs jobs debug logs tmp submissions")
  .option("--dry-run", "show what would be deleted")
  .action(action(async (_signal, options: { days?: string; everything?: boolean; only?: string[]; dryRun?: boolean }) =>
    out(JSON.stringify(privacyClean({ olderThanDays: options.days ? Number(options.days) : undefined, everything: options.everything, only: options.only, dryRun: options.dryRun }), null, 2))));
privacy.command("tighten").description("restrict existing artifacts to your OS user (chmod 600/700; icacls on Windows)")
  .action(action(async () => out(JSON.stringify(privacyTighten(), null, 2))));

program.command("profile <verb> <window>")
  .description("`profile remove <window> --yes` deletes a dedicated browser profile (all its sign-ins). Separate from logout")
  .option("--yes", "confirm deletion")
  .action(action(async (_signal, verb: string, window: string, options: { yes?: boolean }) => {
    if (verb !== "remove") throw new AiMorseError("INVALID_INPUT", "Only `profile remove <window> --yes` is supported.");
    out(JSON.stringify(await removeProfile(Number(window), Boolean(options.yes)), null, 2));
  }));

// ---------------------------------------------------------------- local model

const local = program.command("local").description("local-model adapter (Ollama-style loopback endpoint; never downloads models)");
local.command("check", { isDefault: true }).action(action(async (signal) => out(JSON.stringify(await checkLocalModel(signal), null, 2))));
local.command("ask [prompt...]").description("ask the local model (works with mode local_model)")
  .action(action(async (signal, words: string[]) => {
    if (loadConfig().mode !== "local_model") throw new AiMorseError("POLICY_BLOCKED", 'Set "mode": "local_model" in the config first.');
    const result = await askLocalModel({ prompt: await promptFrom(words), signal, onProgress: (m) => err(c.gray(m)) });
    out(result.answer);
  }));

// ---------------------------------------------------------------- development workflows

program.command("evidence <spec>")
  .description("run an evidence ledger from a JSON spec: { title, requirements:[{id,text,checks}], checks:[{id,command,args}] }")
  .action(action(async (signal, spec: string) => {
    const parsed = JSON.parse(fs.readFileSync(resolvePath(spec, process.cwd()), "utf8"));
    const { ledger, jsonPath, markdownPath } = await runLedger({ ...parsed, baseDir: process.cwd(), signal });
    out(JSON.stringify({ counts: ledger.counts, sourceStable: ledger.source.stable, jsonPath, markdownPath }, null, 2));
    if (ledger.counts.failed) process.exitCode = 1;
  }));

program.command("repro <spec>")
  .description("reproduce a bug on a local dev server from a JSON spec { title, url, steps:[...] }; --phase before|after")
  .option("--phase <phase>", "before (record the failure) or after (verify the fix)", "before")
  .action(action(async (signal, spec: string, options: { phase: "before" | "after" }) => {
    const parsed = JSON.parse(fs.readFileSync(resolvePath(spec, process.cwd()), "utf8")) as { title: string; url: string; steps: Step[] };
    const result = await reproduce({ ...parsed, phase: options.phase, baseDir: process.cwd(), signal });
    out(JSON.stringify({ verdict: result.verdict, ok: result.run.ok, failedStep: result.run.failedStep, events: result.run.events, specPath: result.specPath, reportPath: result.reportPath }, null, 2));
  }));

const design = program.command("design").description("design inspiration workbench: one selected element per reference site");
design.command("capture <url> <selector>").requiredOption("--reason <text>", "why this element is worth borrowing from")
  .option("--note <text...>", "behavior notes").option("--replace", "replace the existing pick for this site").option("--width <px>", "viewport width", "1280")
  .action(action(async (signal, url: string, selector: string, options: { reason: string; note?: string[]; replace?: boolean; width: string }) =>
    out(JSON.stringify(await capturePick({ url, selector, reason: options.reason, behaviorNotes: options.note, replace: options.replace, viewportWidth: Number(options.width), baseDir: process.cwd(), signal }), null, 2))));
design.command("list").action(action(async () => out(JSON.stringify(listPicks(process.cwd()).map((p) => ({ id: p.id, site: p.site, selector: p.selector, reason: p.reason })), null, 2))));
design.command("export").option("-o, --out <dir>", "output folder inside the project")
  .action(action(async (_signal, options: { out?: string }) => out(JSON.stringify(exportWorkbench({ baseDir: process.cwd(), outputDir: options.out }), null, 2))));

program.action(() => {
  program.outputHelp();
});

program.parseAsync(process.argv).catch((error) => fail(error));
