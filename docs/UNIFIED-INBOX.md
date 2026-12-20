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
mkdir -p "$HOME/.dori/state" "$HOME/Library/LaunchAgents"
name=com.iyen.dori.lead-dispatcher.plist
agent="$HOME/Library/LaunchAgents/$name"
sed "s|__HOME__|$HOME|g" "runtime/launchd/$name" > "$agent"
plutil -lint "$agent" && launchctl bootstrap "gui/$(id -u)" "$agent"
```

Start the configured adapters and freshness worker. Check `dispatcher-health.json` in the inbox
for a fresh heartbeat (five-second ticks), `~/.dori/state/lead-dispatcher.log` for errors, and
`~/.dori/bin/inbox list` for outstanding work. Adapters keep writing when dispatch is stopped.

## Operations

Use the prompt's source-qualified event ID, not the platform payload ID. `inbox accept --event ID`
and `inbox finish --event ID` write receipts reconciled on the next tick. `active-event.json`
holds the primary and at most one `steering` lease. Give platform commands `--event ID` to
disambiguate. Owner work runs first, then needed items, then an idle-only digest of up to
`digestSize` notices (default 10). Finish each steering event separately and each digest once.

An unconfirmed submission or interrupted dispatch blocks automatic retry. Inspect the pane and
outbound receipts before choosing `inbox resend --event ID` (explicitly requeue a blocked event)
or `inbox ack --event ID` (operator finish without another delivery). Never resend just because
a receipt is late.

For rollback, drain unified work first, stop the adapters and run
`launchctl bootout "gui/$(id -u)" "$agent"`. Remove `dispatch` from the service configs and
unset `inboxDir` and `DORI_INBOX_DIR` for lanes. Restart the adapters and freshness worker and
refresh existing lane footers. Keep the unified files for audit.
