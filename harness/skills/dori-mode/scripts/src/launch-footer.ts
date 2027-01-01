import { fileURLToPath } from "node:url";

import type { DoriConfig } from "./config.ts";
import type { Lane } from "./registry.ts";

// The footer names this CLI by path: a bare `dori` can resolve to the root harness, whose `report` accepts unknown
// flags and writes no journal, so a jsonl-v1 lane would read NO-REPORT for its whole life.
export const shellQuote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
/** `bun <cli>`, behind `env K=V ...` when the lane's own environment cannot carry `env` (an omo-host lane). */
export const cliCommand = (
  path: string = fileURLToPath(new URL("./cli.ts", import.meta.url)),
  env: Readonly<Record<string, string>> = {},
): string => {
  const assigns = Object.entries(env).map(([k, v]) => shellQuote(`${k}=${v}`));
  return `${assigns.length ? `env ${assigns.join(" ")} ` : ""}bun ${shellQuote(path)}`;
};
const CLI = cliCommand();

const FOOTER_HEADING = "## Lane footer (written by dori launch)";
export const BRIEF_START = "<!-- dori launch: the brief starts below -->";
const FOOTER_START = "<!-- dori launch: footer start -->";
const FOOTER_END = "<!-- dori launch: footer end -->";

// startLane writes the launch text over the brief before the tab exists, so a retry after a failed tab create reads a
// brief that already has lessons and a footer. Rebuild from the text between the markers launch wrote, so a retry ships
// what a first launch would. Only a file that ends with launch's footer is cut: the owner's text may quote the heading.
export const originalBrief = (text: string): string => {
  const brief = text.replace(/\s*$/, "");
  const foot = brief.endsWith(FOOTER_END) ? brief.lastIndexOf(`\n${FOOTER_START}\n`) : -1;
  if (foot === -1) return brief;
  const start = brief.indexOf(`${BRIEF_START}\n`);
  return brief.slice(start === -1 || start > foot ? 0 : start + BRIEF_START.length + 1, foot).replace(/\s*$/, "");
};

/**
 * The argv a lane sends its [REPORT] line to the lead with, by the lead's runtime. A lane in an agent session (omo-host)
 * has no terminal id in its environment to tell it which runtime the lead's pane is on, so the footer names the command.
 */
export const leadSendArgv = (kind: string | undefined, leadPane: string): readonly string[] | undefined =>
  !leadPane
    ? undefined
    : kind === "hc"
      ? ["hc", "send", leadPane, "--"]
      : kind === "herdr"
        ? ["herdr", "pane", "send-text", leadPane]
        : undefined;

const identityLines = (identities: DoriConfig["repoIdentities"]): string[] =>
  Object.keys(identities).length
    ? [
        "- Before committing, set the repository's identity below for that command only; never change the global Git identity. For a repository not listed, ask the lead for its identity before the first commit.",
        ...Object.entries(identities).map(
          ([repo, identity]) =>
            `  - ${repo}: git -c user.name=${quoteForPane(identity.name)} -c user.email=${quoteForPane(identity.email)} commit ...`,
        ),
      ]
    : [];

// Every lane window has its own memory limit, found through the window it was opened from (IYEN-297).
const WINDOW_LINE =
  '- Open helper terminals only with a plain hc run from your own window: never with --no-parent or --on. Include --label "dori.parent=$HC_TERMINAL_ID", --label "dori.lane=<the Key above>", --label "dori.managed=1" and the parent window\'s herdr.space label (replace the Key placeholder with your actual lane key). These labels preserve helper ownership and let routine helper status wait in the inbox. The memory limit does not reach windows opened without the parent.';

// pi has no skill habit of its own: its lanes are told to search Skillar first and to say what they used (IYEN-290).
const skillLines = (piLane: boolean): string[] =>
  piLane
    ? [
        "- Before your first file change or work command, search for team skills with the skillar MCP server's search_skills (send current_task and next_action) and read the SKILL.md of every skill that applies. If Skillar cannot be reached, keep working without it.",
        '- Your done report must carry this line: "스킬: 찾음 <names or 없음> / 씀 <names or 없음> / 못 쓴 이유 <reason or 없음>".',
      ]
    : [];

