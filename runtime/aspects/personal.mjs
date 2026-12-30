// Personal-data aspect. Core dori code names people, channels and hosts only by role ('@owner', '@board-channel');
// this module alone knows their IDs. It loads $IYEN_PRIVATE_DIR (default ~/.dori/private) once per directory and
// gives the advice that ./index.mjs attaches to each join point. Without that directory every advice passes values
// through unchanged after one warning, so core keeps running. See docs/ASPECTS.md.
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';

// The same choice as ../home.mjs. This folder is also installed without it, next to the guardrail.
const stateHome = env => env.IYEN_HOME || join(homedir(), existsSync(join(homedir(), '.iyen/.home')) ? '.iyen' : '.dori');
export const privateDir = (env = process.env) => env.IYEN_PRIVATE_DIR || join(stateHome(env), 'private');

const warned = new Set();
function warn(message) {
  if (warned.has(message)) return;
  warned.add(message);
  process.stderr.write(`[personal-aspect] ${message}\n`);
}

// people.json: {"roles": {"<role>": {"<platform>": "<id>" | ["<id>", ...]}}}; the first ID is the outbound one.
let loaded;
export function load(dir = privateDir()) {
  if (loaded?.dir === dir) return loaded;
  let roles = {};
  try {
    roles = JSON.parse(readFileSync(join(dir, 'identity', 'people.json'), 'utf8')).roles ?? {};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    warn(`${join(dir, 'identity', 'people.json')} not found; personal advice is a no-op`);
  }
  const byId = {};
  for (const [role, platforms] of Object.entries(roles))
    for (const [platform, ids] of Object.entries(platforms))
      for (const value of [ids].flat()) (byId[platform] ??= new Map()).set(value, `@${role}`);
  loaded = {dir, roles, byId};
  return loaded;
}

const first = ids => (ids == null ? undefined : [ids].flat()[0]);
export const idOf = (role, platform, p = load()) => first(p.roles[role]?.[platform]);
export const roleOf = (value, platform, p = load()) => p.byId[platform]?.get(value);

// '@role' -> the platform ID; anything else (unknown roles too) is returned as it is.
export function expand(value, platform, p = load()) {
  if (typeof value !== 'string' || !value.startsWith('@')) return value;
  return idOf(value.slice(1), platform, p) ?? value;
}
const expandFields = (object, platform) =>
  object && typeof object === 'object' && !Array.isArray(object)
    ? Object.fromEntries(Object.entries(object).map(([key, value]) => [key, expand(value, platform)]))
    : object;

// Adds <field>_role next to every top-level string field whose value is a known ID; the fields themselves stay.
function annotate(object, platform) {
  if (!object || typeof object !== 'object') return object;
  const roles = {};
  for (const [key, value] of Object.entries(object)) {
    const role = typeof value === 'string' ? roleOf(value, platform) : undefined;
    if (role) roles[`${key}_role`] = role;
  }
  return {...object, ...roles};
}

// {{@role:platform}} -> ID in prompts, job files and lane briefs; an unknown token stays visible.
export const renderText = (text, p = load()) =>
  text.replace(/\{\{@([\w-]+):([\w-]+)\}\}/g, (token, role, platform) => idOf(role, platform, p) ?? token);

// <!-- private-include: prompts/x.md --> public fallback <!-- /private-include -->
function includePrivate(text, dir = load().dir) {
  return text.replace(/<!-- private-include: (\S+) -->\n?([\s\S]*?)<!-- \/private-include -->\n?/g, (block, rel, fallback) => {
    try {
      const body = readFileSync(join(dir, rel), 'utf8');
      return body.endsWith('\n') ? body : `${body}\n`;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      warn(`${join(dir, rel)} not found; keeping the public fallback`);
      return fallback;
    }
  });
}

// Every known personal value becomes its role name, longest first so an ID inside a longer one is not split.
function maskValues(text, p = load()) {
  const pairs = Object.values(p.byId).flatMap(map => [...map]).sort(([a], [b]) => b.length - a.length);
  let out = text;
  for (const [value, role] of pairs) out = out.split(value).join(role);
  return out;
}

// Advice: each receives the core function and the arguments of the call it wraps.
export const advice = {
  slackApi: async (fn, token, method, params) => {
    const result = await fn(token, method, expandFields(params, 'slack'));
    if (!Array.isArray(result?.messages)) return result;
    return {...result, messages: result.messages.map(message => annotate(message, 'slack'))};
  },
  slackSend: (fn, channel, ...rest) => fn(expand(channel, 'slack'), ...rest),
  telegramSend: (fn, text, options) => fn(text, expandFields(options, 'telegram')),
  discordInbound: (fn, event, ...rest) => fn(annotate(event, 'discord'), ...rest),
  principal: (fn, id) => {
    const role = typeof id === 'string' && id.startsWith('slack:') ? roleOf(id.slice(6), 'slack') : undefined;
    return fn(role ? `slack:${role}` : id);
  },
  principalChannel: (fn, principal, channel) => fn(principal, roleOf(channel, 'slack') ?? channel),
  cronDiscover: (fn, roots, job) => {
    const jobs = join(load().dir, 'jobs');
    return fn(existsSync(jobs) ? [...roots, jobs] : roots, job);
  },
  renderPrompt: (fn, text) => renderText(fn(text)),
  renderLead: (fn, text) => renderText(includePrivate(fn(text))),
  renderBrief: (fn, text) => renderText(fn(text)),
  redact: (fn, text, ...rest) => fn(typeof text === 'string' ? maskValues(text) : text, ...rest),
  tailnetLink: (fn, host, ...rest) => fn(expand(host, 'tailnet'), ...rest),
};
