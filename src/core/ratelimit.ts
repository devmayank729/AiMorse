/**
 * Interprets a usage-limit message from a TRUSTED provider signal (an HTTP 429 with Retry-After, or text inside
 * a site error banner / toast). Assistant answer text is never passed here: a coding assistant may discuss
 * "rate limits" without being limited.
 *
 * The parser never invents precision: when the message carries no reset time, or a clock time without a time zone,
 * the result says so (`confidence`), and callers must tell the user rather than present a quota as known.
 */

export type LimitKind = "relative" | "absolute" | "retry-after" | "daily" | "weekly" | "unknown";
export type LimitConfidence = "high" | "low" | "none";

export interface LimitInfo {
  kind: LimitKind;
  /** Reset instant when one could be derived. */
  until?: Date;
  /** high: explicit duration or explicit time zone. low: assumed local time zone. none: no reset time found. */
  confidence: LimitConfidence;
  /** Plain-language note about how the result was derived or why it is uncertain. */
  note: string;
}

const MS = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000 };
const MAX_RELATIVE_MS = 14 * MS.day;

/** Unit vocabulary (English plus common localised forms). Best effort; unknown wording yields `unknown`. */
const UNIT_WORDS: Array<[RegExp, number]> = [
  [/^(?:d|day|days|dia|dias|jour|jours|tag|tage|tagen|giorno|giorni|dag|dagen|день|дня|дней|天|日|일)$/i, MS.day],
  [/^(?:h|hr|hrs|hour|hours|hora|horas|heure|heures|stunde|stunden|std|ora|ore|uur|uren|час|часа|часов|小时|時間|时|시간)$/i, MS.hour],
  [/^(?:m|min|mins|minute|minutes|minuto|minutos|minuten|minuti|minuut|минут|минуты|минуту|分钟|分鐘|分|分間|분)$/i, MS.minute],
  [/^(?:s|sec|secs|second|seconds|segundo|segundos|seconde|secondes|sekunde|sekunden|secondo|secondi|seconden|секунд|секунды|秒|초)$/i, MS.second],
];

function unitMs(word: string): number | undefined {
  return UNIT_WORDS.find(([pattern]) => pattern.test(word))?.[1];
}

/** Sums every "<number> <unit>" pair: "2 hours 30 minutes", "1h 20m", "dans 2 heures", "2 Stunden". */
function parseDuration(text: string): number {
  let total = 0;
  for (const match of text.matchAll(/(\d+(?:[.,]\d+)?)\s*([\p{L}]{1,12}|分钟|分鐘|[天日时分秒분초])/gu)) {
    const unit = unitMs(match[2]);
    if (unit) total += Number(match[1].replace(",", ".")) * unit;
  }
  return Math.round(total);
}

/** Retry-After header: delta-seconds or an HTTP date. */
export function parseRetryAfter(value: string | undefined, now = new Date()): LimitInfo | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * MS.second;
    if (ms > 0 && ms <= MAX_RELATIVE_MS) return { kind: "retry-after", until: new Date(now.getTime() + ms), confidence: "high", note: "Retry-After header from the provider" };
  }
  const date = Date.parse(trimmed);
  if (Number.isFinite(date) && date > now.getTime() && date - now.getTime() <= MAX_RELATIVE_MS) {
    return { kind: "retry-after", until: new Date(date), confidence: "high", note: "Retry-After date from the provider" };
  }
  return undefined;
}

// ------------------------------------------------------------------ time zones

/** Fixed-offset abbreviations. CST, IST and BST are ambiguous worldwide and are deliberately absent. */
const ZONE_ABBREVIATIONS: Record<string, number> = {
  UTC: 0, GMT: 0, Z: 0, UT: 0, PST: -8, PDT: -7, MST: -7, MDT: -6, CDT: -5, EST: -5, EDT: -4, AKST: -9, AKDT: -8, HST: -10,
  CET: 1, CEST: 2, EET: 2, EEST: 3, WET: 0, WEST: 1, MSK: 3, JST: 9, KST: 9, AEST: 10, AEDT: 11, NZST: 12, NZDT: 13, SGT: 8, HKT: 8, PKT: 5,
};
const AMBIGUOUS_ZONES = new Set(["CST", "IST", "BST", "SST", "AST"]);

