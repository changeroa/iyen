import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { root } from "../inbox.mjs";
import { leadPrompt } from "../lead-prompt.mjs";

const RULES = fileURLToPath(new URL("../LEAD.md", import.meta.url));

/** The full rules with their private parts, then who the lead is. A missing file throws. */
export function leadSection(memory = join(root, "memory/core")): string {
  const core = ["IDENTITY.md", "SOUL.md", "USER.md"].map((name) => readFileSync(join(memory, name), "utf8"));
  return [leadPrompt(readFileSync(RULES, "utf8")), ...core].join("\n\n");
}

export default function prompt(pi: Pick<ExtensionAPI, "on">): void {
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections = { ...event.systemPromptOptions.sections, dori_lead: leadSection() };
  });
}
