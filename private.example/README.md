# private.example

Template for the private layer, read from `$IYEN_PRIVATE_DIR` (default `~/.iyen/private` once `~/.iyen/.home` is there, else
`~/.dori/private`). The real directory lives only on the machine and is never committed (`private/` is gitignored). Copy this
tree there and replace the fake values:

```sh
cp -R private.example ~/.dori/private && chmod -R go= ~/.dori/private
node runtime/private-check.mjs   # names every setting that is still missing or still an example value
```

No tokens, passwords or keys belong here; those stay in `~/.dori/secrets`.

A setting that is missing or empty gives no one any rights and is never sent to: the send fails and the error or a warning
on stderr (`[personal-aspect] setting missing: …`) names the setting. No ID is built into the code.

## identity/people.json

`{"ownerTitle": "<word>", "roles": {"<role>": {"<platform>": "<id>" | ["<id>", ...]}}}`. The first ID of a list is the one used
for sending; every ID maps back to the role. Code says `'@owner-dm'`; text files (prompts, job.env, briefs, LEAD.md) say
`{{@owner-dm:slack}}`. Leave out the roles of features you do not use, and add roles of your own for your own jobs and prompts.

`ownerTitle` is what the lead's memory calls the owner (default `소유자`). Keep it the word that your versions of the
`lead-memory-*` prompts use.

| Role | Platform | Read by |
|---|---|---|
| `owner` | slack | guardrail: whose approval counts; `bin/bot-overdue.mjs`; the policy review prompt |
| `owner` | telegram | alerts that reach the owner without the lead (`runtime/slack-stuck.mjs`, `slack-watchdog.mjs`) |
| `owner-dm` | slack | alerts and job failures; the target of jobs that report to the owner |
| `owner-air` | tailnet | `bin/show-lanes`: `user@host` of the machine that shows the lanes |
| `mac-mini` | tailnet | `bin/handoff`: host of the viewer links |
| `netdata-host` | tailnet | `runtime/netdata-notify.mjs`: host of the dashboard link |
| `iyen` | slack | the lead's own user ID: mentions of it wake the lead, `bin/bot-overdue.mjs` watches their answers |
| `bot-po`, `bot-pm`, `bot-plan`, `bot-design`, `bot-dev`, `bot-bd` | slack | the role bots of `runtime/roles.mjs`, watched for late answers and handovers |
| `po` | slack | the bot the policy review mentions |
| `board-channel` | slack | the decision checklist (`runtime/decision-box.mjs`) |
| `duty-room-channel` | slack | target of scheduled reports |
| `agent-team-channel` | slack | target of the policy review and the runtime drift report; `bin/show-lanes` |
| `skillar-channel`, `healine-channel`, `dui-channel` | slack | project channels watched for silence (`bin/chan-stall.mjs`) |
| `iyen-channel` | slack | a project channel the policy review reads; `bin/show-lanes` |
| `fomodang-channel` | slack | target of the reels job; `bin/show-lanes` |
| `guest-room-channel` | discord | a room that is never received from or sent to; without it no room is kept out |
| `partner`, `guest-work-channel` | slack | examples, named only by `guardrail/principals.json` below |

## guardrail/

- `principals.json`: who besides the owner has rights. `principals` lists people (`id`, `level`, the `@role`s they write as, and a
  level per channel role); `level` is `trusted`, `owner-equivalent`, `guest-worker` or `guest`. `guestWorkChannels` are the channels
  where anyone may ask for work. Without the file, or with one that cannot be used, only the owner can approve anything.
- `rules.json` (optional): rules used instead of `guardrail/rules.json` of this repository, in the same form. A file that cannot be used
  is reported and the rules of this repository apply.

## jobs/

`cron/bin/run-job <job>` looks in the public `cron/jobs` first, then here, so a job of your own is a folder with `job.env` and
`prompt.md` (also `gate`, `message.txt`). For a job that the public folder has as well, `prompt.md` and `message.txt` here are used
instead of the public ones and `job.env` is added after the public one.

| Job | Setting in `job.env` | Needed for |
|---|---|---|
| `fomodang-ig-reels` | `IG_R2_ACCOUNT_ID`, `IG_R2_BUCKET`, `IG_R2_PUBLIC_URL` | the Cloudflare R2 bucket a video waits in; without them nothing is posted |
| `fomodang-ig-reels` | `THREAD` | the Slack thread of the report; without it the report is a message of its own |

## prompts/

- `LEAD.md`, `DUTY.md`, `ONBOARDING.md`: used instead of the files of the same name in `runtime/`. An installed `runtime/LEAD.md` in the
  state folder comes before them unless it is a plain copy of the public one.
- `job-system.md`: used instead of `cron/lib/job-system.md`.
- `lead/local.md`: a section added to the public `LEAD.md` at its `<!-- private-include: prompts/lead/local.md -->` mark.
  `node runtime/lead-prompt.mjs` prints the merged prompt.

## Messenger settings outside this folder

`slack-runtime.json`, `telegram-runtime.json` and `discord-runtime.json` in the state folder (templates in `config/examples/`) hold who the
messengers take for the owner (`ownerUserIds`, `channelOwnerUserIds`), the lead's own ID (`selfUserId`), and the channels it listens to
(`allowedChannels`, `ambientChannels`, `nameCallChannels`, `guestWorkChannels`). An empty `ownerUserIds` means no one is the owner.