/** UTC offset (ms) of an IANA zone at an instant, via Intl. */
function zoneOffsetMs(zone: string, at: Date): number | undefined {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at);
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
    return asUtc - Math.floor(at.getTime() / 1000) * 1000;
  } catch { return undefined; }
}

function wallClockToUtc(y: number, mo: number, d: number, h: number, mi: number, offset: { fixedHours?: number; zone?: string }): Date | undefined {
  const naive = Date.UTC(y, mo, d, h, mi, 0);
  if (offset.fixedHours !== undefined) return new Date(naive - offset.fixedHours * MS.hour);
  if (offset.zone) {
    const first = zoneOffsetMs(offset.zone, new Date(naive));
    if (first === undefined) return undefined;
    const second = zoneOffsetMs(offset.zone, new Date(naive - first)) ?? first;
    return new Date(naive - second);
  }
  return new Date(y, mo, d, h, mi, 0, 0); // local time zone of this computer
}

function parseClock(text: string): { hour: number; minute: number } | undefined {
  const match = text.match(/(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?\b|\b([01]?\d|2[0-3]):([0-5]\d)\b|\b(\d{1,2})\s*h\s*([0-5]\d)?\b/i);
  if (!match) return undefined;
  if (match[3]) {
    let hour = Number(match[1]) % 12;
    if (match[3].toLowerCase() === "p") hour += 12;
    return { hour, minute: Number(match[2] ?? 0) };
  }
  if (match[4] !== undefined) return { hour: Number(match[4]), minute: Number(match[5]) };
  return { hour: Number(match[6]), minute: Number(match[7] ?? 0) };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// ------------------------------------------------------------------ message parsing

const PREFIX = /(?:try again|retry|reset(?:s)?|resume|available|come back|r[ée]essay\w*|r[ée]initialis\w*|versuch\w*|zur[üu]ckgesetzt|int[ée]nt\w*|vuelve|disponible|restablec\w*|tent\w*|riprov\w*|reimpost\w*|probeer\w*|попробуйте|повторите|重试|再試行|다시)/i;

export function parseLimitMessage(message: string, now = new Date()): LimitInfo {
  const text = message.replace(/\s+/g, " ").trim();
  const lower = text.toLowerCase();

  // 1) Absolute ISO timestamp with an explicit offset.
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/);
  if (iso) {
    const time = Date.parse(iso[1]);
    if (Number.isFinite(time) && time > now.getTime() && time - now.getTime() <= MAX_RELATIVE_MS) {
      return { kind: "absolute", until: new Date(time), confidence: "high", note: "explicit timestamp with time zone" };
    }
  }

  // 2) Relative durations: "try again in 2 hours 30 minutes", "dans 45 minutes", "in 3 Stunden".
  const relative = lower.match(new RegExp(`${PREFIX.source}[^.\\d]{0,24}?\\b(?:in|dans|en|em|tra|over|dentro de|nach|binnen)?\\s*((?:\\d+(?:[.,]\\d+)?\\s*[\\p{L}]{1,12}[\\s,]*(?:and\\s+|et\\s+|und\\s+|y\\s+|e\\s+)?)+)`, "iu"));
  const duration = relative ? parseDuration(relative[1]) : 0;
  if (duration > 0 && duration <= MAX_RELATIVE_MS) {
    return { kind: "relative", until: new Date(now.getTime() + Math.max(1000, duration)), confidence: "high", note: "relative duration in the provider message" };
  }

  // 3) Clock time (optionally with a date and a zone): "resets at 3:45 PM", "try again after 18:00 UTC", "resets Dec 5 at 3 PM (America/New_York)".
  if (PREFIX.test(text) || /\b(?:until|after|at|à|um|a las|às)\b/i.test(text)) {
    const clock = parseClock(text);
    if (clock) {
      const zoneName = text.match(/\(([A-Za-z]+\/[A-Za-z_+\-0-9/]+)\)/)?.[1];
      const abbreviation = text.match(/\b(UTC|GMT|PST|PDT|MST|MDT|CDT|EST|EDT|AKST|AKDT|HST|CET|CEST|EET|EEST|WET|WEST|MSK|JST|KST|AEST|AEDT|NZST|NZDT|SGT|HKT|PKT|CST|IST|BST)\b/)?.[1];
      const numeric = text.match(/(?:UTC|GMT)\s*([+-])(\d{1,2})(?::?(\d{2}))?/i);
      let offset: { fixedHours?: number; zone?: string } = {};
      let explicit = false;
      if (zoneName && zoneOffsetMs(zoneName, now) !== undefined) { offset = { zone: zoneName }; explicit = true; }
      else if (numeric) { offset = { fixedHours: (numeric[1] === "-" ? -1 : 1) * (Number(numeric[2]) + Number(numeric[3] ?? 0) / 60) }; explicit = true; }
      else if (abbreviation && abbreviation in ZONE_ABBREVIATIONS) { offset = { fixedHours: ZONE_ABBREVIATIONS[abbreviation] }; explicit = true; }
      const ambiguousZone = abbreviation !== undefined && AMBIGUOUS_ZONES.has(abbreviation.toUpperCase());
      // Date part: "Dec 5", "5 Dec", "tomorrow"; default is today, rolling to tomorrow if already past.
      // "Today" is the calendar date in the message's own zone, which can differ from the UTC date.
      const offsetMs = offset.zone ? (zoneOffsetMs(offset.zone, now) ?? 0) : (offset.fixedHours ?? 0) * MS.hour;
      const base = new Date(now.getTime() + offsetMs);
      let y = base.getUTCFullYear(), mo = base.getUTCMonth(), d = base.getUTCDate();
      if (!explicit) { y = now.getFullYear(); mo = now.getMonth(); d = now.getDate(); }
      const dateMatch = lower.match(new RegExp(`\\b(${MONTHS.join("|")})[a-z]*\\.?\\s+(\\d{1,2})\\b|\\b(\\d{1,2})\\s+(${MONTHS.join("|")})[a-z]*\\b`));
      let explicitDay = false;
      if (dateMatch) {
        mo = MONTHS.indexOf((dateMatch[1] ?? dateMatch[4]).slice(0, 3));
        d = Number(dateMatch[2] ?? dateMatch[3]);
        explicitDay = true;
      } else if (/\btomorrow\b|\bmañana\b|\bdemain\b|\bmorgen\b|\bamanhã\b|\bdomani\b/i.test(text)) {
        const t = new Date(Date.UTC(y, mo, d + 1)); y = t.getUTCFullYear(); mo = t.getUTCMonth(); d = t.getUTCDate(); explicitDay = true;
      }
      let until = wallClockToUtc(y, mo, d, clock.hour, clock.minute, offset);
      if (until && !explicitDay && until.getTime() <= now.getTime()) until = new Date(until.getTime() + MS.day);
      if (until && explicitDay && until.getTime() <= now.getTime() && dateMatch) until = wallClockToUtc(y + 1, mo, d, clock.hour, clock.minute, offset);
      if (until && until.getTime() > now.getTime() && until.getTime() - now.getTime() <= 31 * MS.day) {
        return explicit && !ambiguousZone
          ? { kind: "absolute", until, confidence: "high", note: "clock time with an explicit time zone" }
          : { kind: "absolute", until, confidence: "low", note: ambiguousZone ? `time zone "${abbreviation}" is ambiguous; assumed this computer's local time` : "no time zone in the message; assumed this computer's local time" };
      }
    }
  }

  // 4) Daily / weekly wording without a usable time.
  if (/\b(?:weekly|per week|this week|wöchentlich|semanal|hebdomadaire|settimanale|每周|毎週)\b/i.test(text)) {
    return { kind: "weekly", confidence: "none", note: "weekly limit without a reset time" };
  }
  if (/\b(?:daily|per day|today|tomorrow|midnight|täglich|diario|diaria|quotidien|giornaliero|每天|毎日)\b/i.test(text)) {
    return { kind: "daily", confidence: "none", note: "daily limit without a reset time" };
  }
  return { kind: "unknown", confidence: "none", note: "no reset time found in the message" };
}

/**
 * Decides the cooldown instant to persist. A known reset is used as-is; otherwise a conservative default rest is
 * applied and flagged as a guess, so callers can ask the user for the real reset time.
 */
export function cooldownUntil(info: LimitInfo, defaultCooldownMin: number, now = new Date()): { until: Date; known: boolean } {
  if (info.until && info.confidence !== "none") return { until: info.until, known: info.confidence === "high" };
  return { until: new Date(now.getTime() + defaultCooldownMin * MS.minute), known: false };
}
