// Where the lead keeps its settings and state: $IYEN_HOME, else ~/.iyen once the move there has finished, else ~/.dori.
// The move writes ~/.iyen/.home last, so a half copied ~/.iyen is never used.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function iyenHome(env = process.env, home = homedir()) {
  if (env.IYEN_HOME) return env.IYEN_HOME;
  const moved = join(home, '.iyen');
  return existsSync(join(moved, '.home')) ? moved : join(home, '.dori');
}
export const root = iyenHome();
// The folder that holds this code's runtime/, bin/ and cron/: ~/.dori for the copy installed there, else the checkout.
export const code = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
