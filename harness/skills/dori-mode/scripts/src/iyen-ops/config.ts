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

// Lead lifecycle script: start, stop, preflight. Set IYEN_LEAD_CTL to override the default
// path for a non-standard checkout (the migration script location is operator-specific).
export const LEAD_CTL = process.env["IYEN_LEAD_CTL"] ?? join(HOME, "work/iyen-migrate/cutover-lead.sh");

export const LEAD_RESTART = fileURLToPath(new URL("../../../../../../runtime/pi-lead/restart.ts", import.meta.url));

export const LEAD_ATTACH = fileURLToPath(new URL("../../../../../../runtime/pi-lead/attach.ts", import.meta.url));
// The installed copy, the same code the lifecycle script starts.
export const LEAD_START = process.env["IYEN_LEAD_START"] ?? join(DORI, "runtime/pi-lead/start.ts");

export const DISPATCHER_PLIST = join(HOME, "Library/LaunchAgents/com.iyen.dori.lead-dispatcher.plist");
export const LAUNCHD_DOMAIN = `gui/${process.getuid?.() ?? 501}`;
export const LAUNCHD_DISPATCHER = "com.iyen.dori.lead-dispatcher";
export const SERVICE_PREFIX = "com.iyen.dori";

// `iyen compact` edits both the installed copy and the stage mirror so a re-install from the
// stage will not undo the change.
export const START_TS_LIVE = join(DORI, "runtime/pi-lead/start.ts");
export const START_TS_STAGE = join(DORI, "backups/pi-cutover/new/runtime/pi-lead/start.ts");

export const DEFAULT_LEAD_NAME = "lead";
