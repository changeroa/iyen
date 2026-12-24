---------------------------- MODULE LeadDelivery ----------------------------
(* Unified inbox -> pi lead delivery: accept/finish lease, one lead, no lost or
   doubled message, operator draft untouched.

   The session log is the source of truth. A message queued in the pi process is
   lost with that process; one written to the session log survives. The
   dispatcher may therefore resend after any crash, and the lead drops an event
   its queue or session log already holds.

   DedupBySession, ProcessLock and PasteIntoEditor exist to break the design on
   purpose: each .cfg under broken/ flips one and must violate an invariant. *)
EXTENDS Naturals, FiniteSets

CONSTANTS Events, Leads, None, MaxCrashes, MaxEpoch, MaxOwes,
          DedupBySession, ProcessLock, PasteIntoEditor

VARIABLES status, holder, epoch, up, held, wire, queue, session,
          finishes, draft, clobbered, crashes, owes

vars == <<status, holder, epoch, up, held, wire, queue, session,
          finishes, draft, clobbered, crashes, owes>>

Unfinished == {"pending", "dispatching", "submitted", "processing"}
Zero == [e \in Events |-> 0]

Init ==
  /\ status = [e \in Events |-> "pending"]
  /\ holder = None
  /\ epoch = 0
  /\ up = [l \in Leads |-> TRUE]
  /\ held = [l \in Leads |-> 0]          \* epoch this process believes it owns
  /\ wire = {}
  /\ queue = [l \in Leads |-> Zero]      \* in memory
  /\ session = [l \in Leads |-> Zero]    \* on disk
  /\ finishes = Zero
  /\ draft = FALSE
  /\ clobbered = FALSE
  /\ crashes = 0
  /\ owes = 0

Holds(l) == up[l] /\ holder = l /\ held[l] = epoch

(* The process lock is released only by the owner's exit. *)
Acquire(l) ==
  /\ up[l] /\ held[l] = 0 /\ epoch < MaxEpoch
  /\ IF ProcessLock /\ holder # None THEN ~up[holder] \/ held[holder] = 0 ELSE TRUE
  /\ epoch' = epoch + 1
  /\ holder' = l
  /\ held' = [held EXCEPT ![l] = epoch + 1]
  /\ status' = [e \in Events |->
       IF status[e] \in Unfinished THEN "pending" ELSE status[e]]
  /\ UNCHANGED <<up, wire, queue, session, finishes, draft, clobbered, crashes, owes>>

Submit(e) ==
  /\ status[e] = "pending" /\ holder # None
  /\ status' = [status EXCEPT ![e] = "dispatching"]
  /\ wire' = wire \cup {[event |-> e, to |-> holder, epoch |-> epoch]}
  /\ UNCHANGED <<holder, epoch, up, held, queue, session, finishes, draft, clobbered, crashes, owes>>

(* No acknowledgement: dispatcher restart or timeout. The old request may still arrive. *)
Resend(e) ==
  /\ status[e] = "dispatching"
  /\ IF holder # None THEN session[holder][e] = 0 ELSE TRUE
  /\ status' = [status EXCEPT ![e] = "pending"]
  /\ UNCHANGED <<holder, epoch, up, held, wire, queue, session, finishes, draft, clobbered, crashes, owes>>

(* A request can be read twice (kept on the wire) when the acknowledgement is lost. *)
Receive(m, again) ==
  LET l == m.to
      e == m.event
      known == DedupBySession /\ queue[l][e] + session[l][e] > 0
      take == held[l] # 0 /\ held[l] = m.epoch /\ ~known
  IN /\ m \in wire /\ up[l]
     /\ wire' = IF again THEN wire ELSE wire \ {m}
     /\ queue' = IF take /\ queue[l][e] + session[l][e] < 2
                 THEN [queue EXCEPT ![l][e] = @ + 1] ELSE queue
     /\ clobbered' = (clobbered \/ (take /\ PasteIntoEditor /\ draft))
     /\ UNCHANGED <<status, holder, epoch, up, held, session, finishes, draft, crashes, owes>>

