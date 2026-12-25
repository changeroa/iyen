import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { root } from "../inbox.mjs";
import { leadPrompt } from "../lead-prompt.mjs";
import { memoryRepo, memorySection } from "./memory.ts";

const RULES = fileURLToPath(new URL("../LEAD.md", import.meta.url));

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
  return `아래는 Dori mode 스킬 문서(${path})입니다. 문서 안의 상대 경로는 ${dirname(path)} 기준입니다.\n\n${text}`;
}

/** The full rules with their private parts, who the lead is, its memory and the Dori mode skill. A missing rule or core file throws. */
export function leadSection(): string {
  const core = ["IDENTITY.md", "SOUL.md", "USER.md"].map((name) => readFileSync(join(root, "memory/core", name), "utf8"));
  return [leadPrompt(readFileSync(RULES, "utf8")), ...core, memorySection(memoryRepo()), skillSection()].join("\n\n");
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
