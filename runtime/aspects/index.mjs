// Pointcut table: every join point where an aspect applies, the core function it wraps, and the advice.
// Core code opts in once where the function is defined: `export const api = joinPoint('slack.api', async function api(...) {...})`.
// Call sites never change, and no personal value or lookup appears in core. See docs/ASPECTS.md.
import {advice as personal} from './personal.mjs';

export const POINTCUTS = {
  // (a) outbound send / inbound match: role names <-> Slack, Discord, Telegram IDs
  'slack.api': {at: 'runtime/slack-common.mjs api(token, method, params)', advice: personal.slackApi},
  'slack.send': {at: 'cron/lib/deliver.mjs send(channel, text, thread)', advice: personal.slackSend},
  'telegram.send': {at: 'runtime/slack-stuck.mjs telegramAlert(text, {chatId})', advice: personal.telegramSend},
  'discord.inbound': {at: 'runtime/discord-policy.mjs route(event, cfg), guestRoomTarget({to, thread})', advice: personal.discordInbound},
  'guardrail.principal': {at: 'guardrail/src/principals.ts principal(id)', advice: personal.principal},
  'guardrail.channel': {at: 'guardrail/src/principals.ts inChannel(principal, channel)', advice: personal.principalChannel},
  'handoff.link': {at: 'bin/handoff viewerBase(host)', advice: personal.tailnetLink},
  // (b) cron job discovery: adds $IYEN_PRIVATE_DIR/jobs after the public jobs dir
  'cron.discover': {at: 'cron/lib/jobs.mjs findJob(roots, job)', advice: personal.cronDiscover},
  'cron.file': {at: 'cron/lib/jobs.mjs readJobFile(file)', advice: personal.cronFile},
  // (c) prompt assembly: {{@role:platform}} in job files; LEAD.md private-include blocks
  'prompt.render': {at: 'cron/lib/jobs.mjs renderJobFile(text)', advice: personal.renderPrompt},
  'prompt.lead': {at: 'runtime/lead-prompt.mjs leadPrompt(text)', advice: personal.renderLead},
  // (d) lane brief rendering
  'brief.render': {at: 'skills/dori-mode/scripts/src/brief-aspect.ts renderBrief(text)', advice: personal.renderBrief},
  // (e) logging / redaction: personal values -> role names before DUI sync masking
  'redact': {at: 'runtime/dui-redact.mjs redact(text, terms)', advice: personal.redact},
};

export function joinPoint(name, fn) {
  const pointcut = POINTCUTS[name];
  if (!pointcut) throw new Error(`unknown join point: ${name}`);
  return (...args) => pointcut.advice(fn, ...args);
}
