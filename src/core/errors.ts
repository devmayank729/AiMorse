export type ErrorCode =
  | "BROWSER_NOT_FOUND"
  | "BROWSER_LAUNCH_FAILED"
  | "PROFILE_IN_USE"
  | "BROWSER_CLOSED"
  | "NEEDS_AUTH"
  | "NO_ACCOUNT"
  | "POLICY_BLOCKED"
  | "LOCAL_MODEL_UNAVAILABLE"
  | "NEEDS_HUMAN"
  | "RATE_LIMITED"
  | "COMPOSER_NOT_FOUND"
  | "INPUT_FAILED"
  | "SEND_FAILED"
  | "UPLOAD_FAILED"
  | "TIMEOUT"
  | "STALLED"
  | "PROVIDER_ERROR"
  | "REFUSED"
  | "NO_IMAGE"
  | "DOWNLOAD_FAILED"
  | "FILE_EXISTS"
  | "FILE_NOT_FOUND"
  | "INVALID_INPUT"
  | "UNKNOWN_PROVIDER"
  | "UNSUPPORTED"
  | "CANCELLED"
  | "CONFIG_ERROR"
  | "INTERNAL";

const DEFAULT_HINTS: Partial<Record<ErrorCode, string>> = {
  BROWSER_NOT_FOUND:
    "Install Google Chrome, Microsoft Edge, Brave or Chromium, or set AIMORSE_BROWSER_PATH to the browser executable.",
  BROWSER_LAUNCH_FAILED:
    "Run `aimorse doctor` to diagnose. Run the browser as an unprivileged user with sandboxing enabled.",
  PROFILE_IN_USE:
    "The aimorse browser profile is open in a window that was started without the bridge (e.g. `aimorse login --plain`). Close that browser window completely and retry.",
  BROWSER_CLOSED: "The aimorse browser window was closed. It will relaunch automatically on the next request.",
  NEEDS_AUTH:
    "Paused: the website session is missing or expired. Ask the user to run `aimorse login <account>` in an attended terminal, then resume the job. Do not retry automatically and do not open further login windows.",
  NO_ACCOUNT:
    "No usable account for this provider (none registered, all rate-limited, or waiting for sign-in). Use another provider, call plan_work / prepare_accounts, or add one with `aimorse accounts add <provider>`.",
  NEEDS_HUMAN:
    "Paused: a CAPTCHA / 'verify you are human' check needs the user. Ask them to solve it in the AiMoRSE browser window, then resume the job. AiMoRSE never solves or bypasses these checks.",
  POLICY_BLOCKED: "Blocked by the local privacy / execution policy before anything was sent. See `aimorse readiness` for the active mode and rules.",
  LOCAL_MODEL_UNAVAILABLE: "Start the local model server (for example `ollama serve`) and pull the model yourself (`ollama pull <model>`); AiMoRSE never downloads models.",
  RATE_LIMITED:
    "This provider's usage limit was reached for the user's account. Wait until it resets (see readiness for the saved cooldown) or tell AiMoRSE the reset time with report_rate_limit. Do not switch accounts or providers to get around a limit.",
  COMPOSER_NOT_FOUND:
    "The site's layout may have changed. Check the debug screenshot, then update selectors in ~/.aimorse/config.json (see `aimorse config --init`) or update aimorse.",
  INPUT_FAILED: "Could not type into the chat box. The site layout may have changed; see the debug screenshot.",
  SEND_FAILED: "The message was typed but not sent. The send button may have moved; see the debug screenshot.",
  UPLOAD_FAILED: "The attachment could not be uploaded. Check the file type/size, or try another provider.",
  TIMEOUT:
    "The provider took longer than the timeout. Increase timeout_sec, or use background mode and poll job_status.",
  STALLED: "The provider never started answering. Check the debug screenshot; retrying usually helps.",
  PROVIDER_ERROR: "The provider returned an error message. Retrying in a fresh chat usually helps.",
  REFUSED: "The provider declined the request (content policy). Rephrase the prompt or try another provider.",
  NO_IMAGE: "The provider replied with text but no image. Make the prompt explicitly ask for an image, or try another provider.",
  DOWNLOAD_FAILED: "The image was generated but could not be downloaded. It is still visible in the browser tab.",
  FILE_EXISTS: "Pass overwrite=true (CLI: --overwrite) to replace the existing file, or choose another path.",
  UNKNOWN_PROVIDER: "Run `aimorse providers` (or the list_providers tool) to see valid provider ids.",
  UNSUPPORTED: "Pick a provider that supports this capability (see list_providers).",
  CONFIG_ERROR: "Fix ~/.aimorse/config.json (it accepts comments) or delete it to restore defaults.",
};

