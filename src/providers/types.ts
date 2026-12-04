/**
 * A provider is described entirely by data (URLs, selectors, phrases, timings) so that users can
 * patch a broken selector or add a brand-new chat site from ~/.aimorse/config.json without code.
 * Every selector list is tried in order; the generic engine also has heuristic fallbacks.
 */
export interface SelectorSet {
  /** The chat input box (contenteditable or textarea). */
  composer: string[];
  /** The send button. Enter is used when none is found. */
  send: string[];
  /** Visible only while the model is generating (usually the Stop button). */
  stop: string[];
  /** One element per assistant reply. */
  assistantMessage: string[];
  /** One element per user message (used to confirm the message was sent). */
  userMessage: string[];
  /** Inner element of an assistant reply that holds the rendered answer (narrows Markdown extraction). */
  responseContent: string[];
  /** <input type=file> elements used for attachments. */
  fileInput: string[];
  /** Buttons to click (in order) to open a native file chooser when no file input exists. */
  uploadButton: string[];
  /** Elements that appear once an attachment is ready (thumbnails, chips). */
  attachmentPreview: string[];
  /** Elements visible while an attachment is still uploading. */
  uploadBusy: string[];
  /** Generated images (img elements or their containers). */
  generatedImage: string[];
  /** Download button for a generated image (searched near the image). */
  imageDownloadButton: string[];
  /** Visible only when the user is logged out (e.g. a "Log in" button). */
  loggedOut: string[];
  /** Toasts / banners / inline error blocks that may contain rate-limit or error text. */
  errorBanner: string[];
}

export interface PhraseSet {
  /** URL substrings meaning "this is a login/auth page". */
  loginUrl: string[];
  rateLimit: string[];
  refusal: string[];
  error: string[];
  /** The model asked for confirmation instead of generating an image. */
  confirmation: string[];
  /** Exact texts of visible buttons/links that only exist when logged out ("Sign in", "Log in"). */
  loggedOutText: string[];
  /** Short replies meaning "you must sign in to do this". */
  loginRequired: string[];
}

export interface Timing {
  /** How long the answer must stay unchanged (and not generating) before it is considered final. */
  stableMs: number;
  /** How long to wait for any sign of a response after sending before declaring a stall. */
  firstResponseMs: number;
  /** Extra settle time after the page loads. */
  settleMs: number;
}

export interface ProviderDefinition {
  id: string;
  name: string;
  /** Page used for login and status checks. */
  homepage: string;
  /** URL that opens a fresh conversation. */
  newChatUrl: string;
  /** Optional URL for a temporary / incognito chat that is not saved to history. */
  privateChatUrl?: string;
  capabilities: { text: boolean; image: boolean; upload: boolean };
  /** stable = based on long-running real use; beta = best effort, selectors may need tuning; custom = user defined. */
  stability: "stable" | "beta" | "custom";
  selectors: SelectorSet;
  phrases: PhraseSet;
  timing: Timing;
  notes?: string;
}

export type ProviderOverride = {
  name?: string;
  homepage?: string;
  newChatUrl?: string;
  privateChatUrl?: string;
  capabilities?: Partial<ProviderDefinition["capabilities"]>;
  /** Selectors given here are tried BEFORE the built-in ones (set replaceSelectors to use only yours). */
  selectors?: Partial<SelectorSet>;
  replaceSelectors?: boolean;
  phrases?: Partial<PhraseSet>;
  timing?: Partial<Timing>;
  disabled?: boolean;
};
