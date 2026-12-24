import { type ArgvTemplate, ConfigError, type DoriConfig, fill } from "./config.ts";

type SpawnPolicy = { readonly tasks?: Readonly<Record<string, Readonly<Record<string, unknown>> | null>> } | null;

/** A misspelt machine or agent would quietly start the default command, maybe with another login. */
export const checkWorkerNames = (
  commands: DoriConfig["workerCommands"],
  machines: readonly string[],
  policy: unknown,
): void => {
  const tasks = (policy as SpawnPolicy)?.tasks;
  for (const [machine, agents] of Object.entries(commands ?? {})) {
    if (!machines.includes(machine)) throw new ConfigError(`invalid workerCommands.${machine}: unknown worker machine`);
    // Admission refuses a policy without tasks, with its own error.
    if (!tasks) continue;
    const named = [...new Set(Object.values(tasks).flatMap((task) => task?.[machine] ?? []))];
    const unknown = Object.keys(agents).find((agent) => !named.includes(agent));
    if (unknown !== undefined)
      throw new ConfigError(
        `invalid workerCommands.${machine}: the spawn policy names no agent ${JSON.stringify(unknown)} there (it names ${named.join(", ") || "none"})`,
      );
  }
};

/** What a dry run shows: the configured command without its prompt, or `default`. */
export const shownCommand = (command: ArgvTemplate | false | undefined, model: string): string[] | "default" =>
  command
    ? fill(
        command.filter((part) => part !== "{prompt}"),
        { model, prompt: "" },
      )
    : "default";
