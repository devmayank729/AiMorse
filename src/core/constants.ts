declare const __AIMORSE_VERSION__: string | undefined;

/** Display name. The npm package and CLI binary are lowercase `aimorse`. */
export const NAME = "AiMoRSE";
export const CLI_NAME = "aimorse";
export const VERSION: string =
  typeof __AIMORSE_VERSION__ === "string" ? __AIMORSE_VERSION__ : "0.0.0-dev";
export const AUTHOR = "Mayank Rohilla";
export const CREDIT = `developed by ${AUTHOR}`;
export const TAGLINE = "Free, privacy-first AI workflows for coding agents: manual handoff, local models, verified evidence";
export const REPO_URL = "https://github.com/mayankrohilla/aimorse";
export const ISSUES_URL = `${REPO_URL}/issues`;
