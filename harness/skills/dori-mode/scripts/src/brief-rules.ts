import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { iyenHome } from "../../../../../runtime/home.mjs";
import { collectRules } from "./collect-rules.ts";

// The lines every lane gets about secrets and stopping processes (IYEN-334). Read at each launch from the lead's synced
// lane-brief-template.md, so an edit there needs no change here.
const SECTIONS = ["비밀값", "프로세스 종료"];
// Used only when the template cannot be read: a lane must not start without them.
export const SAFETY_FALLBACK = [
  "- 레인은 비밀값을 명령 출력, 로그, 파일에 남기지 않는다. 남겼으면 값을 빼고 바로 이연이에게 알린다.",
  "- 로그인·동의 작업이면: 콜백 화면의 주소와 탭 제목, code·state, 쿠키, 세션 값을 출력하지 않는다. 확인은 성공 여부와 시각으로 한다. 찍혔으면 바로 이연이에게 알린다. `ego-browser`는 상태 줄(주소, 탭 제목)을 표준 오류로도 내보내므로, 콜백 단계에서는 표준 오류까지 함께 버리거나 가린다.",
  "- 프로세스를 끌 때는 자기가 띄운 것의 PID나 세션 id로만 끈다. 이름으로 찾아 한꺼번에 끄지 않는다. 자기 것인지 확인할 수 없으면 끄지 않고 이연이에게 알린다.",
].join("\n");

const bullets = (source: string, heading: string): string[] => {
  const section = source.split(/^## /m).find((part) => part.split("\n", 1)[0]?.trim() === heading);
  const lines = section?.split("\n").filter((line) => line.startsWith("- ")) ?? [];
  if (!lines.length) throw new Error(`section not found: ${heading}`);
  return lines;
};

const safetyRules = async (env: Readonly<Record<string, string | undefined>>) => {
  const path = join(iyenHome(env), "policies", "lane-brief-template.md");
  try {
    const source = await readFile(path, "utf8");
    return { text: SECTIONS.flatMap((heading) => bullets(source, heading)).join("\n"), warnings: [] };
  } catch (e) {
    return {
      text: SAFETY_FALLBACK,
      warnings: [`SAFETY_RULES_WARNING ${path}: ${e instanceof Error ? e.message : String(e)}`],
    };
  }
};

/** The blocks for the end of every footer. */
export const briefRules = async (
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ readonly text: string; readonly warnings: string[] }> => {
  const [safety, collect] = await Promise.all([safetyRules(env), collectRules(env)]);
  return { text: `${safety.text}\n\n${collect.text}`, warnings: [...safety.warnings, ...collect.warnings] };
};
