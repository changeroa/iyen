[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen

## Supported runtimes

- **OmO**: Oh My OpenAgent runs the messenger lead and general-purpose work lanes in the [Dori harness](harness/README.md).
- **upstream Pi**: Pi 1.10.0 runs only as an opt-in, read-only remote worker. It does not run the messenger lead or receive Slack or Telegram messages.

## Runtime notes

Workers report to the lead through the [existing unified inbox](docs/UNIFIED-INBOX.md). The historical `iyen pi --on` command is not in the live tree; the old Pi runtime is preserved under the `codex-runtime-archive` tag.

## Delegate a read-only task to Pi

From the checkout on the Dori lead host, pass a new UUID, an absolute checkout path on the worker, a Skillar `skill://.../SKILL.md` resource URI, and a JSON task:

```sh
IYEN_PI_WORKER_MACHINE=worker bin/pi-worker "$TASK_ID" "$REMOTE_CHECKOUT" "$SKILL_URI" \
  '{"goal":"Identify supported runtimes","rules":"Read only the Supported runtimes section","done":"Name OmO and upstream Pi with an exact line for each","files":["README.md"]}'
```

- `goal`, `rules`, and `done` are required. `files` lists 1-8 distinct checkout-relative paths, with at most 48 KiB of UTF-8 source in total. Only regular files are read; symlinks, traversal and `.git` paths are rejected. Pi receives the named sources but has no filesystem tools, shell tools, extensions or MCP servers. Delegate only sources that can be sent to the configured model provider.
- `worker` is an already-paired Herdr Core alias. The worker needs Linux with `/proc` mounted, Node.js 22 or newer, upstream Pi 1.10.0 on its login shell path, and an authenticated Pi provider. The lead needs Node.js and `hc` (or an existing executable selected with `IYEN_HC_BIN`).
- On the worker, provide a read-only Skillar credential via `IYEN_PI_SKILLAR_READ_TOKEN` or the worker account's private `~/.config/iyen/pi-worker-skillar.token` file (owned by that account, mode `0600`). The credential is not passed to Pi. The worker reads the requested skill before passing sources to Pi.
- A `done` report has a summary and 1-8 citations (`file`, one-based `line`, exact full line `text`). The worker verifies the quotes against the lines supplied to Pi. The lead decides whether the answer meets the task's completion criteria. A `blocker` has the cause and an action to resume.
- Reports use the configured unified inbox as `lane-pi-<TASK_ID>`. Repeating an identical request returns its recorded result without opening another terminal. A changed request needs a new ID. `pending_or_unconfirmed` is not a result: inspect the Herdr terminal by its `iyen-task` label before retrying. An idle notice or a process exit alone is not a task result.

To verify a second task on the same commit, use a new UUID and substitute this JSON without changing the code:

```json
{"goal":"Trace a pending inbox event to the Iyeon lead session","rules":"Use only the supplied code files. Explain the sequence in order.","done":"Trace the main path in at most 150 words: inbox write, dispatcher, then pane delivery. Name the functions and files and give two or three exact source lines from at least two files. Preserve indentation.","files":["runtime/inbox.mjs","runtime/lead-dispatcher.mjs","runtime/lead-pane.mjs"]}
```

The worker does not require any change to the existing OmO configuration. For isolated checks, set `DORI_INBOX_DIR` to a private temporary directory; those reports are not delivered to the live lead by the production dispatcher.
