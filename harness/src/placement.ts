import { existsSync, readFileSync } from "node:fs";
import { Refusal } from "./refusal.ts";

const PLACEMENTS = ["web", "app:vault", "app:bridge", "app:confirm", "none"] as const;
const ALLOWED = "web | app:vault | app:bridge | app:confirm | none";

/**
 * Why a brief may not open a lane, or undefined when it says where the change lives: a `Placement:` line with one of
 * PLACEMENTS, and for an app:* placement a non-empty `Why app:` line. Shared by start, backlog add, import and the loop.
 */
export function placementProblem(text: string): string | undefined {
  const placement = /^Placement:[ \t]*(.*)$/m.exec(text)?.[1]?.trim();
  if (!placement)
    return (
      `브리프에 'Placement:' 줄이 없어요. 바뀌는 곳을 한 줄로 적어 주세요.\n` +
      `Placement: ${ALLOWED}\n(none은 제품 코드를 안 바꾸는 일이에요. 예: QA, 조사)`
    );
  if (!(PLACEMENTS as readonly string[]).includes(placement))
    return `'Placement: ${placement}'는 쓸 수 없는 값이에요. 이 중 하나만 적어 주세요: ${ALLOWED}`;
  if (placement.startsWith("app:") && !/^Why app:[ \t]*\S/m.test(text))
    return `Placement가 ${placement}이면 'Why app:' 줄이 꼭 있어야 해요. 왜 웹이 아니라 앱에서 바꿔야 하는지 한 줄로 적어 주세요.`;
  return undefined;
}

/** The problem with a brief file's placement; a missing file is left to the caller's own "no brief file" check. */
export const briefPlacementProblem = (briefFile: string): string | undefined =>
  existsSync(briefFile) ? placementProblem(readFileSync(briefFile, "utf8")) : undefined;

export function requirePlacement(briefFile: string): void {
  const problem = briefPlacementProblem(briefFile);
  if (problem) throw new Refusal(problem);
}