export interface ErrorDetails {
  submissionMayHaveOccurred?: boolean;
  hint?: string;
  provider?: string;
  account?: string;
  debugScreenshot?: string;
  partialText?: string;
  /** Raw Retry-After header from a trusted provider response. */
  retryAfter?: string;
  cause?: unknown;
}

export class AiMorseError extends Error {
  submissionMayHaveOccurred = false;
  readonly code: ErrorCode;
  hint?: string;
  provider?: string;
  account?: string;
  debugScreenshot?: string;
  partialText?: string;
  retryAfter?: string;

  constructor(code: ErrorCode, message: string, details: ErrorDetails = {}) {
    super(message, details.cause ? { cause: details.cause } : undefined);
    this.name = "AiMorseError";
    this.submissionMayHaveOccurred = details.submissionMayHaveOccurred ?? false;
    this.code = code;
    this.hint = details.hint ?? DEFAULT_HINTS[code];
    this.provider = details.provider;
    this.account = details.account;
    this.debugScreenshot = details.debugScreenshot;
    this.partialText = details.partialText;
    this.retryAfter = details.retryAfter;
  }

  /**
   * Only failures that happened BEFORE anything could have been submitted and that are not limits, sign-in
   * or human checks may fall back to another provider. Limits are never worked around by switching.
   */
  get switchProvider(): boolean {
    if (this.submissionMayHaveOccurred) return false;
    return ["NO_ACCOUNT", "COMPOSER_NOT_FOUND", "INPUT_FAILED", "UPLOAD_FAILED", "UNSUPPORTED"].includes(this.code);
  }

  /** Errors that are usually transient and worth one retry on the same provider (never after a possible send). */
  get transient(): boolean {
    if (this.submissionMayHaveOccurred) return false;
    return ["BROWSER_CLOSED"].includes(this.code);
  }

  /** The job should pause for the user rather than fail. */
  get needsUser(): boolean {
    return this.code === "NEEDS_AUTH" || this.code === "NEEDS_HUMAN";
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      hint: this.hint,
      provider: this.provider,
      account: this.account,
      submission_may_have_occurred: this.submissionMayHaveOccurred,
      needs_user: this.needsUser || undefined,
      debug_screenshot: this.debugScreenshot,
    };
  }
}

export function toAiMorseError(error: unknown, provider?: string): AiMorseError {
  if (error instanceof AiMorseError) {
    if (provider && !error.provider) error.provider = provider;
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && (error.name === "AbortError" || /cancel/i.test(message))) {
    return new AiMorseError("CANCELLED", "The request was cancelled.", { provider, cause: error });
  }
  if (/Target (page, context or browser )?(has been )?closed|Browser has been closed|browser has disconnected|Connection closed/i.test(message)) {
    return new AiMorseError("BROWSER_CLOSED", "The browser tab or window was closed while working.", {
      provider,
      cause: error,
    });
  }
  return new AiMorseError("INTERNAL", message, { provider, cause: error });
}

export const EXIT_CODES: Partial<Record<ErrorCode, number>> = {
  INVALID_INPUT: 2,
  UNKNOWN_PROVIDER: 2,
  NEEDS_AUTH: 3,
  NO_ACCOUNT: 3,
  POLICY_BLOCKED: 9,
  LOCAL_MODEL_UNAVAILABLE: 10,
  RATE_LIMITED: 4,
  NEEDS_HUMAN: 5,
  TIMEOUT: 6,
  BROWSER_NOT_FOUND: 7,
  FILE_EXISTS: 8,
  CANCELLED: 130,
};

export function formatError(error: AiMorseError): string {
  const where = error.account ?? error.provider;
  const lines = [`[${error.code}]${where ? ` ${where}:` : ""} ${error.message}`];
  if (error.hint) lines.push(`Hint: ${error.hint}`);
  if (error.debugScreenshot) lines.push(`Debug screenshot: ${error.debugScreenshot}`);
  return lines.join("\n");
}
