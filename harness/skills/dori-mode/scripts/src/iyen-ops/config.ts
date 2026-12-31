// Paths and identifiers for iyen ops commands. Everything is derived from $HOME except when overridden.
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { iyenHome } from "../../../../../../runtime/home.mjs";

export const HOME = homedir();
export const DORI = iyenHome();
export const CONFIG = process.env["DORI_CONFIG"] ?? join(DORI, "config.json");

export const INBOX_DIR = join(DORI, "state/unified-inbox");
export const DISPATCHER_HEALTH = join(INBOX_DIR, "dispatcher-health.json");
export const LEAD_LEASE = join(INBOX_DIR, "lead-lease.json");
export const LEAD_HALT = join(INBOX_DIR, "lead-halt.json");

// After the move the state folder holds no code, so the checkout's copy is run.
export const INBOX_BIN =
  DORI === join(HOME, ".iyen")
    ? fileURLToPath(new URL("../../../../../../bin/inbox", import.meta.url))
    : join(HOME, ".dori/bin/inbox");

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

export const DEFAULT_LEAD_NAME = "lead";
