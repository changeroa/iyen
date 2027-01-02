import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Tool results after which the lead is reminded, counted from the last message it was given. */
const EVERY = 5;
const SLOW_MS = 20_000;

/**
 * The lead knows that long work belongs in a lane and forgets it while working. The reminder stands in the tool result
 * it reads next. Nothing is blocked.
 */
export default function nudge(pi: Pick<ExtensionAPI, "on">, now = Date.now): void {
  let used = 0;
  const started = new Map<string, number>();
  pi.on("message_start", ({ message }) => {
    if (message.role === "user") used = 0;
  });
  pi.on("tool_call", ({ toolCallId }) => {
    started.set(toolCallId, now());
  });
  pi.on("tool_result", ({ toolCallId, content }) => {
    const seconds = Math.round((now() - (started.get(toolCallId) ?? now())) / 1000);
    started.delete(toolCallId);
    const lines: string[] = [];
    if (++used % EVERY === 0)
      lines.push(`이 일에 도구를 ${used}번 썼어요. 더 남았으면 지금 레인으로 넘기고, 넘겼다고 한 줄 답한 뒤 비워 두세요.`);
    if (seconds * 1000 > SLOW_MS)
      lines.push(`이 도구가 ${seconds}초 걸렸고, 그동안 소유자 글을 못 받았어요. 이런 일은 background나 레인으로 돌려요.`);
    if (lines.length) return { content: [...content, { type: "text" as const, text: `[리드 안내] ${lines.join(" ")}` }] };
  });
}
