import { Agent } from "agents";
import { PiHarness } from "agents/harness/pi";
import type { Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, type Extension, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { findSkill, Mcp, offeredTools, readDigest, resultText } from "./mcp.ts";
import { ACTIVE, canonical, sha256, type CreateRun, type RunView } from "./protocol.ts";
import {
  appendEvent, beginTool, createRun, endTool, inflightTools, migrateRunLog, pinSkill, readEvents, runOf, setResult, setSession,
  setStatus, skillOf, toolsOf, type Sql,
} from "./run-log.ts";

export interface Env {
  RUNS: DurableObjectNamespace<RunAgent>;
  /** JSON object mapping sha256(lead token) to lead id. Removing an entry revokes that token. */
  LEAD_TOKENS: string;
  /** Comma-separated server allowlist; a run may use only tools in both this list and its request. */
  ALLOWED_TOOLS: string;
  SKILLAR_MCP_URL: string;
  SKILLAR_MCP_TOKEN?: string;
  LITELLM_BASE_URL: string;
  LITELLM_KEY: string;
  MODEL_ID: string;
  MAX_TURNS?: string;
}
export type Reply = { status: number; body: unknown };

const PROVIDER_ID = "litellm";
const text = (t: string): ToolExecutionResult => ({ output: [{ type: "text", text: t }] });
const fail = (t: string): ToolExecutionResult => ({ output: [{ type: "text", text: t }], isError: true });
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max)}…` : value;
const refsOf = (value: readonly string[] | undefined) => (value ?? []).filter(ref => ref.trim()).slice(0, 32).map(ref => clip(ref, 512));

function liteLlmModel(env: Env): Model<"openai-completions"> {
  return {
    id: env.MODEL_ID, name: `${env.MODEL_ID} (LiteLLM)`, api: "openai-completions", provider: PROVIDER_ID, baseUrl: env.LITELLM_BASE_URL,
    reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4_096,
    compat: { supportsStore: false },
  };
}

/** One invoked run per object, built like talk-pi's TalkPi: an Agents SDK object that hosts a pi-durable session. */
export class RunAgent extends Agent<Env> {
  readonly registry = createRegistry();
  readonly lane: Extension = this.laneExtension();
  private skillChecked = false;
  private driving = false;
  private watching = false;

  readonly harness = new PiHarness({
    harness: ({ storage, context, onWake }) => {
      const models = createModels();
      models.setProvider(createProvider({
        id: PROVIDER_ID, baseUrl: this.env.LITELLM_BASE_URL,
        auth: { apiKey: { name: "LiteLLM virtual key", resolve: async () => ({ auth: { apiKey: this.env.LITELLM_KEY }, source: "LITELLM_KEY" }) } },
        models: [liteLlmModel(this.env)], api: openAICompletionsApi(),
      }));
      return Harness.open(storage, { models, registry: this.registry, onWake }, context);
    },
    defaults: { model: { provider: PROVIDER_ID, id: this.env.MODEL_ID }, maxTurns: Number(this.env.MAX_TURNS ?? 40) },
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.registry.install(this.lane);
    this.lifecycle.use(this.harness);
    migrateRunLog(this.log);
  }

  private get log(): Sql { return this.sql.bind(this) as unknown as Sql; }
  private run() { return runOf(this.log); }
  private block(reason: string): void {
    this.ctx.storage.transactionSync(() => { setStatus(this.log, "blocked"); appendEvent(this.log, "blocker", reason); });
  }

  async onStart(): Promise<void> {
    const run = this.run();
    if (run && ACTIVE.has(run.status)) await this.schedule(0, "drive", null, { idempotent: true });
  }

  async create(lead: string, request: CreateRun): Promise<Reply> {
    const hash = await sha256(canonical(request));
    const existing = this.run();
    if (existing) {
      if (existing.lead_id !== lead || existing.request_hash !== hash) return { status: 409, body: { error: "launch_id already used with a different request", run_id: existing.run_id } };
      return { status: 200, body: { run_id: existing.run_id, status: existing.status, existing: true } };
    }
    createRun(this.log, { run_id: this.name, lead_id: lead, launch_id: request.launch_id, request: JSON.stringify(request), request_hash: hash });
    await this.schedule(0, "drive");
    return { status: 202, body: { run_id: this.name, status: "queued" } };
  }

  async read(lead: string, afterSeq: number): Promise<Reply> {
    const run = this.run();
    if (!run || run.lead_id !== lead) return { status: 404, body: { error: "run not found" } };
    // A lead's poll also wakes an object whose schedule was lost, like talk-pi's mailboxRead.
    if (ACTIVE.has(run.status) && !this.driving && !this.watching) await this.schedule(0, "drive", null, { idempotent: true });
    const page = readEvents(this.log, afterSeq);
    const view: RunView = { run_id: run.run_id, status: run.status, last_seq: page.last, events: page.events, more: page.more };
    return { status: 200, body: view };
  }

  async cancel(lead: string): Promise<Reply> {
    const run = this.run();
    if (!run || run.lead_id !== lead) return { status: 404, body: { error: "run not found" } };
    if (run.status === "done" || run.status === "cancelled") return { status: 200, body: { run_id: run.run_id, status: run.status } };
    const inflight = inflightTools(this.log);
    this.ctx.storage.transactionSync(() => {
      setStatus(this.log, "cancelled");
      appendEvent(this.log, "halted", inflight.length
        ? `Cancelled by the lead while tool ${inflight.join(", ")} was in flight; its outcome is unknown and it will not be replayed`
        : "Cancelled by the lead");
    });
    this.halt();
    return { status: 200, body: { run_id: run.run_id, status: "cancelled" } };
  }

  /**
   * Pins the skill and submits the brief to the pi session, then returns: a scheduler job must not hold the object
   * while the model works. Rerunning it after a restart finds the same submission by its operation id.
   */
  async drive(): Promise<void> {
    if (this.driving) return;
    this.driving = true;
    try {
      let run = this.run();
      if (!run || !ACTIVE.has(run.status)) return;
      setStatus(this.log, "running");
      const request = JSON.parse(run.request) as CreateRun;
      if (!skillOf(run)) {
        try {
          const mcp = await Mcp.open(this.env);
          const skill = await findSkill(mcp, clip(request.brief, 500));
          const tools = await offeredTools(mcp, request.allowed_tools, this.env.ALLOWED_TOOLS);
          this.ctx.storage.transactionSync(() => {
            pinSkill(this.log, skill, tools);
            appendEvent(this.log, "milestone", `Pinned skill ${skill.uri} (sha256 ${skill.digest.slice(0, 12)})`, [skill.uri]);
          });
          this.skillChecked = true;
        } catch (error) {
          if (this.run()?.status === "running") this.block(`Skill could not be pinned: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        run = this.run()!;
      }
      let sessionId = run.session_id;
      if (!sessionId) {
        sessionId = (await this.harness.sessions.create({ agent: { extensions: [this.lane] } })).id;
        setSession(this.log, sessionId);
      }
      const brief = `${request.brief}\n\n# Done conditions\n${request.done_conditions.map(c => `- ${c}`).join("\n")}`;
      const operationId = `run:${run.run_id}`;
      await this.harness.session(sessionId).submit(brief, { operationId });
      this.watch(sessionId, operationId);
    } finally {
      this.driving = false;
    }
  }

  /** Detached: a run that ends without finish or ask_lead, or unanswered, becomes a blocker. */
  private watch(sessionId: string, operationId: string): void {
    if (this.watching) return;
    this.watching = true;
    void this.harness.session(sessionId).wait(operationId)
      .then(out => {
        if (this.run()?.status !== "running") return;
        this.block(out.status === "done" ? "Model ended its turn without finish or ask_lead" : `Run ended unanswered: ${out.reason ?? "unknown"}`);
      })
      .catch(error => { if (this.run()?.status === "running") console.error(JSON.stringify({ event: "run_wait_failed", error: String(error) })); })
      .finally(() => { this.watching = false; });
  }

  /** Aborts the session without waiting: an abort settles only once a tool already running returns. */
  halt(): void {
    const sessionId = this.run()?.session_id;
    if (sessionId) void this.harness.session(sessionId).abort().catch(error => console.error(JSON.stringify({ event: "run_abort_failed", error: String(error) })));
  }

  private laneExtension(): Extension {
    const Report = obj({ summary: str({ description: "Verified progress, one or two sentences." }), evidence_refs: opt(arr(str())) });
    const reportMilestone: ToolRegistration<typeof Report> = {
      name: "report_milestone", description: "Report verified progress to the lead.", parameters: Report, replay: "safe",
      execute: async (args, api) => { appendEvent(this.log, "milestone", clip(args.summary, 2000), refsOf(args.evidence_refs), `call:${api.callId}`); return text("recorded"); },
    };
    const Question = obj({ question: str({ description: "What you need the lead to decide." }) });
    const askLead: ToolRegistration<typeof Question> = {
      name: "ask_lead", description: "Ask the lead a question. The run stops and waits for the lead.", parameters: Question, replay: "safe",
      execute: async (args, api) => {
        this.ctx.storage.transactionSync(() => { appendEvent(this.log, "question", clip(args.question, 2000), [], `call:${api.callId}`); setStatus(this.log, "waiting"); });
        return { ...text("asked; the run waits for the lead"), control: { terminate: true } };
      },
    };
    const Finish = obj({ summary: str(), evidence_refs: arr(str({ description: "References that prove each done condition." })) });
    const finish: ToolRegistration<typeof Finish> = {
      name: "finish", description: "Claim completion with evidence for the done conditions.", parameters: Finish, replay: "safe",
      execute: async (args, api) => {
        const summary = clip(args.summary, 2000), refs = refsOf(args.evidence_refs);
        this.ctx.storage.transactionSync(() => {
          appendEvent(this.log, "done", summary, refs, `call:${api.callId}`); setStatus(this.log, "done"); setResult(this.log, { summary, evidence_refs: refs });
        });
        return { ...text("completion claimed"), control: { terminate: true } };
      },
    };
    const McpCall = obj({ name: str({ description: "An allowed tool name from the run's tool list." }), arguments: opt(map(unknown())) });
    // Not replay-safe: pi-durable commits the call's intent first and never reruns it after an interruption.
    const mcpTool: ToolRegistration<typeof McpCall> = {
      name: "mcp_tool", description: "Call one of this run's allowed skillar MCP tools.", parameters: McpCall,
      execute: async (args, api) => {
        const run = this.run();
        if (!run || !toolsOf(run).some(tool => tool.name === args.name)) return fail(`tool ${args.name} is not allowed for this run`);
        beginTool(this.log, api.callId, args.name);
        const result = await (await Mcp.open(this.env)).call(args.name, args.arguments ?? {});
        endTool(this.log, api.callId);
        if (this.run()?.status !== "running") return fail("run is no longer running; result discarded");
        return result?.isError ? fail(clip(resultText(result), 16_384)) : text(clip(resultText(result) || JSON.stringify(result ?? null), 16_384));
      },
    };
    return {
      name: "iyen.invoked",
      tools: [reportMilestone, askLead, finish, mcpTool] as unknown as ToolRegistration[],
      sections: [{
        key: "skill",
        render: () => {
          const run = this.run(), skill = run && skillOf(run);
          if (!run || !skill) return undefined;
          const tools = toolsOf(run).map(tool => `- ${tool.name}: ${tool.description}`).join("\n") || "- (none)";
          return `You are an invoked Iyen lane. Follow the pinned skill and the brief. Use report_milestone for verified progress, ask_lead when you need a decision, and finish with evidence once the done conditions hold.\n\n# Skill ${skill.uri}\n${skill.text}\n\n# Tools you may call through mcp_tool\n${tools}`;
        },
      }],
      hooks: [{ task: "pi.tool", handlers: {
        beforeTool: async () => {
          const run = this.run();
          if (!run || run.status !== "running") return { block: `run is ${run?.status ?? "missing"}` };
          const skill = skillOf(run);
          if (skill && !this.skillChecked) {
            const digest = await readDigest(await Mcp.open(this.env), skill.uri);
            if (digest !== skill.digest) {
              this.block(`Pinned skill ${skill.uri} is ${digest ? "changed" : "unreadable"} on resume; not continuing with a different version`);
              await this.schedule(0, "halt", null, { idempotent: true });
              return { block: "pinned skill changed" };
            }
            this.skillChecked = true;
          }
          return undefined;
        },
        afterTool: async (call: { name: string; arguments?: Record<string, unknown> }, result: ToolExecutionResult) => {
          if (call.name !== "mcp_tool" || !result.diagnostics?.some(d => d.code === "interrupted")) return undefined;
          if (this.run()?.status === "running") {
            this.block(`Tool ${String(call.arguments?.name)} has an unknown outcome after an interruption; it was not replayed`);
            await this.schedule(0, "halt", null, { idempotent: true });
          }
          return undefined;
        },
      } }],
    };
  }
}
