import { handle } from "./ingress.ts";
import type { Env } from "./run-agent.ts";

export { RunAgent } from "./run-agent.ts";
export default { fetch: (req: Request, env: Env) => handle(req, env) } satisfies ExportedHandler<Env>;
