------------------------------ MODULE WakeAlarm ------------------------------
(* Durable wake-ups. An alarm lives on disk, the worker puts its occurrence in
   the unified inbox under an id derived from the alarm, then marks it fired.
   A crash between the two steps repeats the put, which the inbox refuses
   because the id exists. Inbox records are kept after they are handled.

   StableId and PutBeforeMark break the design for the configs under broken/. *)
EXTENDS Naturals

CONSTANTS Alarms, MaxTime, MaxCrashes, StableId, PutBeforeMark

VARIABLES state, due, now, inbox, step, up, crashes, early

vars == <<state, due, now, inbox, step, up, crashes, early>>

Init ==
  /\ state = [a \in Alarms |-> "none"]
  /\ due = [a \in Alarms |-> 0]
  /\ now = 0
  /\ inbox = [a \in Alarms |-> 0]
  /\ step = [a \in Alarms |-> "idle"]     \* worker memory
  /\ up = TRUE
  /\ crashes = 0
  /\ early = FALSE

Arm(a, t) ==
  /\ state[a] = "none" /\ t >= now
  /\ state' = [state EXCEPT ![a] = "armed"]
  /\ due' = [due EXCEPT ![a] = t]
  /\ UNCHANGED <<now, inbox, step, up, crashes, early>>

(* Cancel and fire are serialized by the store lock, so an occurrence in flight is not cancelled. *)
Cancel(a) ==
  /\ state[a] = "armed" /\ step[a] = "idle" /\ inbox[a] = 0
  /\ state' = [state EXCEPT ![a] = "cancelled"]
  /\ UNCHANGED <<due, now, inbox, step, up, crashes, early>>

Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<state, due, inbox, step, up, crashes, early>>

Put(a) ==
  inbox' = [inbox EXCEPT ![a] = IF StableId THEN 1 ELSE IF @ < 2 THEN @ + 1 ELSE @]

First(a) ==
  /\ up /\ state[a] = "armed" /\ step[a] = "idle" /\ now >= due[a]
  /\ step' = [step EXCEPT ![a] = "half"]
  /\ early' = (early \/ now < due[a])
  /\ IF PutBeforeMark
     THEN Put(a) /\ UNCHANGED state
     ELSE state' = [state EXCEPT ![a] = "fired"] /\ UNCHANGED inbox
  /\ UNCHANGED <<due, now, up, crashes>>

Second(a) ==
  /\ up /\ step[a] = "half"
  /\ step' = [step EXCEPT ![a] = "idle"]
  /\ IF PutBeforeMark
     THEN state' = [state EXCEPT ![a] = "fired"] /\ UNCHANGED inbox
     ELSE Put(a) /\ UNCHANGED state
  /\ UNCHANGED <<due, now, up, crashes, early>>

Crash ==
  /\ up /\ crashes < MaxCrashes
  /\ up' = FALSE
  /\ crashes' = crashes + 1
  /\ step' = [a \in Alarms |-> "idle"]
  /\ UNCHANGED <<state, due, now, inbox, early>>

Restart == ~up /\ up' = TRUE /\ UNCHANGED <<state, due, now, inbox, step, crashes, early>>

Next ==
  \/ \E a \in Alarms, t \in 0..MaxTime : Arm(a, t)
  \/ \E a \in Alarms : Cancel(a) \/ First(a) \/ Second(a)
  \/ Tick \/ Crash \/ Restart

Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\ WF_vars(Restart)
             /\ \A a \in Alarms : WF_vars(First(a)) /\ WF_vars(Second(a))

RingsAtMostOnce == \A a \in Alarms : inbox[a] <= 1
NeverEarly == ~early
CancelledStaysSilent == \A a \in Alarms : state[a] = "cancelled" => inbox[a] = 0
FiredWasDelivered == \A a \in Alarms : (state[a] = "fired" /\ step[a] = "idle") => inbox[a] = 1

EveryAlarmRings == \A a \in Alarms : (state[a] = "armed") ~> (inbox[a] = 1 \/ state[a] = "cancelled")
=============================================================================
