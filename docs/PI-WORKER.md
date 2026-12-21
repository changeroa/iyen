# Read-only Pi worker

The lead can explicitly delegate a README runtime inventory to a separate Herdr
Core terminal. This command does not subscribe to messenger events or change
an existing lead, inbox, or OmO configuration.

```sh
IYEN_PI_WORKER_MACHINE=worker bin/pi-worker "$TASK_ID" /absolute/iyen/checkout "$SKILL_URI"
```

Use a new UUID per task and the same UUID for retransmission. Configure `worker`
as the target Herdr Core machine alias (or substitute its existing alias). The
command is for the trusted lead/operator only. Pass a public checkout and an
approved Skillar `SKILL.md` URI: the README and skill are sent to the Pi model.
Do not use messenger text as unchecked command arguments.

The target needs Node.js 22+, upstream Pi with `--no-mcp` and `--session-id`
support, a configured Pi model provider, and a scoped, read-only Skillar
credential. The worker uses `IYEN_PI_SKILLAR_READ_TOKEN` if set. Otherwise it
reads `~/.config/iyen/pi-worker-skillar.token` on the target host, using the
worker account's home directory. Use a regular, non-symlink file owned by
that account with mode `0600`. Do not add the token to a login profile, pass
it to the CLI, or log it. The worker does not pass the token to Pi. Pi runs
without editing or shell tools, extensions,
MCP tools, or project context. A missing checkout is reported by the worker
preflight without calling the model. With a valid path the worker requires a
successful Skillar read before opening the Pi session.

The lead receives a JSON receipt and stores it under
`~/.dori/state/pi-worker/` (set `IYEN_PI_WORKER_STATE` to use an isolated state
folder for verification). Use one state directory for all dispatches by the
lead. `completed` contains the runtime list and exact numbered README lines;
`blocked` contains a cause and resume action. The caller verifies that the
list is complete and the cited lines describe current support. `pending_or_unconfirmed`
(exit 2) does not mean the worker ran or finished. Inspect the Herdr terminal
labeled `iyen-task=TASK_ID` before attempting a replacement; the same task ID
will not launch a second terminal. Keep state until retransmissions are no
longer possible.

For acceptance, run from the lead, compare the successful receipt against
the README at the checkout's current revision, and verify the Skillar read
precedes the Pi session. Resubmit that same request and check there is only
one terminal for its label. Run again with a new ID and a nonexistent checkout,
checking for `blocked` and the resume action. Keep machine paths, session logs,
and credentials out of public evidence.
