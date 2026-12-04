import { AUTHOR, NAME, TAGLINE, VERSION } from "../core/constants.js";
import { formatError, type AiMorseError } from "../core/errors.js";

const enabled = Boolean(process.stderr.isTTY) && !process.env.NO_COLOR && process.env.TERM !== "dumb";
const paint = (open: number, close: number) => (text: string) => (enabled ? `\x1b[${open}m${text}\x1b[${close}m` : text);

export const c = {
  bold: paint(1, 22),
  dim: paint(2, 22),
  red: paint(31, 39),
  green: paint(32, 39),
  yellow: paint(33, 39),
  blue: paint(34, 39),
  magenta: paint(35, 39),
  cyan: paint(36, 39),
  gray: paint(90, 39),
};

const visibleLength = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "").length;

function gradient(text: string): string {
  if (!enabled) return text;
  const colors = [51, 45, 39, 33, 63, 99, 135, 171];
  return [...text].map((char, i) => `\x1b[38;5;${colors[i % colors.length]}m${char}`).join("") + "\x1b[39m";
}

export function banner(): string {
  const lines = [
    `${c.bold(gradient(`◆ ${NAME}`))}  ${c.gray(`v${VERSION}`)}`,
    TAGLINE,
    c.gray(`developed by ${AUTHOR}`),
  ];
  const width = Math.max(...lines.map(visibleLength)) + 4;
  const top = c.gray(`╭${"─".repeat(width)}╮`);
  const bottom = c.gray(`╰${"─".repeat(width)}╯`);
  const body = lines.map((line) => `${c.gray("│")}  ${line}${" ".repeat(width - visibleLength(line) - 2)}${c.gray("│")}`);
  return ["", top, ...body, bottom, ""].join("\n");
}

export const out = (text = ""): void => {
  process.stdout.write(text + "\n");
};
export const err = (text = ""): void => {
  process.stderr.write(text + "\n");
};

export const ok = (text: string) => err(`${c.green("✓")} ${text}`);
export const warn = (text: string) => err(`${c.yellow("!")} ${text}`);
export const bad = (text: string) => err(`${c.red("✗")} ${text}`);
export const info = (text: string) => err(`${c.cyan("›")} ${text}`);

export function printError(error: AiMorseError) {
  const [first, ...rest] = formatError(error).split("\n");
  err(`${c.red("✗")} ${c.bold(first)}`);
  for (const line of rest) err(`  ${c.gray(line)}`);
}

/** Single-line live status on a TTY; plain timestamped lines otherwise (agents, CI, logs). */
export class Status {
  private timer?: NodeJS.Timeout;
  private message = "";
  private frame = 0;
  private started = Date.now();
  private readonly frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

  start(message: string) {
    this.started = Date.now();
    this.update(message);
    if (process.stderr.isTTY) {
      this.timer = setInterval(() => this.render(), 90);
    }
  }

  update = (message: string) => {
    this.message = message;
    if (!process.stderr.isTTY) err(`${c.gray(new Date().toISOString().slice(11, 19))} ${message}`);
    else this.render();
  };

  private render() {
    const seconds = Math.round((Date.now() - this.started) / 1000);
    const line = `${c.cyan(this.frames[this.frame++ % this.frames.length])} ${this.message} ${c.gray(`${seconds}s`)}`;
    const columns = process.stderr.columns || 100;
    const clipped = visibleLength(line) > columns - 1 ? line.slice(0, columns - 2) : line;
    process.stderr.write(`\r\x1b[2K${clipped}`);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (process.stderr.isTTY) process.stderr.write("\r\x1b[2K");
  }
}
