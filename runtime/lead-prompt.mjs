// The lead's operating prompt as the lead should read it: runtime/LEAD.md through the prompt.lead join point.
//   node lead-prompt.mjs [LEAD.md] > rendered.md
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {joinPoint} from './aspects/index.mjs';

export const leadPrompt = joinPoint('prompt.lead', text => text);

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const file = process.argv[2] ?? fileURLToPath(new URL('./LEAD.md', import.meta.url));
  process.stdout.write(leadPrompt(readFileSync(file, 'utf8')));
}
