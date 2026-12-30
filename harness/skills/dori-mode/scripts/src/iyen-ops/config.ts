// Paths and identifiers for iyen ops commands. Everything is derived from $HOME except when overridden.
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const HOME = homedir();
export const DORI = join(HOME, ".dori");

export const INBOX_DIR = join(DORI, "state/unified-inbox");
export const DISPATCHER_HEALTH = join(INBOX_DIR, "dispatcher-health.json");
export const LEAD_LEASE = join(INBOX_DIR, "lead-lease.json");
export const LEAD_HALT = join(INBOX_DIR, "lead-halt.json");

export const INBOX_BIN = join(DORI, "bin/inbox");

const PI_LEAD = new URL("../../../../../../runtime/pi-lead/", import.meta.url);
const piLead = (name: string) => fileURLToPath(new URL(name, PI_LEAD));

// Lead lifecycle script: start, stop, preflight. It and the lead it starts come from this checkout.
export const LEAD_CTL = process.env["IYEN_LEAD_CTL"] ?? piLead("lead-ctl.sh");
/** What the pi lead loads from the checkout, installed there with `bun install`. */
export const LEAD_DEPENDENCY = piLead("node_modules/pi-claude-subscription/src/index.ts");

export const LEAD_RESTART = piLead("restart.ts");
export const LEAD_ATTACH = piLead("attach.ts");
export const LEAD_START = process.env["IYEN_LEAD_START"] ?? piLead("start.ts");

export const DISPATCHER_PLIST = join(HOME, "Library/LaunchAgents/com.iyen.dori.lead-dispatcher.plist");
export const LAUNCHD_DOMAIN = `gui/${process.getuid?.() ?? 501}`;
export const LAUNCHD_DISPATCHER = "com.iyen.dori.lead-dispatcher";
export const SERVICE_PREFIX = "com.iyen.dori";

// `iyen compact` edits both the installed copy and the stage mirror so a re-install from the
// stage will not undo the change.
export const START_TS_LIVE = join(DORI, "runtime/pi-lead/start.ts");
export const START_TS_STAGE = join(DORI, "backups/pi-cutover/new/runtime/pi-lead/start.ts");

export const DEFAULT_LEAD_NAME = "lead";
