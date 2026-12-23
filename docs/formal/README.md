# Lead delivery, wake-ups and lane lifecycle: formal models

| Model | What it pins down | Applies to |
|---|---|---|
| `LeadDelivery.tla` | accept/finish lease, one lead, no lost or doubled message, operator draft untouched | inbox dispatcher and the pi lead extension (extension not written yet) |
| `WakeAlarm.tla` | a durable alarm rings once, never early, and survives a crash | wake store (not written yet) |
| `LaneLifecycle.tla` | launch, done claim, objection, close; blockers reach the inbox | dori lane registry and watcher (today's watcher behaves like `broken/LaneLifecycle-no-cas.cfg`) |

Each `.cfg` next to a model must pass. Each one under `broken/` removes a single safeguard and must fail, which shows
the invariant can catch that defect.

```sh
java -cp tla2tools.jar tlc2.TLC -config LeadDelivery.cfg LeadDelivery.tla
java -cp tla2tools.jar tlc2.TLC -config broken/LeadDelivery-no-dedup.cfg LeadDelivery.tla   # must report a violation
```

The models cover small bounds (two events, two leads, two crashes), not every size.
