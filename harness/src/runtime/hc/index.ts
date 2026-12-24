import type { Exec } from "../exec.ts";
import { spawnExec } from "../exec.ts";
import type {
  AgentIdentity,
  CloseScope,
  CreateSpec,
  DeliverOptions,
  DeliverOutcome,
  Key,
  Probe,
  ReadOptions,
  SessionInfo,
  SessionRef,
  SessionRuntime,
  SubmitResult,
} from "../types.ts";
import { HC_LIMIT_MS } from "./exec.ts";
import { deliver, keys, read, typeIntoShell } from "./deliver.ts";
import { probe } from "./probe.ts";
import { close, create, type HcPlacement, list, selfRef, start } from "./sessions.ts";

/** How long one call to a hub may take: a connection that went away without a word must not hold the caller. */
export const HUB_LIMIT_MS = HC_LIMIT_MS;

export type HcRuntimeOptions = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
  readonly placement?: HcPlacement;
  /** The terminal's shell argv; default the user's `$SHELL` (else `sh`) on this machine. */
  readonly shell?: readonly string[];
};

/** herdr-core (`hc`) behind the session runtime interface, one `hc --json` call per step. */
export class HcRuntime implements SessionRuntime {
  readonly kind = "hc";
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;

  constructor(
    private readonly exec: Exec = spawnExec,
    private readonly options: HcRuntimeOptions = {},
  ) {
    this.env = options.env ?? process.env;
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.log = options.log ?? ((line) => void process.stderr.write(`${line}\n`));
  }

  /**
   * Where a session is asked for: a terminal of another machine (`machine/t7`) through the hub it was opened on, else
   * this core. A record without a hub is asked for through IYEN_HC_BIN. Only `hc` can be sent there: a pid the hub
   * reports means nothing to this machine's `ps`.
   */
  private at(ref: SessionRef): { readonly exec: Exec; readonly id: string } {
    const hub = ref.hub ?? (ref.id.includes("/") ? { hc: this.env["IYEN_HC_BIN"] || "hc", id: ref.id } : undefined);
    if (hub === undefined) return { exec: this.exec, id: ref.id };
    const exec: Exec = async (cmd, argv) =>
      cmd === "hc"
        ? this.exec(hub.hc, argv, { timeoutMs: HUB_LIMIT_MS })
        : { code: 127, stdout: "", stderr: `${cmd} runs on this machine only` };
    return { exec, id: hub.id };
  }

  self(): SessionRef | undefined {
    return selfRef(this.env);
  }

  /** hc has no workspaces: a group is only the `dori.group` label value. */
  async createGroup(label: string, _cwd: string): Promise<string> {
    return label;
  }

  create(spec: CreateSpec): Promise<SessionRef> {
    return create(this.exec, spec, this.options.shell ?? [this.env["SHELL"] || "sh"], this.options.placement);
  }

  start(ref: SessionRef, command: string): Promise<void> {
    const { exec, id } = this.at(ref);
    return start(exec, id, command);
  }

  list(filter?: { readonly group?: string }): Promise<readonly SessionInfo[]> {
    return list(this.exec, filter?.group);
  }

  probe(ref: SessionRef): Promise<Probe> {
    const { exec, id } = this.at(ref);
    return probe(exec, id);
  }

  read(ref: SessionRef, lines: number, opts?: ReadOptions): Promise<string> {
    const { exec, id } = this.at(ref);
    return read(exec, id, lines, opts?.unwrapped ?? false);
  }

  deliver(ref: SessionRef, text: string, opts?: DeliverOptions): Promise<DeliverOutcome> {
    const { exec, id } = this.at(ref);
    return deliver(exec, id, text, opts);
  }

  /**
   * Always `changed`, touching nothing: hc's send pastes and presses Enter in one step, so it never leaves typed text
   * waiting for an Enter. A `typed` entry can only come from another runtime (a migrated record), and pressing Enter
   * here would submit whatever a person has in this input instead (#108).
   */
  async submitTyped(_ref: SessionRef, _into: AgentIdentity): Promise<SubmitResult> {
    return "changed";
  }

  typeIntoShell(ref: SessionRef, text: string): Promise<boolean> {
    const { exec, id } = this.at(ref);
    return typeIntoShell(exec, id, text);
  }

  keys(ref: SessionRef, names: readonly Key[]): Promise<void> {
    const { exec, id } = this.at(ref);
    return keys(exec, id, names);
  }

  /** Kill then remove; hc has no container, so the scope does not change anything. */
  close(ref: SessionRef, _scope?: CloseScope): Promise<void> {
    const { exec, id } = this.at(ref);
    return close(exec, id, this.sleep, this.log);
  }
}
