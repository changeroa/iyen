import { rmSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { atomic, json } from "../slack-common.mjs";
import { billingProblem, freshPath, ONBOARDING, subscriptionEnv } from "./start.ts";
import { type Halt, makeHalt, PROVIDER } from "./subscription.ts";

type Choice = { provider: string; id: string };
const status = "자동 수신과 모델 호출 일시 정지 · /model로 구독 모델 변경";

/** Own the quota pause for one lease. Probes carry no conversation or inbox data. */
export function quotaPause(
  pi: ExtensionAPI,
  path: string,
  probe = (model: string) => billingProblem(subscriptionEnv(process.env), model),
) {
  let ctx: ExtensionContext | undefined;
  let halt: Halt | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  // A late rename from an older failed probe must not restore a pause after recovery.
  let saving = Promise.resolve();
  let onboarding = false;

  function schedule() {
    clearTimeout(timer);
    if (!halt || !ctx) return;
    const delay = Math.min(15, 2 ** (halt.failures - 1)) * 60_000;
    timer = setTimeout(() => requestCheck(ctx?.model), delay);
    timer.unref();
  }

  function requestCheck(model?: Choice) {
    void check(model).catch((error) => {
      ctx?.ui.notify(String(error), "error");
      schedule();
    });
  }

  async function check(model?: Choice) {
    if (!halt || !ctx) return;
    clearTimeout(timer);
    const current = ++generation;
    if (model?.provider !== PROVIDER) {
      ctx.ui.setStatus("quota", status);
      ctx.ui.notify("구독을 확인할 수 있는 claude-sdk 모델을 선택해 주세요.", "warning");
      return;
    }
    ctx.ui.setStatus("quota", "구독 확인 중 · " + model.id);
    const problem = await probe(model.id).catch((error) => String(error));
    await saving;
    if (current !== generation || !ctx || !halt) return;
    if (problem) {
      halt = makeHalt(problem, halt, Date.now(), model.provider, model.id);
      const write = atomic(path, halt);
      saving = write.catch(() => {});
      await write;
      if (current !== generation || !ctx) return;
      ctx.ui.setStatus("quota", status);
      ctx.ui.notify(problem, "warning");
      schedule();
      return;
    }
    rmSync(path, { force: true });
    halt = null;
    ctx.ui.setStatus("quota", undefined);
    ctx.ui.notify("구독 확인 완료 · 자동 수신 재개", "info");
    if (onboarding) {
      onboarding = false;
      rmSync(freshPath(), { force: true });
      pi.sendUserMessage(ONBOARDING);
    }
  }

  async function refresh() {
    const saved: Halt | null = await json(path, null);
    if (!ctx || !saved?.probeRequired) return;
    halt = saved;
    ctx.ui.setStatus("quota", status);
    ctx.ui.notify(saved.reason, "warning");
    schedule();
  }

  pi.on("message_end", async ({ message }) => {
    if (message.role === "assistant" && message.stopReason === "error") await refresh();
  });
  pi.on("model_select", ({ model }) => {
    if (halt) requestCheck(model);
  });
  pi.on("input", (event, context) => {
    if (!halt) return;
    if (event.source === "interactive") context.ui.setEditorText(event.text);
    context.ui.notify(status, "warning");
    return { action: "handled" };
  });

  return {
    async start(context: ExtensionContext, fresh = false) {
      ctx = context;
      onboarding = fresh;
      await refresh();
    },
    paused: () => !!halt,
    stop() {
      generation++;
      clearTimeout(timer);
      ctx = undefined;
      halt = null;
    },
  };
}
