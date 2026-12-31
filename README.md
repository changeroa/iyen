[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen

## Lead commands

On a connection-only installation (`connection.json` present), `iyen` connects to the existing registered pi lead, including one on another machine. `iyen attach` connects only on every machine. The existing explicit `iyen attach <hc-address>` form remains available for a user-selected terminal. These connection-only paths never start a lead, change its registration, restart services, or close a leftover shell. A stopped lead is reported as stopped with a nonzero exit; host/registration lookup and terminal connection failures are reported separately. Detaching leaves the lead running.

On the configured lead host with no `connection.json`, bare `iyen` preserves the existing host opener: it opens the registered running lead, or starts the configured pi lead through the host's lifecycle script when none is running. A missing client locator alone does not configure a new machine as a lead host; the existing host configuration and startup prerequisites still apply. Use `iyen attach` when you want connection only even on the host.

Explicit host-only management commands are `iyen lead <verb>`:

- `iyen lead start` starts the pi lead in the hc terminal `lead`.
- `iyen lead attach [--take-over]`, run from a shell in a new hc terminal, makes that terminal the lead: it registers it in every messenger config, restarts the services, hands over unfinished inbox items, shows lanes, lane reports, worklog items, reminders and watches, and starts the pi lead there. A living lead is left alone without `--take-over`.
- `iyen lead stop` stops the lead.
- `iyen lead restart [--reason TEXT]` restarts it when its turn ends.
- `iyen lead preflight` checks that the pi lead can start.

`iyen lead` without a verb retains the host's explicit start/open behavior. On a connection-only installation, `iyen lead` and `iyen lead <verb>` (including `attach --take-over`) refuse before changing anything and direct you to `iyen attach`.

## Install a connection-only client (for example, MacBook Air)

The client needs Git, Bun >=1.4.5, Node.js >=22 and hc >=0.1.19 on PATH. The lead host needs Node.js >=22 and hc on its hc-exec PATH. Pair hc with the existing lead host first using your existing hc setup; `hc machine ls` must show it connected. Use the alias **as shown on the client**, for example `macmini` (another client's alias may be `mac-mini`). Do not install lead services, copy lead credentials, or copy the lead's state folder to the client.

```sh
git clone https://github.com/changeroa/iyen.git "$HOME/iyen-client"
cd "$HOME/iyen-client"
bin/install-client macmini
# If the lead uses a non-default state home, specify its absolute path instead:
# bin/install-client macmini /Users/you/.iyen
export PATH="$HOME/.local/bin:$PATH"
# Add that export to your shell startup file and open a new shell:
iyen --help
iyen
iyen attach
```

The installer creates `~/.local/bin/iyen` pointing to this checkout and a non-secret `~/.config/iyen/connection.json` containing `machine` and optional `home`. It refuses to replace an unrelated existing command. Keep the checkout; update with `git -C "$HOME/iyen-client" pull --ff-only`, then run the same installer again. It does not install any packages or restart anything. `IYEN_CONNECTION_CONFIG` can select another client locator file.

The client queries the host's current `config.json` `leadPane` and pi lease through existing `hc exec`, verifies the lease process still belongs to that terminal, then runs `hc attach <machine/address>`. Terminal names need not be `lead`; a same-named local terminal is never a fallback. No host runtime update or hc name-resolution change is needed. With no client locator file, `iyen attach` reads the local host's registration instead; bare `iyen` uses the host opener described above. The default host state home is `~/.iyen` when its `.home` marker exists, otherwise `~/.dori`; `home` selects a custom root. A host using a custom `DORI_CONFIG` must expose that path in its hc-exec environment or use its normal root `config.json`.

For the Air acceptance check, record the host's registered `leadPane`, lease pid/start time and hc terminal address before and after each command. Confirm that both connect to the same existing terminal, detaching leaves its process alive, and no service restart or new terminal occurred. Test a stopped lead only in isolation, never by stopping the operating lead.

## Supported runtimes

- **OmO**: Oh My OpenAgent runs the messenger lead and general-purpose work lanes in the [Dori harness](harness/README.md).
- **upstream Pi**: Pi 1.10.0 runs only as an opt-in, read-only remote worker. It does not run the messenger lead or receive Slack or Telegram messages.

## Runtime notes

Workers report to the lead through the [existing unified inbox](docs/UNIFIED-INBOX.md). The historical `iyen pi --on` command is not in the live tree; the old Pi runtime is preserved under the `codex-runtime-archive` tag.

## Opt in to Claude subscription

The optional `anthropic-subscription/sonnet` provider uses Claude Code 2.1.337 and a device-local Claude login. Install on each worker host from the same Iyen checkout. Use a dedicated Claude config directory so ordinary Claude CLI settings and plugins do not carry over:

```sh
cfg="$HOME/.config/iyen/claude-subscription"
mkdir -p "$cfg/login"
chmod 700 "$cfg" "$cfg/login"
cp runtime/pi-subscription/provider.mjs "$cfg/provider.mjs"
npm install --prefix "$cfg" --save-exact @anthropic-ai/claude-code@2.1.337
# Locally, in a shell without Anthropic keys, OAuth overrides or routing overrides:
CLAUDE_CONFIG_DIR="$cfg/login" "$cfg/node_modules/.bin/claude" auth login
```

Before any model call, verify the active subscription and **Extra usage off** in Claude Usage for the signed-in account. Only after verifying both, create or refresh the owner-only local confirmation with `(umask 077; touch "$cfg/extra-usage-off")`. It expires after 24 hours. This is a local operator confirmation, not a live billing check; remove it before switching accounts or changing billing settings. Do not copy credentials or enable this option when the billing conditions cannot be verified. Hosts with managed Claude Code configuration are not supported by this adapter.

- To opt in for one delegated task, set `IYEN_PI_WORKER_PROVIDER=anthropic-subscription` alongside `IYEN_PI_WORKER_MACHINE` in the example below. Leave it unset to retain the existing Pi model and provider. The new provider never falls back to another model or the direct Anthropic API.
- A successful subscription worker receipt includes the task ID, start time, provider, and Claude Code session ID. Use the ID and time to correlate the run with Claude-side usage or billing evidence before marking it verified. The receipt alone cannot prove how Claude billed the run. Keep account identifiers and raw auth output out of shared records.

## Delegate a read-only task to Pi

From the checkout on the Dori lead host, pass a new UUID, an absolute checkout path on the worker, a Skillar `skill://.../SKILL.md` resource URI, and a JSON task:

```sh
IYEN_PI_WORKER_MACHINE=worker bin/pi-worker "$TASK_ID" "$REMOTE_CHECKOUT" "$SKILL_URI" \
  '{"goal":"Identify supported runtimes","rules":"Read only the Supported runtimes section","done":"Name OmO and upstream Pi with an exact line for each","files":["README.md"]}'
```

- `goal`, `rules`, and `done` are required. `files` lists 1-8 distinct checkout-relative paths, with at most 48 KiB of UTF-8 source in total. Only regular files are read; symlinks, traversal and `.git` paths are rejected. Pi receives the named sources but has no filesystem tools, shell tools or MCP servers. Extension discovery is disabled; the subscription path loads only its explicit provider adapter. Delegate only sources that can be sent to the configured model provider.
- `worker` is an already-paired Herdr Core alias. The worker needs Linux with `/proc` mounted, Node.js 22 or newer, upstream Pi 1.10.0 on its login shell path, and an authenticated Pi provider. The lead needs Node.js and `hc` (or an existing executable selected with `IYEN_HC_BIN`).
- On the worker, provide a read-only Skillar credential via `IYEN_PI_SKILLAR_READ_TOKEN` or the worker account's private `~/.config/iyen/pi-worker-skillar.token` file (owned by that account, mode `0600`). The credential is not passed to Pi. The worker reads the requested skill before passing sources to Pi.
- A `done` report has a summary and 1-8 citations (`file`, one-based `line`, exact full line `text`). The worker verifies the quotes against the lines supplied to Pi. The lead decides whether the answer meets the task's completion criteria. A `blocker` has the cause and an action to resume.
- Reports use the configured unified inbox as `lane-pi-<TASK_ID>`. Repeating an identical request returns its recorded result without opening another terminal. A changed request needs a new ID. `pending_or_unconfirmed` is not a result: inspect the Herdr terminal by its `iyen-task` label before retrying. An idle notice or a process exit alone is not a task result.

To verify a second task on the same commit, use a new UUID and substitute this JSON without changing the code:

```json
{"goal":"Trace a pending inbox event to the Iyen lead session","rules":"Use only the supplied code files. Explain the sequence in order.","done":"Trace the main path in at most 150 words: inbox write, dispatcher, then pane delivery. Name the functions and files and give two or three exact source lines from at least two files. Preserve indentation.","files":["runtime/inbox.mjs","runtime/lead-dispatcher.mjs","runtime/lead-pane.mjs"]}
```

The worker does not require any change to the existing OmO configuration. For isolated checks, set `DORI_INBOX_DIR` to a private temporary directory; those reports are not delivered to the live lead by the production dispatcher.
