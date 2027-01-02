// Personal-data aspect. Core dori code names people, channels and hosts only by role ('@owner', '@board-channel');
// this module alone knows their IDs. It loads $IYEN_PRIVATE_DIR (default ~/.dori/private) once per directory and
// gives the advice that ./index.mjs attaches to each join point. A setting that is missing or empty is named once on
// stderr, gives no one any rights, and is never sent to: a send to a role without an ID throws. See docs/ASPECTS.md.
import {existsSync, readFileSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {homedir} from 'node:os';

// The same choice as ../home.mjs. This folder is also installed without it, next to the guardrail.
const stateHome = env => env.IYEN_HOME || join(homedir(), existsSync(join(homedir(), '.iyen/.home')) ? '.iyen' : '.dori');
export const privateDir = (env = process.env) => env.IYEN_PRIVATE_DIR || join(stateHome(env), 'private');

const warned = new Set();
export function warn(message) {
  if (warned.has(message)) return;
  warned.add(message);
  process.stderr.write(`[personal-aspect] ${message}\n`);
}

const setting = (role, platform) => `setting missing: identity/people.json roles.${role}.${platform}`;
/** A file of the private layer, or undefined when it has none of that name. */
export function privateFile(rel, dir = privateDir()) {
  const file = join(dir, rel);
  return existsSync(file) ? file : undefined;
}

// people.json: {"roles": {"<role>": {"<platform>": "<id>" | ["<id>", ...]}}}; the first ID is the outbound one.
// An empty value is no value: matched against an event without a user it would name a stranger the owner.
const given = ids => [ids].flat().filter(id => typeof id === 'number' || (typeof id === 'string' && id.trim() !== ''));
let loaded;
export function load(dir = privateDir()) {
  if (loaded?.dir === dir) return loaded;
  let roles = {}, ownerTitle;
  try {
    const people = JSON.parse(readFileSync(join(dir, 'identity', 'people.json'), 'utf8'));
    ownerTitle = people.ownerTitle;
    roles = people.roles ?? {};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    warn(`${join(dir, 'identity', 'people.json')} not found; no role has an ID`);
  }
  const byId = {};
  for (const [role, platforms] of Object.entries(roles))
    for (const [platform, ids] of Object.entries(platforms))
      for (const value of given(ids)) (byId[platform] ??= new Map()).set(value, `@${role}`);
  loaded = {dir, roles, byId, ownerTitle: ownerTitle || '소유자'};
  return loaded;
}

/** Every ID of a role. None is a missing setting, named once. */
export function idsOf(role, platform, p = load()) {
  const ids = given(p.roles[role]?.[platform]);
  if (!ids.length) warn(setting(role, platform));
  return ids;
}
export const idOf = (role, platform, p = load()) => idsOf(role, platform, p)[0];
/** What the owner is called in the lead's memory, whose prompts and saved source lines have to use the same word. */
export const ownerTitle = (p = load()) => p.ownerTitle;
export const roleOf = (value, platform, p = load()) => p.byId[platform]?.get(value);

// '@role' -> the platform ID; anything else (unknown roles too) is returned as it is, and silently: it may be a message.
export function expand(value, platform, p = load()) {
  if (typeof value !== 'string' || !value.startsWith('@')) return value;
  return given(p.roles[value.slice(1)]?.[platform])[0] ?? value;
}
// Where something is sent. Slack also takes '@name' as a person, so a role without an ID must not reach it.
function destination(value, platform, p = load()) {
  if (typeof value !== 'string' || !value.startsWith('@')) return value;
  const id = idOf(value.slice(1), platform, p);
  if (id === undefined) throw new Error(setting(value.slice(1), platform));
  return id;
}
const DESTINATIONS = ['channel', 'chatId'];
const expandFields = (object, platform) =>
  object && typeof object === 'object' && !Array.isArray(object)
    ? Object.fromEntries(Object.entries(object).map(([key, value]) => [key, (DESTINATIONS.includes(key) ? destination : expand)(value, platform)]))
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
  const pairs = Object.values(p.byId).flatMap(map => [...map]).map(([value, role]) => [String(value), role]).sort(([a], [b]) => b.length - a.length);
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
  slackSend: (fn, channel, ...rest) => fn(destination(channel, 'slack'), ...rest),
  telegramSend: async (fn, text, options) => fn(text, expandFields(options, 'telegram')),
  discordInbound: (fn, event, ...rest) => {
    idOf('guest-room-channel', 'discord'); // Without it no room is kept out, which the warning says.
    return fn(annotate(event, 'discord'), ...rest);
  },
  principal: (fn, id) => {
    const inbound = typeof id === 'string' && id.startsWith('slack:');
    if (inbound) idOf('owner', 'slack');
    const role = inbound ? roleOf(id.slice(6), 'slack') : undefined;
    return fn(role ? `slack:${role}` : id);
  },
  principalChannel: (fn, principal, channel) => fn(principal, roleOf(channel, 'slack') ?? channel),
  cronDiscover: (fn, roots, job) => {
    const jobs = join(load().dir, 'jobs');
    return fn(existsSync(jobs) ? [...roots, jobs] : roots, job);
  },
  // jobs/<job>/<name> of the private layer stands in for the public file of the same name; a job.env adds to it.
  cronFile: (fn, file) => {
    const own = join(load().dir, 'jobs', basename(dirname(file)), basename(file));
    if (own === file || !existsSync(own)) return fn(file);
    const text = readFileSync(own, 'utf8');
    return basename(file) === 'job.env' ? `${fn(file)}\n${text}` : text;
  },
  renderPrompt: (fn, text) => renderText(fn(text)),
  renderLead: (fn, text) => renderText(includePrivate(fn(text))),
  renderBrief: (fn, text) => renderText(fn(text)),
  redact: (fn, text, ...rest) => fn(typeof text === 'string' ? maskValues(text) : text, ...rest),
  tailnetLink: (fn, host, ...rest) => fn(host.startsWith('@') ? idOf(host.slice(1), 'tailnet') ?? host : host, ...rest),
};
