import { homedir } from "node:os";
import { join } from "node:path";

// Lane briefs pass through the brief.render join point of the runtime aspects (runtime/aspects, docs/ASPECTS.md) when they are
// installed, so a brief can name people and channels by role ({{@owner-dm:slack}}). Without them the text is unchanged.
type JoinPoint = (name: string, fn: (text: string) => string) => (text: string) => string;

export const aspectsPath = (): string =>
  process.env["DORI_ASPECTS"] ?? join(homedir(), ".dori", "runtime", "aspects", "index.mjs");

export async function renderBrief(text: string, path = aspectsPath()): Promise<string> {
  if (!(await Bun.file(path).exists())) return text;
  const { joinPoint } = (await import(path)) as { joinPoint: JoinPoint };
  return joinPoint("brief.render", (brief) => brief)(text);
}
