// Dispatcher for the ops side of `iyen`: everything but `launch`.
import * as attach from "./attach.ts";
import * as compact from "./compact.ts";
import * as inbox from "./inbox.ts";
import * as lead from "./lead.ts";
import * as panes from "./panes.ts";
import * as status from "./status.ts";

interface Command {
  name: string;
  summary: string;
  run(args: string[]): Promise<number>;
}

export const OPS_COMMANDS: Command[] = [status, panes, attach, lead, compact, inbox];

export function opsUsageLines(): string[] {
  const w = Math.max(...OPS_COMMANDS.map((c) => c.name.length));
  return OPS_COMMANDS.map((c) => `  ${c.name.padEnd(w)}  ${c.summary}`);
}

export async function runOps(name: string, args: string[]): Promise<number> {
  const cmd = OPS_COMMANDS.find((c) => c.name === name);
  if (!cmd) {
    console.error(`iyen: no such command: ${name}`);
    return 1;
  }
  return await cmd.run(args);
}

export function isOpsCommand(name: string): boolean {
  return OPS_COMMANDS.some((c) => c.name === name);
}
