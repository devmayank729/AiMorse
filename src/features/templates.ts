export type ReviewTask = "review" | "plan" | "debug" | "security" | "architecture" | "tests" | "custom";

export const REVIEW_TASKS: ReviewTask[] = ["review", "plan", "debug", "security", "architecture", "tests", "custom"];

const SHARED = `You are giving a second opinion to another AI coding agent that is working on this project. Be direct and specific. Only report real issues backed by the material below — no generic advice, no praise, no full rewrites. If something is fine, say so briefly. If information is missing, say exactly what you would need.`;

const TASKS: Record<Exclude<ReviewTask, "custom">, string> = {
  review: `Task: CODE REVIEW.
For each finding give: severity (critical / high / medium / low), location (file + line or function), the problem, why it matters, and a concrete fix (a short code snippet when useful).
Check: correctness and edge cases, error handling, security, performance, concurrency, API misuse, readability/maintainability.
Finish with a one-line verdict: SHIP / FIX FIRST / RETHINK.`,
  plan: `Task: PLAN REVIEW.
Critique the plan: missing steps, wrong order, risky assumptions, hidden complexity, simpler alternatives, and what must be tested.
Return: (1) top risks ranked, (2) concrete changes to the plan, (3) a revised step list if the plan should change.`,
  debug: `Task: DEBUGGING HELP.
List the most likely root causes ranked by probability. For each: why it fits the evidence, the fastest way to confirm or rule it out, and the fix.
Point out anything in the evidence that contradicts the obvious explanation.`,
  security: `Task: SECURITY AUDIT.
Look for: injection (SQL/command/template), XSS, SSRF, path traversal, broken auth/authz, secrets in code, insecure defaults, unsafe deserialization, weak crypto, missing validation, dependency risks, data exposure in logs.
For each finding: severity, location, exploit scenario in one sentence, and the fix.`,
  architecture: `Task: ARCHITECTURE REVIEW.
Evaluate structure, boundaries, coupling, data flow, failure modes, scalability and operability.
Give the 3–5 changes with the best value-to-effort ratio, with trade-offs.`,
  tests: `Task: TEST DESIGN.
Identify untested behaviour and edge cases, then write the most valuable tests using the project's existing test framework and style. Prioritise tests that would catch real regressions.`,
};

export function buildReviewPrompt(options: {
  task: ReviewTask;
  question?: string;
  contextText?: string;
  diffText?: string;
  untracked?: string[];
}): string {
  const parts = [SHARED];
  if (options.task !== "custom") parts.push(TASKS[options.task]);
  if (options.question?.trim()) parts.push(`Notes from the agent:\n${options.question.trim()}`);
  if (options.diffText?.trim()) {
    parts.push(`Uncommitted changes (git diff):\n\`\`\`diff\n${options.diffText.trim()}\n\`\`\``);
  }
  if (options.untracked?.length) parts.push(`New untracked files: ${options.untracked.slice(0, 50).join(", ")}`);
  if (options.contextText?.trim()) parts.push(`Relevant files:\n\n${options.contextText.trim()}`);
  return parts.join("\n\n");
}