Persist(l, e) ==
  /\ up[l] /\ queue[l][e] > 0
  /\ queue' = [queue EXCEPT ![l][e] = @ - 1]
  /\ session' = [session EXCEPT ![l][e] = @ + 1]
  /\ UNCHANGED <<status, holder, epoch, up, held, wire, finishes, draft, clobbered, crashes, owes>>

Acknowledge(e) ==
  /\ status[e] = "dispatching" /\ holder # None /\ session[holder][e] > 0
  /\ status' = [status EXCEPT ![e] = "submitted"]
  /\ UNCHANGED <<holder, epoch, up, held, wire, queue, session, finishes, draft, clobbered, crashes, owes>>

Accept(l, e) ==
  /\ Holds(l) /\ session[l][e] > 0 /\ status[e] = "submitted"
  /\ status' = [status EXCEPT ![e] = "processing"]
  /\ UNCHANGED <<holder, epoch, up, held, wire, queue, session, finishes, draft, clobbered, crashes, owes>>

Finish(l, e) ==
  /\ Holds(l) /\ session[l][e] > 0 /\ status[e] = "processing"
  /\ status' = [status EXCEPT ![e] = "handled"]
  /\ finishes' = [finishes EXCEPT ![e] = @ + 1]
  /\ UNCHANGED <<holder, epoch, up, held, wire, queue, session, draft, clobbered, crashes, owes>>

(* A promised report whose input is missing: the item is handed out again later,
   never closed. Bounded here; the input turns up in the end. *)
Owe(l, e) ==
  /\ Holds(l) /\ status[e] = "processing" /\ owes < MaxOwes
  /\ owes' = owes + 1
  /\ status' = [status EXCEPT ![e] = "pending"]
  /\ UNCHANGED <<holder, epoch, up, held, wire, queue, session, finishes, draft, clobbered, crashes>>

Crash(l) ==
  /\ up[l] /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ up' = [up EXCEPT ![l] = FALSE]
  /\ held' = [held EXCEPT ![l] = 0]
  /\ queue' = [queue EXCEPT ![l] = Zero]
  /\ UNCHANGED <<status, holder, epoch, wire, session, finishes, draft, clobbered, owes>>

Restart(l) ==
  /\ ~up[l]
  /\ up' = [up EXCEPT ![l] = TRUE]
  /\ UNCHANGED <<status, holder, epoch, held, wire, queue, session, finishes, draft, clobbered, crashes, owes>>

Type ==
  /\ draft' = ~draft
  /\ UNCHANGED <<status, holder, epoch, up, held, wire, queue, session, finishes, clobbered, crashes, owes>>

Next ==
  \/ \E l \in Leads : Acquire(l) \/ Crash(l) \/ Restart(l)
  \/ \E e \in Events : Submit(e) \/ Resend(e) \/ Acknowledge(e)
  \/ \E m \in wire, again \in BOOLEAN : Receive(m, again)
  \/ \E l \in Leads, e \in Events : Persist(l, e) \/ Accept(l, e) \/ Finish(l, e) \/ Owe(l, e)
  \/ Type

Fairness ==
  /\ \A l \in Leads : WF_vars(Restart(l))
  /\ WF_vars(\E l \in Leads : Acquire(l))
  /\ \A e \in Events :
       /\ WF_vars(Submit(e))
       /\ SF_vars(\E m \in wire : m.event = e /\ m.epoch = epoch /\ Receive(m, FALSE))
       /\ WF_vars(Acknowledge(e))
       /\ \A l \in Leads : WF_vars(Persist(l, e)) /\ WF_vars(Accept(l, e)) /\ WF_vars(Finish(l, e))

Spec == Init /\ [][Next]_vars /\ Fairness

NoDuplicate == \A l \in Leads, e \in Events : queue[l][e] + session[l][e] <= 1
OneLead == Cardinality({l \in Leads : up[l] /\ held[l] # 0}) <= 1
OnlyLeadQueues == \A l \in Leads, e \in Events : queue[l][e] > 0 => Holds(l)
FinishedOnce == \A e \in Events : finishes[e] <= 1 /\ (finishes[e] = 1 <=> status[e] = "handled")
DraftUntouched == ~clobbered

EveryEventHandled == \A e \in Events : <>(status[e] = "handled")
=============================================================================
