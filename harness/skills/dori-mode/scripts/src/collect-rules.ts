import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { iyenHome } from "../../../../../runtime/home.mjs";

// The rules for reading outside sites are read at each launch from the lead's synced copy of agent-team main
// (policies/), so an edit there needs no change here.
const COLLECT_FROM = "**무엇이 모으기인가.";
const COLLECT_TO = "<!-- 판례 -->";
const COLLECT_SCOPE = "바깥 사이트 수집 규칙. 바깥 사이트를 열지 않는 레인에는 적용되지 않는다.";
const COLLECT_MISSING =
  "수집 규칙 원문을 붙이지 못했다. 바깥 사이트는 받은 주소 한 쪽만 읽고, 더 열기 전에 lead에게 원문을 받는다";

/** The block for the end of every footer. A launch never fails over it: without the source it says so and warns. */
export const collectRules = async (
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ readonly text: string; readonly warnings: string[] }> => {
  const path = join(iyenHome(env), "policies", "tree", "lanes", "collect.md");
  try {
    const source = await readFile(path, "utf8");
    const from = source.indexOf(COLLECT_FROM);
    const to = source.indexOf(COLLECT_TO, from);
    if (from === -1 || to === -1) throw new Error("section markers not found");
    return { text: `${COLLECT_SCOPE}\n\n${source.slice(from, to).trimEnd()}`, warnings: [] };
  } catch (e) {
    return {
      text: COLLECT_MISSING,
      warnings: [`COLLECT_WARNING ${path}: ${e instanceof Error ? e.message : String(e)}`],
    };
  }
};
