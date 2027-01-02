// The lead's operating prompt as the lead should read it: runtime/LEAD.md through the prompt.lead join point.
//   node lead-prompt.mjs [LEAD.md] > rendered.md
import {existsSync, readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {joinPoint} from './aspects/index.mjs';
import {privateFile, warn} from './aspects/personal.mjs';

export const leadPrompt = joinPoint('prompt.lead', text => text);

/** The first words of the LEAD.md in this repository. An installed file that begins with them is a plain copy of it. */
export const PUBLIC_BASE = '<!-- iyen-public-base';

/**
 * The file an instruction document (LEAD.md, DUTY.md, ONBOARDING.md) is read from: the installed one, where the machine's
 * own edits and the synced policy are, then the private layer's prompts/<name>, then the one in this repository. Copying
 * this repository over an installed LEAD.md therefore does not take the private one away.
 */
export function instructionFile(name, installed) {
  const has = installed !== undefined && existsSync(installed);
  if (has && !readFileSync(installed, 'utf8').startsWith(PUBLIC_BASE)) return installed;
  const own = privateFile(`prompts/${name}`);
  if (own && has) warn(`${installed} is the public base; reading ${own} without the synced policy until policy-sync/lead-sync.sh runs`);
  return own ?? (has ? installed : fileURLToPath(new URL(`./${name}`, import.meta.url)));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const file = process.argv[2] ?? fileURLToPath(new URL('./LEAD.md', import.meta.url));
  process.stdout.write(leadPrompt(readFileSync(file, 'utf8')));
}
