----------------------------- MODULE InboxLease -----------------------------
(* The accept/finish lease on one inbox item, and a shadow lead beside the live one.

   The lead writes accept and finish receipts; the dispatcher reads them later, so
   a lease can run out while a receipt is already on disk. An item whose lease
   ended goes out again, unless its finish receipt exists. The shadow lead reads
   the inbox and may neither take a lease nor send.

   ReadReceiptFirst, RequeueOnTakeover, ShadowMaySend and ShadowMayLease break the
   design for the configs under broken/. *)
EXTENDS Naturals

CONSTANTS Events, MaxExpiries, MaxCrashes,
          ReadReceiptFirst, RequeueOnTakeover, ShadowMaySend, ShadowMayLease

VARIABLES status, holder, given, accepted, finished, expiries, up, crashes,
          redone, shadowSaw, shadowSent

vars == <<status, holder, given, accepted, finished, expiries, up, crashes,
          redone, shadowSaw, shadowSent>>

Init ==
  /\ status = [e \in Events |-> "pending"]
  /\ holder = [e \in Events |-> "none"]
  /\ given = {}                 \* items in the running lead's hands
  /\ accepted = {}              \* receipts on disk
  /\ finished = {}
  /\ expiries = [e \in Events |-> 0]
  /\ up = TRUE
  /\ crashes = 0
  /\ redone = {}                \* items handed out again after they were finished
  /\ shadowSaw = {}
  /\ shadowSent = {}

Dispatch(e) ==
  /\ up /\ status[e] = "pending"
  /\ ReadReceiptFirst => e \notin finished
  /\ status' = [status EXCEPT ![e] = "submitted"]
  /\ holder' = [holder EXCEPT ![e] = "live"]
  /\ given' = given \cup {e}
  /\ redone' = IF e \in finished THEN redone \cup {e} ELSE redone
  /\ UNCHANGED <<accepted, finished, expiries, up, crashes, shadowSaw, shadowSent>>

Accept(e) ==
  /\ up /\ e \in given /\ e \notin accepted
  /\ accepted' = accepted \cup {e}
  /\ UNCHANGED <<status, holder, given, finished, expiries, up, crashes, redone, shadowSaw, shadowSent>>

(* Still allowed after the lease ran out: the work was done. *)
Finish(e) ==
  /\ up /\ e \in given /\ e \in accepted /\ e \notin finished
  /\ finished' = finished \cup {e}
  /\ UNCHANGED <<status, holder, given, accepted, expiries, up, crashes, redone, shadowSaw, shadowSent>>

Reconcile(e) ==
  /\ \/ /\ e \in finished /\ status[e] # "handled"
        /\ status' = [status EXCEPT ![e] = "handled"]
        /\ holder' = [holder EXCEPT ![e] = "none"]
     \/ /\ e \notin finished /\ e \in accepted
        \* A late accept cancels the resend, but only while the lead that accepted still runs.
        /\ status[e] = "submitted" \/ (status[e] = "pending" /\ e \in given)
        /\ status' = [status EXCEPT ![e] = "processing"]
        /\ holder' = [holder EXCEPT ![e] = "live"]
  /\ UNCHANGED <<given, accepted, finished, expiries, up, crashes, redone, shadowSaw, shadowSent>>

(* The dispatcher saw no accept in time. The receipt may land right after. *)
Expire(e) ==
  /\ status[e] = "submitted" /\ expiries[e] < MaxExpiries
  /\ status' = [status EXCEPT ![e] = "pending"]
  /\ holder' = [holder EXCEPT ![e] = "none"]
  /\ expiries' = [expiries EXCEPT ![e] = @ + 1]
  /\ UNCHANGED <<given, accepted, finished, up, crashes, redone, shadowSaw, shadowSent>>

Crash ==
  /\ up /\ crashes < MaxCrashes
  /\ up' = FALSE /\ crashes' = crashes + 1 /\ given' = {}
  /\ UNCHANGED <<status, holder, accepted, finished, expiries, redone, shadowSaw, shadowSent>>

Takeover ==
  /\ ~up /\ up' = TRUE
  /\ IF RequeueOnTakeover
     THEN /\ status' = [e \in Events |->
                IF status[e] \in {"submitted", "processing"} THEN "pending" ELSE status[e]]
          /\ holder' = [e \in Events |-> "none"]
     ELSE UNCHANGED <<status, holder>>
  /\ UNCHANGED <<given, accepted, finished, expiries, crashes, redone, shadowSaw, shadowSent>>

ShadowRead(e) ==
  /\ e \notin shadowSaw /\ shadowSaw' = shadowSaw \cup {e}
  /\ UNCHANGED <<status, holder, given, accepted, finished, expiries, up, crashes, redone, shadowSent>>

ShadowSend(e) ==
  /\ ShadowMaySend /\ e \in shadowSaw /\ shadowSent' = shadowSent \cup {e}
  /\ UNCHANGED <<status, holder, given, accepted, finished, expiries, up, crashes, redone, shadowSaw>>

ShadowLease(e) ==
  /\ ShadowMayLease /\ status[e] = "pending"
  /\ status' = [status EXCEPT ![e] = "submitted"]
  /\ holder' = [holder EXCEPT ![e] = "shadow"]
  /\ UNCHANGED <<given, accepted, finished, expiries, up, crashes, redone, shadowSaw, shadowSent>>

Next ==
  \/ \E e \in Events : \/ Dispatch(e) \/ Accept(e) \/ Finish(e) \/ Reconcile(e) \/ Expire(e)
                       \/ ShadowRead(e) \/ ShadowSend(e) \/ ShadowLease(e)
  \/ Crash \/ Takeover

Spec == Init /\ [][Next]_vars /\ WF_vars(Takeover)
  /\ \A e \in Events : /\ WF_vars(Dispatch(e)) /\ WF_vars(Accept(e)) /\ WF_vars(Finish(e))
                       /\ WF_vars(Reconcile(e)) /\ WF_vars(ShadowRead(e))

FinishedStaysFinished == redone = {}
HandledHasReceipt == \A e \in Events : status[e] = "handled" => e \in finished
ShadowTakesNoLease == \A e \in Events : holder[e] # "shadow"
ShadowSendsNothing == shadowSent = {}

EveryItemHandled == \A e \in Events : <>(status[e] = "handled")
ShadowSeesEverything == \A e \in Events : <>(e \in shadowSaw)
=============================================================================
