import { spawn } from "node:child_process";
import fs from "node:fs";
import { loadConfig } from "./config.js";
import { log } from "./logger.js";

function run(command: string, args: string[]) {
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    /* best effort */
  }
}

/** Sound + desktop notification when the user has to do something in the browser window. */
export function alertUser(title: string, message: string) {
  log.warn(`${title}: ${message}`);
  let enabled = true;
  try {
    enabled = loadConfig().notify;
  } catch {
    /* ignore config problems here */
  }
  if (!enabled) return;

  const safe = (text: string) => text.replace(/["\\]/g, "").slice(0, 180);
  if (process.platform === "darwin") {
    run("afplay", ["/System/Library/Sounds/Glass.aiff"]);
    run("osascript", ["-e", `display notification "${safe(message)}" with title "${safe(title)}"`]);
  } else if (process.platform === "win32") {
    run("powershell.exe", ["-NoProfile", "-Command", "[console]::beep(880,250); [console]::beep(1175,300)"]);
  } else {
    const sound = "/usr/share/sounds/freedesktop/stereo/complete.oga";
    if (fs.existsSync(sound)) run("paplay", [sound]);
    run("notify-send", [safe(title), safe(message)]);
    if (process.stderr.isTTY) process.stderr.write("\x07");
  }
}
