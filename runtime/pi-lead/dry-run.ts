import { createBashTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** The shell line that runs `command` in cron/lib/dry-run/sandbox; nothing of the model's text runs outside it. */
export const sandboxed = (command: string, [program, dir, root]: string[]): string =>
  `exec ${[program, `${dir}/work`, root, "/bin/bash", "-c", command].map(quote).join(" ")}`;

/**
 * For run-job --dry-run. agent.ts starts pi with --no-builtin-tools, so if this file did not load the model would have
 * no tool at all. It gives back one tool, a sandboxed bash. read, write and edit run inside pi, outside any sandbox.
 */
export default function dryRun(pi: Pick<ExtensionAPI, "on" | "registerTool">, env: NodeJS.ProcessEnv = process.env): void {
  const place = [env.DORI_DRY_RUN_SANDBOX, env.DORI_DRY_RUN_DIR, env.DORI_CRON_ROOT];
  if (place.some((path) => !path)) throw new Error("dry run without its sandbox settings");
  const bash = createBashTool(process.cwd(), {
    shellPath: "/bin/bash",
    exposeSessionEnvironment: false,
    spawnHook: ({ command, cwd }) => ({
      command: sandboxed(command, place as string[]),
      cwd,
      env: Object.fromEntries(["HOME", "PATH", "TZ", "LANG", "IYEN_PRIVATE_DIR", "IYEN_DIR", "IYEN_CODE", "IYEN_NODE"].flatMap((name) => (env[name] ? [[name, env[name]]] : []))),
    }),
  });
  pi.registerTool(bash);
  pi.on("tool_call", ({ toolName }) =>
    toolName === "bash" ? undefined : { block: true, reason: `${toolName} cannot be sandboxed in a dry run` },
  );
}