/** The footer of a lane on another machine: only `tool`, a script on that machine, and nothing of the lead's. */
const remoteFooter = (
  lane: Lane,
  tool: string,
  identities: DoriConfig["repoIdentities"],
  piLane: boolean,
  rules: readonly string[],
  collect: readonly string[],
): string => {
  const run = `sh ${shellQuote(tool)}`;
  return [
    "",
    FOOTER_START,
    FOOTER_HEADING,
    `- Key: ${lane.key}. Work thread: ${lane.thread}.`,
    `- Done = ${lane.done}. The lane closes only when every signal reads back live.`,
    `- Persist each milestone, blocker, question, halt and completion with ${run} report ${lane.key} --kind milestone|blocker|question|halted|done --text "what, with evidence links". It is recorded on this machine and the lead fetches it. Never send it to a pane.`,
    ...identityLines(identities),
    WINDOW_LINE,
    ...rules,
    ...skillLines(piLane),
    "- This machine has no dori command, so the lead runs verify-pr: report the PR number as a milestone before you claim PR work done.",
    "- Report each completed push, merge or deploy as a milestone with its receipt. After a crash or a resume read the live remote state before you repeat one.",
    `- Supervision ceilings: ${JSON.stringify(lane.budget ?? {})}. A breach marks blocked and alerts; it never kills the agent. Report a blocker and wait for the lead's decision rather than overriding the ceiling.`,
    "- For deployment briefs verify each target version and behavior checks; report partial or otherwise unverified results as blockers, not done claims.",
    `- When done, with every change pushed: ${run} claim-done ${lane.key} --evidence "<merge SHA, closed issue, version>". Then stay idle; an objection arrives here as [LEAD] not done.`,
    ...collect,
    FOOTER_END,
    "",
  ].join("\n");
};

export const footer = (
  lane: Lane,
  leadPane: string,
  identities: DoriConfig["repoIdentities"] = {},
  cli: string = CLI,
  leadSend: readonly string[] | "inbox" | undefined = undefined,
  piLane = false,
  rules: readonly string[] = [],
  collect = "",
): string => {
  const collected = collect ? ["", collect] : [];
  if (lane.outbox) return remoteFooter(lane, lane.outbox.tool, identities, piLane, rules, collected);
  return [
    "",
    FOOTER_START,
    FOOTER_HEADING,
    `- Key: ${lane.key}. Work thread: ${lane.thread}.`,
    `- Done = ${lane.done}. The lane closes only when every signal reads back live.`,
    leadSend === "inbox"
      ? `- Persist each milestone, blocker, question, halt and completion with ${cli} report ${lane.key} --kind milestone|blocker|question|halted|done --text "what, with evidence links". This journals and queues it for the lead. Never send the printed line to a pane.`
      : `- Persist each milestone, blocker, question, halt and completion with ${cli} report ${lane.key} --kind milestone|blocker|question|halted|done --text "what, with evidence links". It appends reports.jsonl and prints the human [REPORT] line; ${leadSend ? `send that line to the lead as this argv array (the line as its last element), never a shell string: ${JSON.stringify([...leadSend, "[REPORT] ..."])}${leadSend[2] === "send-text" ? ` then ${JSON.stringify(["herdr", "pane", "send-keys", leadPane, "enter"])}` : ""}` : `send that line to pane ${leadPane || "(lead pane)"} as an argv array, never a shell string`}.`,
    `- The same report also updates this lane on the DUI board (dui.iyen.dev "지금 하는 일") in the background; blocker shows as blocked, question as waiting on the owner. Nothing else to do, and a DUI failure never blocks the lane.`,
    ...identityLines(identities),
    WINDOW_LINE,
    ...rules,
    ...skillLines(piLane),
    `- Before claiming PR work done, run ${cli} verify-pr <owner/repo> <number>. A PR with source fix commits must change a test or carry a "No test: <reason>" line in its body; a fix commit without its own test is a warning. Run the printed UI test loop at the reported head before calling those tests stable.`,
    `- After each completed step: ${cli} checkpoint ${lane.key} --step <unique-step> --result <result> --evidence <path-or-URL> [--remote-effect <completed-push/merge/deploy-receipt>] (one flag per receipt).`,
    `- On resume, run ${cli} checkpoints ${lane.key} before doing work. Never repeat a recorded remote side effect. If a crash may have happened between the remote action and checkpoint, read the live remote receipt first and use the service's idempotency key; a local journal cannot make that remote action atomic.`,
    `- Supervision ceilings: ${JSON.stringify(lane.budget ?? {})}. A breach marks blocked and alerts; it never kills the agent. Report a blocker and wait for the lead's decision rather than overriding the ceiling.`,
    "- For deployment briefs, follow Deployment lanes in references/done-protocol.md: verify each target version and behavior checks; report partial or otherwise unverified results as blockers, not done claims.",
    `- When done: ${cli} claim-done ${lane.key} --evidence "<merge SHA, closed issue, version>". See references/done-protocol.md.`,
    ...collected,
    FOOTER_END,
    "",
  ].join("\n");
};

export const quoteForPane = (arg: string): string =>
  /^[\w./:@=-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
