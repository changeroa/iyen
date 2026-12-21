[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen

## Supported runtimes

- **OmO**: Oh My OpenAgent runs the messenger lead and general-purpose work lanes in the [Dori harness](harness/README.md).
- **upstream Pi**: Pi 1.10.0 runs only as an opt-in, read-only remote worker. It does not run the messenger lead or receive Slack or Telegram messages.

## Runtime notes

Workers report to the lead through the [existing unified inbox](docs/UNIFIED-INBOX.md). The historical `iyen pi --on` command is not in the live tree; the old Pi runtime is preserved under the `codex-runtime-archive` tag.

## Delegate a README check to Pi

From a repository checkout on the Dori lead host, run:

```sh
IYEN_PI_WORKER_MACHINE=worker bin/pi-worker "$TASK_ID" "$REMOTE_CHECKOUT" "$SKILL_URI"
```

- `TASK_ID` is a UUID, `REMOTE_CHECKOUT` is an absolute path on the worker, and `SKILL_URI` is a Skillar `skill://…/SKILL.md` resource URI.
- `worker` is an already-paired Herdr Core alias. The worker needs Node.js 22 or newer, upstream Pi 1.10.0 on its login shell path, and an authenticated Pi provider. The lead needs Node.js and `hc` (or an existing executable selected with `IYEN_HC_BIN`).
- On the worker, provide a read-only Skillar credential via `IYEN_PI_SKILLAR_READ_TOKEN` or the worker account's private `~/.config/iyen/pi-worker-skillar.token` file (owned by that account, mode `0600`). The credential is not passed to Pi. Only run this on a trusted host and against a checkout whose README can be sent to the configured model provider.
- The command writes `done` (summary and README lines) or `blocker` (cause and resume action) to the lead's configured inbox as `lane-pi-<TASK_ID>`. It also prints the same result to the caller. Repeating the same request returns the recorded result without opening another terminal. `pending_or_unconfirmed` is not a result: inspect the Herdr terminal by its `iyen-task` label before attempting the task with another ID. An idle notice or a process exit alone is not a task result.

The target README must list its current runtimes under `## Supported runtimes`, one `- **Name**: description` line per runtime (up to eight, each at most 240 characters). The worker reports completion only when Pi cites every entry by name and line number. Older checkouts without this section report a blocker; use a checkout with the documented format.

The worker does not require any change to the existing OmO configuration. For isolated checks, set `DORI_INBOX_DIR` to a private temporary directory; those reports are not delivered to the live lead by the production dispatcher.
