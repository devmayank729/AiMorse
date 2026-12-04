import { inventoryConfirmed, listAccounts, recentlyVerified, statusLabel, TIER_RANK, type Account } from "../core/accounts.js";
import { loadConfig } from "../core/config.js";
import { NAME } from "../core/constants.js";
import { getProvider, listProviders, normalizeProviderId } from "../providers/registry.js";

export interface WorkEstimate {
  images?: number;
  textRequests?: number;
  /** Long reasoning / large context work: prefer higher plans. */
  heavy?: boolean;
  /** Restrict to these providers (default: configured image chain / text provider). */
  providers?: string[];
}

export interface PlannedAccount {
  account: Account;
  kind: "image" | "text";
  capacity: number;
  status: string;
  needsCheck: boolean;
}

export interface WorkPlan {
  size: "small" | "medium" | "large";
  inventoryConfirmed: boolean;
  accounts: PlannedAccount[];
  /** Accounts without a verified attended sign-in. They need `aimorse login <account>` while the user is present. */
  toPrepare: string[];
  capacity: { images: number; text: number };
  shortfall: { images: number; text: number };
  etaMinutes: { planned: number; oneAccount: number };
  userMessage: string;
  nextStep: string;
  text: string;
}

const SECONDS_PER_IMAGE = 80;
const SECONDS_PER_TEXT = 45;
const SECONDS_PER_HEAVY_TEXT = 150;

function capacityOf(account: Account, kind: "image" | "text"): number {
  const table = loadConfig().accounts.capacity[kind];
  return table[account.tier] ?? table.unknown ?? 10;
}

function statusRank(account: Account): number {
  if (account.status === "limited" || account.status === "pending_login") return 3;
  if (recentlyVerified(account)) return 0;
  if (account.status === "logged_out") return 2;
  return 1;
}

function choose(
  accounts: Account[],
  units: number,
  kind: "image" | "text",
  providerOrder: string[],
  heavy: boolean,
  maxParallel: number,
  perAccount: number,
): Account[] {
  if (units <= 0 || !accounts.length) return [];
  const sorted = [...accounts].sort((a, b) => {
    const status = statusRank(a) - statusRank(b);
    if (status) return status;
    if (heavy) {
      const tier = TIER_RANK[b.tier] - TIER_RANK[a.tier];
      if (tier) return tier;
    }
    const order = providerOrder.indexOf(a.provider) - providerOrder.indexOf(b.provider);
    if (order) return order;
    return capacityOf(b, kind) - capacityOf(a, kind);
  });
  const usable = sorted.filter((a) => a.status !== "pending_login" && !(a.status === "limited" && a.limitedUntil && Date.parse(a.limitedUntil) > Date.now()));
  const parallel = Math.max(1, Math.min(maxParallel, Math.ceil(units / perAccount)));
  const picked: Account[] = [];
  let capacity = 0;
  for (const account of usable) {
    if (picked.length >= parallel && capacity >= units * 1.15) break;
    picked.push(account);
    capacity += capacityOf(account, kind);
  }
  return picked;
}

/**
 * Sizes a job and recommends which of the user's accounts to use. Capacities are rough planning
 * numbers (editable in config); real limits are detected live and accounts rotate automatically.
 */
