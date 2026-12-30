import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { root } from "../inbox.mjs";
import { leadPrompt } from "../lead-prompt.mjs";
import { memoryRepo, memorySection } from "./memory.ts";

/** policy-sync and the owner's edits write the installed LEAD.md, so it is read where it is, not from the checkout. */
export const rulesPath = (): string => {
  const installed = join(root, "runtime/LEAD.md");
  return existsSync(installed) ? installed : fileURLToPath(new URL("../LEAD.md", import.meta.url));
};

/** The Dori mode skill named in LEAD.md, where `harness/install.sh` links it. */
const skillPath = (): string => join(homedir(), ".agents/skills/dori-mode/SKILL.md");

/** An instruction to read it was not followed, so the lead gets the text itself. A missing skill never stops the lead. */
function readSkill(): { path: string; text: string | null } {
  const path = skillPath();
  try {
    return { path, text: readFileSync(path, "utf8") };
  } catch {
    return { path, text: null };
  }
}

function skillSection(): string {
  const { path, text } = readSkill();
  if (text === null) return `Dori mode 스킬 문서를 읽지 못했습니다: ${path}`;
  // The skill is written for a first-run Dori, so parts of it contradict this lead's rules.
  return `아래는 Dori mode 스킬 문서(${path})입니다. 문서 안의 상대 경로는 ${dirname(path)} 기준입니다. 뒤에 나오는 LEAD.md와 다르면 LEAD.md를 따릅니다. 이름 묻기, 설치, 온보딩은 이미 끝났으니 하지 않습니다.\n\n${text}`;
}

/** The Dori mode skill, then the full rules with their private parts so they are read last and win, who the lead is and its memory. A missing rule or core file throws. */
export function leadSection(): string {
  const core = ["IDENTITY.md", "SOUL.md", "USER.md"].map((name) => readFileSync(join(root, "memory/core", name), "utf8"));
  // The duty session is a second lead with an inbox of its own. Its short rules come last and win.
  const duty = process.env.DORI_DUTY ? [readFileSync(new URL("../DUTY.md", import.meta.url), "utf8")] : [];
  return [skillSection(), leadPrompt(readFileSync(rulesPath(), "utf8")), ...core, memorySection(memoryRepo()), ...duty].join("\n\n");
}

export default function prompt(pi: Pick<ExtensionAPI, "on" | "appendEntry">): void {
  // The session file is where a later check sees that this lead start read the skill.
  pi.on("session_start", () => {
    const { path, text } = readSkill();
    const sha256 = text === null ? null : createHash("sha256").update(text).digest("hex");
    pi.appendEntry("dori_skill_read", { path, sha256 });
  });
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections = { ...event.systemPromptOptions.sections, dori_lead: leadSection() };
  });
}
