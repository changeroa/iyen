# Lane done protocol

Give this file to every lane you launch.

When your lane's `Done =` signals are live and every change is pushed, claim done from your own session. The signals might be a PR merged, an issue closed or a version published. For local or QA-only work they can also be a command that passes, a file with the expected content, or a URL that answers (see `sessions.md`). Run them yourself first: the watcher re-runs every one and never takes your word for it.

```sh
dori claim-done <your-lane-key> --evidence "<merge SHA, closed issue, version, links>"
```

The key is in your brief's lane footer. If you leave it out, the lane registered for your pane is used.

## Deployment lanes

Use the brief's full target list, including files you skipped. For each target,
record its designated destination in the deployment environment, installation
status, and evidence that the installed file matches the intended release (for
example, a byte comparison to the release artifact). A successful deploy command
or an existing file alone is not evidence of the installed version. Report
`verified=true` only if every target is confirmed installed at the intended
version and every behavior check in the brief passes.

Mark an absent file or one confirmed to be at the wrong version `not_installed`.
One such target makes the result `partial`, `verified=false`, even if other checks
pass. For each `not_installed` target, record its destination, the evidence for
the verdict, and what differs between expected and observed behavior. Mark any
unconfirmed installation or behavioral impact explicitly as `unknown`; do not
treat it as a pass. If verification is incomplete or fails without a confirmed
`not_installed` target, still report `verified=false` and name the unchecked or
failing checks.

Save the result and report it to the lead with a link using a `blocker` report,
not a `done` report or `claim-done`, if the deployment is unverified. A partial
lane stays open until the lead reviews the missing files and behavioral impact
and explicitly authorizes closing that result as partial in the work thread.
Silence or a request to fix or reverify is not authorization. If the lead closes
the lane, the deployment record stays `partial`, `verified=false`.

## What happens next

1. The Dori gets a `LANE_DONE_CLAIMED` event, and the `claim-done` result says after what time (UTC) the lane closes. Nothing is sent to your pane.
2. Stay idle and start no new work.
3. If the Dori does not object within 5 minutes, the watcher closes the lane. Before closing, it reads back every `Done =` signal live. If your lane runs on another machine that cannot be reached then, the claim waits. It refuses to close if any of your worktrees still has uncommitted tracked changes, or commits that are on no remote.
4. Closing marks your thread done (when a thread hook is configured), closes your tab, and removes your worktrees.

## If the Dori objects, or a check fails

You get `[LEAD] not done: <reasons>; keep working, claim again when fixed` in your pane, and the lane goes back to not-done. This happens when:

- the Dori objects;
- a `Done =` signal does not read back live;
- there is unpushed work (the reason names the path).

Fix every reason, then claim again. A new claim starts a fresh 5-minute window.