export function planWork(estimate: WorkEstimate): WorkPlan {
  const config = loadConfig();
  const images = Math.max(0, Math.round(estimate.images ?? 0));
  const textRequests = Math.max(0, Math.round(estimate.textRequests ?? 0));
  const heavy = Boolean(estimate.heavy);
  const requested = estimate.providers?.map(normalizeProviderId) ?? [];
  const known = listProviders();

  const imageProviders = (requested.length ? requested : config.defaults.imageProviders.map(normalizeProviderId)).filter((id) =>
    known.some((p) => p.id === id && p.capabilities.image),
  );
  const textProviders = (requested.length ? requested : [normalizeProviderId(config.defaults.textProvider)]).filter((id) =>
    known.some((p) => p.id === id && p.capabilities.text),
  );

  // The same free-only / cooldown rules as admission: unknown plans are excluded unless the user said they are free.
  const excluded: string[] = [];
  const allowed = (account: Account) => {
    const free = !config.safety.freeOnly || account.tier === "free";
    if (!free) excluded.push(`${account.id} (${account.tier === "unknown" ? "plan not identified as free" : `${account.tier} plan`})`);
    return free;
  };
  const imageAccounts = imageProviders.flatMap((id) => listAccounts(id)).filter(allowed);
  const textAccounts = textProviders.flatMap((id) => listAccounts(id)).filter(allowed);
  const maxParallel = config.pacing.maxParallelAccounts;

  const unique = excluded.filter((value, index) => excluded.indexOf(value) === index);
  const pickedImages = choose(imageAccounts, images, "image", imageProviders, false, maxParallel, 5);
  const pickedText = choose(textAccounts, textRequests, "text", textProviders, heavy, maxParallel, heavy ? 3 : 8);

  const planned: PlannedAccount[] = [];
  for (const account of pickedImages) {
    planned.push({ account, kind: "image", capacity: capacityOf(account, "image"), status: statusLabel(account), needsCheck: !recentlyVerified(account) });
  }
  for (const account of pickedText) {
    if (planned.some((p) => p.account.id === account.id)) continue;
    planned.push({ account, kind: "text", capacity: capacityOf(account, "text"), status: statusLabel(account), needsCheck: !recentlyVerified(account) });
  }

  const totalImageCapacity = imageAccounts.filter((a) => a.status !== "limited").reduce((sum, a) => sum + capacityOf(a, "image"), 0);
  const totalTextCapacity = textAccounts.filter((a) => a.status !== "limited").reduce((sum, a) => sum + capacityOf(a, "text"), 0);
  const shortfall = { images: Math.max(0, images - totalImageCapacity), text: Math.max(0, textRequests - totalTextCapacity) };

  const textSeconds = heavy ? SECONDS_PER_HEAVY_TEXT : SECONDS_PER_TEXT;
  const plannedEta =
    (Math.ceil(images / Math.max(1, pickedImages.length)) * SECONDS_PER_IMAGE +
      Math.ceil(textRequests / Math.max(1, pickedText.length)) * textSeconds) /
    60;
  const singleEta = (images * SECONDS_PER_IMAGE + textRequests * textSeconds) / 60;

  const size: WorkPlan["size"] = images <= 3 && textRequests <= 5 ? "small" : images <= 15 && textRequests <= 20 ? "medium" : "large";
  const confirmed = inventoryConfirmed();
  const toPrepare = planned.filter((p) => p.needsCheck).map((p) => p.account.id);

  const name = (id: string) => {
    try {
      return getProvider(id).name;
    } catch {
      return id;
    }
  };
  const describe = (p: PlannedAccount) =>
    `${name(p.account.provider)} #${p.account.window}${p.account.label ? ` "${p.account.label}"` : ""} (${p.account.tier === "unknown" ? "plan unknown" : p.account.tier}, ${p.needsCheck ? "sign-in will be checked" : "signed in"})`;

  const work = [images ? `${images} image${images > 1 ? "s" : ""}` : "", textRequests ? `${textRequests} AI request${textRequests > 1 ? "s" : ""}` : ""]
    .filter(Boolean)
    .join(" and ");
  const speedup =
    planned.length > 1 && singleEta - plannedEta >= 2
      ? ` in parallel (about ${Math.ceil(plannedEta)} min instead of ${Math.ceil(singleEta)} min)`
      : plannedEta >= 1
        ? ` (about ${Math.ceil(plannedEta)} min)`
        : "";
  let userMessage: string;
  if (!planned.length) {
    userMessage = `This job (${work || "no work given"}) has no usable account right now. Add an account or wait for limits to reset.`;
  } else {
    userMessage = `This job is ${work}. I'll use ${planned.length} account${planned.length > 1 ? "s" : ""}${speedup}: ${planned.map(describe).join("; ")}.`;
    if (toPrepare.length) {
      userMessage += ` ${toPrepare.join(", ")} still need an attended sign-in: run \`aimorse login <account>\` yourself first. ${NAME} never opens login windows during unattended work.`;
    }
  }
  if (shortfall.images || shortfall.text) {
    userMessage += ` Rough planning guess (NOT live quota; providers do not publish it): about ${totalImageCapacity ? `${totalImageCapacity} images` : ""}${totalImageCapacity && totalTextCapacity && textRequests ? " / " : ""}${textRequests ? `${totalTextCapacity} requests` : ""} per ~3 hours, so part of the work may have to wait for a limit to reset. AiMoRSE will pause rather than switch accounts to get around a limit.`;
  }

  let nextStep: string;
  if (config.mode !== "experimental_browser") {
    nextStep = config.mode === "local_model"
      ? "Mode is local_model: no accounts are involved. Use ask_ai; run local_model_check first."
      : 'Mode is manual_handoff: no accounts are involved. Use prepare_handoff, paste into the free website yourself, then import_handoff. (Website automation needs mode "experimental_browser".)';
  } else if (!confirmed && size !== "small") {
    nextStep = "Ask the user once which accounts they own and the plan of each (free / plus / pro / team), and save it with account_setup. Plans that are not identified as free are excluded while safety.freeOnly is true.";
  } else if (toPrepare.length) {
    nextStep = `The user must run \`aimorse login <account>\` for: ${toPrepare.join(", ")}. Do not start unattended work for them until that is done.`;
  } else if (planned.length) {
    nextStep = "All recommended accounts have a verified sign-in. Start; work pauses with NEEDS_AUTH, NEEDS_HUMAN or RATE_LIMITED if something changes.";
  } else {
    nextStep = "No eligible accounts. Use prepare_handoff, or ask the user to identify an account they own as free.";
  }

  const lines = [
    `Job size: ${size}${work ? ` — ${work}` : ""}.`,
    confirmed ? "" : "Account inventory: not provided yet (using the default single account per site).",
    unique.length ? `Excluded by free-only policy: ${unique.join(", ")}.` : "",
    "Recommended accounts (capacity = rough planning guess, not live quota):",
    ...(planned.length ? planned.map((p) => `- ${p.account.id} · ${p.kind} · ${p.account.tier} · capacity ≈${p.capacity}/3h · ${p.status}`) : ["- none"]),
    `Estimated time: ≈${Math.max(1, Math.ceil(plannedEta))} min with this plan (≈${Math.max(1, Math.ceil(singleEta))} min on one account).`,
    shortfall.images || shortfall.text
      ? `Capacity warning: about ${shortfall.images ? `${shortfall.images} images` : ""}${shortfall.images && shortfall.text ? " and " : ""}${shortfall.text ? `${shortfall.text} requests` : ""} exceed what these accounts can likely do in ~3 h.`
      : "",
    "",
    `Message for the user: ${userMessage}`,
    "",
    `Next step: ${nextStep}`,
  ].filter((line, index, all) => line !== "" || all[index - 1] !== "");

  return {
    size,
    inventoryConfirmed: confirmed,
    accounts: planned,
    toPrepare,
    capacity: { images: totalImageCapacity, text: totalTextCapacity },
    shortfall,
    etaMinutes: { planned: Math.ceil(plannedEta), oneAccount: Math.ceil(singleEta) },
    userMessage,
    nextStep,
    text: lines.join("\n"),
  };
}
