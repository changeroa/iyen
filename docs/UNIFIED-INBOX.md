# Unified lead inbox

Install the matching `runtime/`, executable `bin/inbox` and harness together. Preserve the private
layer and render `LEAD.md` as described in [ASPECTS.md](ASPECTS.md). No additional packages are needed.

1. Finish old leases and drain each service inbox before switching. No old files are imported.
   Stop the old adapters for the cutover. A mixed deployment still has independent pane writers.
2. Set `leadPane` in `~/.dori/config.json` and set `inboxDir` to `~/.dori/state/unified-inbox`
   (the runtime default). Explicit `inboxDir` also switches newly launched lanes and the freshness
   worker to journal + inbox. `DORI_CONFIG` selects the common file; `DORI_INBOX_DIR` overrides
   the directory. Use the same absolute directory in every process. Relaunch old lanes or update
   their instructions: do not paste the CLI's printed report into the pane.
3. Set `"dispatch": "external"` in `slack-runtime.json`, `slack-dat-runtime.json`,
   `telegram-runtime.json`, `discord-runtime.json` and `kakao-runtime.json` as applicable.
   Keep DAT's `DORI_SLACK_CONFIG` on its adapter, not on the dispatcher. The primary Slack config
   supplies `stateDir` for watch.log and alert settings (`alertsEnabled`, `telegramTokenFile`,
   `telegramAlertChat`, `telegramAlertDryRun`); common settings take precedence.
4. From the checkout, install the launch agent as the logged-in user. launchd needs absolute paths.

```sh
state="$HOME/.dori"; [ -e "$HOME/.iyen/.home" ] && state="$HOME/.iyen"
mkdir -p "$state/state" "$HOME/Library/LaunchAgents"
name=com.iyen.dori.lead-dispatcher.plist
agent="$HOME/Library/LaunchAgents/$name"
node runtime/plist.mjs "runtime/launchd/$name" > "$agent"
plutil -lint "$agent" && launchctl bootstrap "gui/$(id -u)" "$agent"
```

Start the configured adapters and freshness worker. Check `dispatcher-health.json` in the inbox
for a fresh heartbeat (five-second ticks), `~/.dori/state/lead-dispatcher.log` for errors, and
`~/.dori/bin/inbox list` for outstanding work. Adapters keep writing when dispatch is stopped.

A tick that has not ended after 60 seconds (`tickLimitMs` in `~/.dori/config.json`, at least 10000)
costs the process: a thread of its own writes `tick_stalled` with the stage, the time and the
elapsed milliseconds to the log and kills it, and launchd starts it again. It also covers a
synchronous call that blocks the event loop.

The watch log, alarms and commands, the work-database step and alert sends are not waited for
longer than a second. One that has not ended after 60 seconds (`sideLimitMs`) is logged as
`side_stalled` with its stage and told to the lead once; delivery goes on, and it is not started
again while it runs. A restart of the dispatcher clears it.

## Operations

Use the prompt's source-qualified event ID, not the platform payload ID. `inbox accept --event ID`
and `inbox finish --event ID` write receipts reconciled on the next tick. `active-event.json`
holds the primary and at most one `steering` lease. Give platform commands `--event ID` to
disambiguate. Owner work runs first, then needed items, then an idle-only digest of up to
`digestSize` notices (default 10). Finish each steering event separately and each digest once.

## Batches and triage

Both are off by default. Set them in `~/.dori/config.json` and restart the dispatcher:

```json
{
  "batch": true,
  "batchSize": 20,
  "triage": "off",
  "triageModel": {"userIds": ["<role bot user id>"], "model": "clef-flash", "accountId": "<account>", "tokenFile": "<path>", "timeoutMs": 30000, "holdBelow": 0.2, "dailyNeurons": 3000}
}
```

`batch`: once the lead has finished its work and rests, everything that waits goes out in one `DORI_BATCH_EVENT` message,
owner messages first. The message lists the items; each keeps its own instruction file, accept and finish, and
`active-event.json` holds the further leases in `batch`. A lead restart brings back only the unfinished ones. A batch has at
most `batchSize` items (default 20) and the rest goes in the next one. Owner messages are always in the first, also when there
are more than that; a notice older than `noticeMaxWaitMs` comes next. Turning `batch` off while one is open is safe: owner
messages still join it.

`triage` is `off`, `shadow` or `on`. A Slack message that arrives while the lead rests is put to a model that only says
wake or gather. Gathered messages wait at most ten minutes after they arrived, and go along with anything that wakes the
lead before, or when the clock goes back. `shadow` records verdicts and changes no delivery, **but it already sends message
text to Cloudflare**.
`on` needs `batch`: one at a time, some gathered messages would come long after their ten minutes. Without `batch` it runs as
`shadow` and the dispatcher logs `triage_on_needs_batch` once at start. That still sends text to Cloudflare; use `off` to stop it.

The model is only asked about senders in `triageModel.userIds`, in `shadow` too. Without that list, or with an empty one, it
is never asked. List role bots that write for themselves. **Never list a bot that passes on what the owner said**, such as one
that relays calls: nothing in its text tells that apart. What a listed bot quotes is only caught by quote lines, mentions of
the owner and words that match an owner message in the inbox: ten letters or digits in a row, or four in quote marks.

With `batch`, a second copy of the same Slack message (live and recovered) is closed with `duplicateOf`.
`triage` alone closes none.

The verdict is on the item (`triage`), and `triage.jsonl` in the inbox gets one line per judged and delivered item: id,
verdict, reason, probability, model, input tokens, both times, never the text. Reasons to wake without a call: `owner`,
`called` (mention, name, DM), `recovered`, `returned`, `other_source` (everything but the main Slack workspace),
`no_sender_list`, `sender_not_listed`, `has_files`, `no_text`, `may_quote_owner`, `lead_not_idle`, `woken_together`, `too_long`, `daily_limit`. From the call:
`model`, `unsure` (between `holdBelow` and 0.5), `timeout`, `network`, `http_<status>`, `invalid_response`, `no_key`, `usage_unreadable`, `error`.
A held message that went out says why in `released`: `ten_minutes`, `woken_together`, `lead_not_idle` or `clock_back`.

`triage-usage.txt` (JSON) sums input tokens per UTC day. At `dailyNeurons` (the free allowance is 10,000 for the whole
account) calls stop and messages wake the lead until 00:00 UTC. If the file is broken nothing is asked and delivery goes on;
remove it to start counting again.

An unconfirmed submission or interrupted dispatch blocks automatic retry. Inspect the pane and
outbound receipts before choosing `inbox resend --event ID` (explicitly requeue a blocked event)
or `inbox ack --event ID` (operator finish without another delivery). Never resend just because
a receipt is late.

For rollback, drain unified work first, stop the adapters and run
`launchctl bootout "gui/$(id -u)" "$agent"`. Remove `dispatch` from the service configs and
unset `inboxDir` and `DORI_INBOX_DIR` for lanes. Restart the adapters and freshness worker and
refresh existing lane footers. Keep the unified files for audit.
