# Lead delivery, wake-ups and lane lifecycle: formal models

| Model | What it pins down | Applies to |
|---|---|---|
| `LeadDelivery.tla` | accept/finish lease, one lead, no lost or doubled message, an owed report goes out again instead of being closed, operator draft untouched | inbox dispatcher and the pi lead extension (`runtime/pi-lead/lease.ts`, `mailbox.ts`; not wired to a live lead yet) |
| `InboxLease.tla` | an item whose lease ran out goes out again, a late finish still counts, a shadow lead neither sends nor takes a lease | `runtime/inbox-command.mjs`, `lead-dispatcher.mjs`, `lead-mode.mjs` |
| `WakeAlarm.tla` | a durable alarm rings once, never early, and survives a crash | `runtime/pi-lead/wake-store.ts` (not wired to a live lead yet) |
| `LaneLifecycle.tla` | launch, done claim, objection, close; blockers reach the inbox | dori lane registry and watcher (`harness/skills/dori-mode/scripts/src/registry.ts`) |

Each `.cfg` next to a model must pass. Each one under `broken/` removes a single safeguard and must fail, which shows
the invariant can catch that defect.

```sh
java -cp tla2tools.jar tlc2.TLC -config LeadDelivery.cfg LeadDelivery.tla
java -cp tla2tools.jar tlc2.TLC -config broken/LeadDelivery-no-dedup.cfg LeadDelivery.tla   # must report a violation
```

The models cover small bounds (two events, two leads, two crashes), not every size.

The same invariants run against the code in `runtime/pi-lead/invariants.test.ts`, `runtime/pi-lead/inbox-lease.test.ts`
and `harness/skills/dori-mode/scripts/test/lane-invariants.test.ts`.

If a lead dies after it replied and before it finished, its successor gets the item again. The models allow this: work is
counted once, but a reply may be repeated. The successor reads the outbound receipts to see what was already sent.

One gap between model and code: `LaneLifecycle` closes a lane in a single step, while `closeLane` first ends the session
and then writes the record. An objection made after `verified-done` and before that write arrives too late.
