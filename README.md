[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen

## Supported runtimes

- **OmO**: Oh My OpenAgent runs the messenger lead and general-purpose work lanes in the [Dori harness](harness/README.md).
- **upstream Pi**: Pi 1.10.0 runs only as an opt-in remote worker. It can answer read-only tasks or propose explicitly approved document edits; it never has repository write tools. It does not run the messenger lead or receive Slack or Telegram messages.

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

## Delegate an approved document edit

From the Dori lead host, run `bin/pi-worker-write TASK_ID REQUEST_JSON_FILE`. The write path is disabled unless the lead provisions a private `~/.dori/pi-write/` directory with:

- `config.json` (mode `0600`): the paired Herdr `machine` alias, a repository-scoped GitHub `token`, and `repositories` (a map from `owner/repo` to default branch). Limit the credential to the approved sandbox, with Contents and Pull Requests write and permission to read Actions settings. Do not add the token to the task, approval, worker environment or logs.
- `approvals/TASK_ID.json` (mode `0600`): an operator-created approval containing the exact request. Create it only after reviewing the instruction and confirming that the named files can be sent to the configured provider. Do not copy arbitrary inbound requests into approvals. Use only a private sandbox with Actions disabled and no deployments, billable automation, webhooks or secrets. The runtime checks repository identity, privacy, default branch and Actions; the operator must verify the other conditions.

For writes, use a dedicated worker account without other repository or service credentials. Provision `~/.iyen-pi-write/gateway.json` (owner-only directory, file mode `0600`) on that worker with `baseUrl` (HTTPS OpenAI-compatible gateway), `model` (exact model ID) and `token` (scoped inference credential). The gateway must enforce the approved endpoint, model, request budget and billing policy. Do not use a personal Pi profile or an unrestricted provider key. The worker starts a temporary Pi 1.10.0 profile and working directory with no inherited provider credentials, no tools or integrations, no persisted session and retries disabled. This is a model capability boundary, not an OS sandbox for an untrusted Pi installation or host. Before enabling it, verify the trusted binary, isolated account and restricted gateway in the target environment. The existing read worker does not use this profile.

The request and approval have `id` (UUID), `operation` (`edit-documents`), `repo`, `base`, `baseCommit` (full SHA), `branch` (`iyen-pi/<id>`), `files` (existing Markdown documents at the root or under `docs/`), and `instruction`. Only the approved source text and instruction go to Pi. The lead validates the proposal and uses GitHub's Git database API to publish one new branch and open a draft PR; it never updates the default branch, merges a PR or deploys.

An authorization blocker reports a fixed reason and code (missing or mismatched approval, out-of-scope repository, branch or file, unsupported operation, invalid input or configuration) with the original task ID. It does not echo the instruction, local paths or credentials. Execution blockers record the stage and available approved artifacts. After fixing it, resend the identical approved request with the same ID. A later outcome uses a fresh inbox delivery key but keeps the original `taskId`, even if the earlier blocker was already acknowledged. A completed task returns its recorded links without another write. If a process is killed while holding the per-task lock, confirm the old process is no longer running and inspect the remote branch and PR before removing only that task's empty lock directory under the inbox `pi-write/` directory. Do not delete the checkpoint.
