// Which settings of the private layer are missing or still hold an example value:  node runtime/private-check.mjs [dir]
// It prints names only, never a value, and changes nothing. Exit 0 = complete, 1 = something is missing.
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {privateDir} from './aspects/personal.mjs';

const EXAMPLE = fileURLToPath(new URL('../private.example', import.meta.url));
// Only the example names these; another machine has people and channels of its own there.
const OWN = ['partner', 'guest-work-channel'];
const people = dir => {
  const file = join(dir, 'identity/people.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
};
const filled = value => [value].flat().some(id => typeof id === 'number' || (typeof id === 'string' && id.trim() !== ''));
const envNames = file => existsSync(file) ? new Map([...readFileSync(file, 'utf8').matchAll(/^(?:export )?(\w+)=(.*)$/gm)].map(([, name, value]) => [name, value])) : new Map();

export function missingSettings(dir = privateDir(), example = EXAMPLE) {
  const have = people(dir).roles ?? {}, out = [];
  for (const [role, platforms] of Object.entries(people(example).roles))
    for (const [platform, sample] of Object.entries(platforms)) {
      if (OWN.includes(role)) continue;
      const name = `identity/people.json roles.${role}.${platform}`, value = have[role]?.[platform];
      if (!filled(value)) out.push(`missing ${name}`);
      else if (dir !== example && [value].flat().some(id => [sample].flat().includes(id))) out.push(`example value in ${name}`);
    }
  const principals = join(dir, 'guardrail/principals.json');
  if (!existsSync(principals)) out.push('missing guardrail/principals.json');
  else {
    const {principals: list = [], guestWorkChannels = []} = JSON.parse(readFileSync(principals, 'utf8'));
    const roles = [...list.flatMap(p => [...(p.slack ?? []), ...Object.keys(p.channels ?? {})]), ...guestWorkChannels];
    for (const role of new Set(roles)) if (!filled(have[role.slice(1)]?.slack)) out.push(`missing identity/people.json roles.${role.slice(1)}.slack (named in guardrail/principals.json)`);
  }
  const job = 'jobs/fomodang-ig-reels/job.env', own = envNames(join(dir, job));
  for (const [name, sample] of envNames(join(example, job))) {
    if (!own.get(name)) out.push(`missing ${job} ${name}`);
    else if (dir !== example && own.get(name) === sample) out.push(`example value in ${job} ${name}`);
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2] ?? privateDir(), missing = missingSettings(dir);
  console.log(missing.length ? missing.join('\n') : `complete: ${dir}`);
  process.exitCode = missing.length ? 1 : 0;
}
