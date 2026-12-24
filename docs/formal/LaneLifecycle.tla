---------------------------- MODULE LaneLifecycle ----------------------------
(* One lane from launch to close, with two writers of the same record: the lead
   (object, pause, resume) and the watcher, which reads the record, checks the
   Done signals for a while, then writes. CompareAndSwap = FALSE is the plain
   read-then-write; the config under broken/ shows it erasing an objection. *)
EXTENDS Naturals

CONSTANTS MaxRev, CompareAndSwap

VARIABLES st, rev, claimed, signals, snap, blocker, closedGood, from

vars == <<st, rev, claimed, signals, snap, blocker, closedGood, from>>

NoSnap == [rev |-> 0, ok |-> FALSE]

Init ==
  /\ st = "none"
  /\ rev = 0
  /\ claimed = FALSE          \* a claim is standing: made after launch and after the last objection
  /\ signals = FALSE
  /\ snap = NoSnap
  /\ blocker = "none"
  /\ closedGood = TRUE
  /\ from = "none"            \* status before a pause

Write(next) == rev < MaxRev /\ st' = next /\ rev' = rev + 1

Launch == st = "none" /\ Write("working")
  /\ UNCHANGED <<claimed, signals, snap, blocker, closedGood, from>>

Claim == st \in {"working", "not-done"} /\ Write("done-claimed") /\ claimed' = TRUE
  /\ UNCHANGED <<signals, snap, blocker, closedGood, from>>

Object == st \in {"done-claimed", "verified-done"} /\ Write("not-done") /\ claimed' = FALSE
  /\ UNCHANGED <<signals, snap, blocker, closedGood, from>>

Pause == st \in {"working", "not-done", "done-claimed"} /\ Write("paused") /\ from' = st
  /\ UNCHANGED <<claimed, signals, snap, blocker, closedGood>>

Resume == st = "paused" /\ Write(from) /\ from' = "none"
  /\ UNCHANGED <<claimed, signals, snap, blocker, closedGood>>

SignalsChange == st # "closed" /\ signals' = ~signals
  /\ UNCHANGED <<st, rev, claimed, snap, blocker, closedGood, from>>

WatcherRead == st = "done-claimed" /\ snap = NoSnap /\ snap' = [rev |-> rev, ok |-> signals]
  /\ UNCHANGED <<st, rev, claimed, signals, blocker, closedGood, from>>

WatcherVerify ==
  /\ snap # NoSnap /\ snap.ok
  /\ CompareAndSwap => rev = snap.rev
  /\ Write("verified-done")
  /\ snap' = NoSnap
  /\ UNCHANGED <<claimed, signals, blocker, closedGood, from>>

WatcherRefuse ==
  /\ snap # NoSnap /\ ~snap.ok
  /\ CompareAndSwap => rev = snap.rev
  /\ Write("not-done") /\ claimed' = FALSE
  /\ snap' = NoSnap
  /\ UNCHANGED <<signals, blocker, closedGood, from>>

(* The record moved while the watcher was checking: drop the result and look again next tick. *)
WatcherStale == CompareAndSwap /\ snap # NoSnap /\ rev # snap.rev /\ snap' = NoSnap
  /\ UNCHANGED <<st, rev, claimed, signals, blocker, closedGood, from>>

Close ==
  /\ st = "verified-done" /\ signals
  /\ Write("closed")
  /\ closedGood' = (signals /\ claimed)
  /\ UNCHANGED <<claimed, signals, snap, blocker, from>>

(* Reports go to an append-only journal; the inbox takes each entry once. *)
Block == st \in {"working", "not-done"} /\ blocker = "none" /\ blocker' = "journaled"
  /\ UNCHANGED <<st, rev, claimed, signals, snap, closedGood, from>>

Deliver == blocker = "journaled" /\ blocker' = "in-inbox"
  /\ UNCHANGED <<st, rev, claimed, signals, snap, closedGood, from>>

Next == \/ Launch \/ Claim \/ Object \/ Pause \/ Resume \/ SignalsChange
        \/ WatcherRead \/ WatcherVerify \/ WatcherRefuse \/ WatcherStale
        \/ Close \/ Block \/ Deliver

Spec == Init /\ [][Next]_vars /\ WF_vars(Deliver)

ClosedOnlyOnStandingClaim == st = "closed" => closedGood
VerifiedNeedsClaim == st \in {"done-claimed", "verified-done"} => claimed
ClosedIsFinal == [][st = "closed" => UNCHANGED <<st, rev>>]_vars
BlockerReachesInbox == (blocker = "journaled") ~> (blocker = "in-inbox")
=============================================================================
