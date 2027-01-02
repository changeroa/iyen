# Aspects: personal data as a cross-cutting concern

## Concern

Dori talks to real people in real channels: the owner's DM, the board channel, the team channels, Discord rooms, a
Telegram chat, a tailnet host. Their IDs, e-mail addresses and calendar IDs are personal data and must not be in this
public repository. They are also needed in many places at once (sending, receiving, scheduled jobs, prompts, lane
briefs, logs), which makes them a cross-cutting concern.

Core code therefore never holds a personal value and never looks one up. It speaks in role names:

- code: `'@owner-dm'`, `'@board-channel'`, `'@guest-room-channel'`, `'@bot-po'`
- text (prompts, job.env, LEAD.md, lane briefs): `{{@owner-dm:slack}}`, `{{@owner:discord}}`, `{{@mac-mini:tailnet}}`

One aspect, `runtime/aspects/personal.mjs`, owns the concern. It reads `$IYEN_PRIVATE_DIR` (default `~/.dori/private`,
never committed, see `private.example/`) once per directory and applies advice at a fixed set of join points.

## Weaving

`runtime/aspects/index.mjs` is the pointcut table. Each entry names a join point, the core function it wraps (`at`) and
the advice. A core module opts in once, where the function is defined:

```js
export const api = joinPoint('slack.api', (token, method, params = {}) => slackApi(token, method, params));
```

Callers keep calling `api(...)`; no call site changes. Advice receives the core function and the call's arguments,
so it can rewrite arguments, annotate results, or both.

## Pointcut table

| # | Join point | Core function (`at`) | Advice |
|---|---|---|---|
| a | `slack.api` | `runtime/slack-common.mjs` `api(token, method, params)` | `@role` values in `params` become Slack IDs; every `messages[]` entry of the result gets `user_role` when its author is a known role |
| a | `slack.send` | `cron/lib/deliver.mjs` `send(channel, text, thread)` | the channel role (job `TARGET=@duty-room-channel`, run-job's `@owner-dm`) becomes the channel ID |
| a | `telegram.send` | `runtime/slack-stuck.mjs` `telegramAlert(text, {chatId})` | `chatId: '@owner'` becomes the Telegram chat ID |
| a | `discord.inbound` | `runtime/discord-policy.mjs` `route(event, cfg)`, `guestRoomTarget({to, thread})` | every top-level ID that belongs to a role gets a sibling `<field>_role` (`channel_id_role: '@guest-room-channel'`); the IDs stay |
| a | `guardrail.principal` | `guardrail/src/principals.ts` `principal(id)` | `slack:<ID>` becomes `slack:@role` before the principal lookup |
| a | `guardrail.channel` | `guardrail/src/principals.ts` `inChannel(principal, channel)` | a channel ID becomes its role before the per-channel level lookup |
| a | `handoff.link` | `bin/handoff` `viewerBase(host)` | `@mac-mini` becomes the tailnet host |
| b | `cron.file` | `cron/lib/jobs.mjs` `readJobFile(file)` | `$IYEN_PRIVATE_DIR/jobs/<job>/<name>` is read instead of a public `prompt.md` or `message.txt`; a private `job.env` is added after the public one |
| b | `cron.discover` | `cron/lib/jobs.mjs` `findJob(roots, job)` | `$IYEN_PRIVATE_DIR/jobs` is searched after the public `cron/jobs` |
| c | `prompt.render` | `cron/lib/jobs.mjs` `renderJobFile(text)` (job.env, prompt.md, message.txt) | `{{@role:platform}}` tokens expand; unknown tokens stay visible |
| c | `prompt.lead` | `runtime/lead-prompt.mjs` `leadPrompt(text)` | each `<!-- private-include: prompts/lead/x.md -->...<!-- /private-include -->` block is replaced by the private file, then tokens expand |
| d | `brief.render` | `harness/skills/dori-mode/scripts/src/brief-aspect.ts` `renderBrief(text)`, called by `launch.ts` | tokens in the lane brief expand before the lane reads it |
| e | `redact` | `runtime/dui-redact.mjs` `redact(text, terms)` | every known personal value becomes its role name before the core masking runs (DUI sync) |

Logging needs no separate join point: core only ever holds role names, and IDs exist only inside the advice at the
outbound edge, so run-job and service logs record `@duty-room-channel`, not the ID. Inbound data that carries IDs into
the DUI board goes through `redact`.

## Private directory

```
~/.dori/private/                  # $IYEN_PRIVATE_DIR, never in git
  identity/people.json            # {"roles": {"<role>": {"<platform>": "<id>" | ["<id>", ...]}}}
  jobs/<job>/                     # personal scheduled jobs, and private versions of public job files
  guardrail/principals.json       # who besides the owner has rights, and where guests may ask for work
  guardrail/rules.json            # optional: rules used instead of guardrail/rules.json
  prompts/{LEAD,DUTY,ONBOARDING}.md, prompts/job-system.md   # used instead of the public files of the same name
  prompts/lead/<section>.md       # personal LEAD.md sections
```

Platforms are `slack`, `discord`, `telegram`, `email`, `google-calendar` and `tailnet`. For a list, the first ID is the
one used for sending, and every ID maps back to the role when receiving. Tokens, passwords and keys never go here; they
stay in `~/.dori/secrets` and 1Password.

## Failure behavior

- Missing `$IYEN_PRIVATE_DIR` or `identity/people.json`: one warning on stderr (`[personal-aspect] ...
  no role has an ID`). Core keeps running: private jobs are not found (`run-job` exits 64 as for any unknown job), and
  LEAD.md keeps its public fallback text. No one has the owner's rights.
- A role without an ID, or with an empty one: stderr names the setting once (`setting missing: identity/people.json
  roles.<role>.<platform>`). Sending to it throws that message and nothing goes out; an empty ID never matches anyone. In
  prompts and briefs the token stays as written, so the gap is visible in the output.
- `guardrail/principals.json` missing or unusable: only the owner can approve, and guests may not ask for work anywhere. A
  `guardrail/rules.json` that cannot be used is reported and the rules of the repository apply, which exempt no one but the owner.
- A `people.json` that is not valid JSON: the load throws. A broken private layer is a configuration error, unlike a
  missing one.
- A missing private include file: one warning, the public fallback inside the block stays.

## Tests

`runtime/aspects/personal.test.mjs` has one test per join point plus the no-op and invalid-file cases, against
`private.example/`. The core modules' own tests (`discord-policy`, `slack-stuck`, `discord-service`, `cron/test/runner`)
point `IYEN_PRIVATE_DIR` at `private.example/` or a temp dir. `harness/skills/dori-mode/scripts/test/brief-aspect.test.ts`
covers `brief.render` with and without an installed table.

## Switching the live runtime later

Nothing here changes the live `~/.dori` yet. The local layer already sits at `~/.dori/private` (copied verbatim from the
live files). When the code moves to this repository (docs: PARITY.md 3-5, stages L1-L9), each stage switches one
launchd label to the repository code; the aspect then reads `~/.dori/private` by default. Rollback for every stage is
the stage's own plist restore; the private layer needs no rollback because live code never reads it.
