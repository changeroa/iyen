// Shape of dui.config.json, which lives outside the repository. It holds paths to secret files, never secrets.
import { readFile } from "node:fs/promises";
import { z } from "zod";

const duiConfigSchema = z.object({
  ingestUrl: z.string().url(),
  linear: z.object({ teamKey: z.string().min(1), waitLabelId: z.string().uuid() }),
  paths: z.object({
    lanes: z.string().min(1), explain: z.string().min(1), worklog: z.string().min(1), ingestToken: z.string().min(1),
    redactTerms: z.string().min(1).optional(),
  }),
  asksOwnerPattern: z.string().min(1),
}).strict();

export async function loadDuiConfig(path) {
  return duiConfigSchema.parse(JSON.parse(await readFile(path, "utf8")));
}
