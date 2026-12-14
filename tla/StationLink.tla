---------------------------- MODULE StationLink ----------------------------
(***************************************************************************)
(* The station protocol between senders (`src/link/sender.ts`) and one    *)
(* print station (`src/link/station.ts`, `src/core/queue.ts`).            *)
(*                                                                         *)
(* Each sender has one connection to the station with two ordered control *)
(* channels, `cs` (sender to station) and `sc` (station to sender), and   *)
(* one byte line.  The station receives a file on the line after it       *)
(* accepts it (`rx`); the sender sends on the line after it sees the       *)
(* accept (`tx`).  Each side has the peer-file-send stall watchdog: a      *)
(* side whose peer does not take part fails after 30 s.                    *)
(*                                                                         *)
(* The environment can drop a connection, break a transfer, or restart    *)
(* the station (the station page reloads with the same key), MaxFaults    *)
(* times in all.  A restart keeps only the operator's decisions, which    *)
(* the page stores for an hour; the model assumes that each sender comes  *)
(* back within that hour.  A dropped connection comes back.  The operator *)
(* decides every held file.  The size, file and                           *)
(* sender limits are left out, so a refusal can only come from the        *)
(* protocol.                                                               *)
(*                                                                         *)
(* One action is one synchronous piece of JavaScript.  The watchdogs fire *)
(* only when no message is on the way that would start the transfer.      *)
(*                                                                         *)
(* `Bug` names one fix to take out again: "localcancel", "burst",         *)
(* "silent", "ignore" or "forget"; "none" models the code.                *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS
    Senders,
    F,         \* files per sender
    MaxFaults, \* dropped connections, broken transfers and restarts together
    Bug

Files == 1..F
Outcomes == {"printed", "declined", "failed"}
Ends == Outcomes \cup {"refused"}
Open == {"queued", "sending", "held"}

VARIABLES
    st,        \* sender: the state that its page shows
    offered,   \* sender: an offer is out and has no answer
    cancelled, \* sender: the user cancelled the file
    moving,    \* sender: its bytes are on the line
    res,       \* sender: the result that arrived, or "none"
    sent,      \* sender: some bytes of the file went out, so the station may have it
    stale,     \* sender: a held file to offer again, because the station may have lost it
    local,     \* history: the sender cancelled it without the station
    conn,      \* the connection is up at both sides
    greeted,   \* the station took the sender's hello on this connection
    cs, sc,    \* control channels
    rec,       \* station: the queue record of the file
    kept,      \* station: the operator's decision that the page stored, or "none"
    rx,        \* station: the file it receives on the line, or 0
    tx,        \* sender: the file it sends on the line, or 0
    txok,      \* sender: the station confirmed every byte of `tx`
    faults,
    decided,   \* history: the outcomes the station gave each file, in any life
    helds,     \* history: the times the file arrived whole in this station life
    clash,     \* history: a transfer started while the line had one
    idle       \* history: the station watchdog fired on a line that no fault broke

vars == <<st, offered, cancelled, moving, res, sent, stale, local, conn, greeted, cs, sc, rec, kept, rx, tx, txok,
          faults, decided, helds, clash, idle>>

Msg(t, f) == [t |-> t, f |-> f, o |-> "none"]
Result(f, o) == [t |-> "result", f |-> f, o |-> o]
Min(X) == CHOOSE x \in X : \A y \in X : x <= y

TypeOK ==
    /\ st \in [Senders -> [Files -> {"absent"} \cup Open \cup Ends]]
    /\ offered \in [Senders -> [Files -> BOOLEAN]]
    /\ sent \in [Senders -> [Files -> BOOLEAN]] /\ stale \in [Senders -> [Files -> BOOLEAN]]
    /\ cancelled \in [Senders -> [Files -> BOOLEAN]]
    /\ moving \in [Senders -> [Files -> BOOLEAN]]
    /\ res \in [Senders -> [Files -> Outcomes \cup {"none"}]]
    /\ rec \in [Senders -> [Files -> {"none", "receiving", "held"} \cup Outcomes]]
    /\ kept \in [Senders -> [Files -> {"none"} \cup Outcomes]]
    /\ rx \in [Senders -> 0..F] /\ tx \in [Senders -> 0..F]
    /\ faults \in 0..MaxFaults

Init ==
    /\ st = [s \in Senders |-> [f \in Files |-> "absent"]]
    /\ offered = [s \in Senders |-> [f \in Files |-> FALSE]]
    /\ cancelled = offered /\ moving = offered /\ local = offered
    /\ sent = offered /\ stale = offered
    /\ res = [s \in Senders |-> [f \in Files |-> "none"]]
    /\ conn = [s \in Senders |-> FALSE] /\ greeted = conn
    /\ cs = [s \in Senders |-> <<>>] /\ sc = cs
    /\ rec = [s \in Senders |-> [f \in Files |-> "none"]] /\ kept = rec
    /\ rx = [s \in Senders |-> 0] /\ tx = rx /\ txok = conn
    /\ faults = 0
    /\ decided = [s \in Senders |-> [f \in Files |-> {}]]
    /\ helds = [s \in Senders |-> [f \in Files |-> 0]]
    /\ clash = FALSE /\ idle = FALSE

(***************************************************************************)
(* The sender's `pump`: with no live file, offer the first file that is   *)
(* not cancelled and is queued or a stale held file.  `r`, `o` and `k`   *)
(* are the sender's rows after the synchronous code before the call.      *)
(***************************************************************************)
Live(r, o) == \E f \in Files : r[f] = "sending" \/ (o[f] /\ (r[f] = "queued" \/ Bug # "burst"))
Pick(s, r, o, k, c) ==
    LET q == {f \in Files : ~cancelled[s][f] /\ (r[f] = "queued" \/ (r[f] = "held" /\ k[f]))}
    IN IF ~c \/ Live(r, o) \/ q = {} THEN 0 ELSE Min(q)
PumpO(s, r, o, k) ==
    LET p == Pick(s, r, o, k, conn[s]) IN IF p = 0 THEN o ELSE [o EXCEPT ![p] = TRUE]
PumpQ(s, r, o, k, q) ==
    LET p == Pick(s, r, o, k, conn[s]) IN IF p = 0 THEN q ELSE Append(q, Msg("offer", p))

(***************************************************************************)
(* Sender actions.                                                         *)
(***************************************************************************)
Add(s, f) ==
    /\ st[s][f] = "absent"
    /\ \A g \in Files : g < f => st[s][g] # "absent"
    /\ LET r == [st[s] EXCEPT ![f] = "queued"]
       IN /\ st' = [st EXCEPT ![s] = r]
          /\ offered' = [offered EXCEPT ![s] = PumpO(s, r, offered[s], stale[s])]
          /\ cs' = [cs EXCEPT ![s] = PumpQ(s, r, offered[s], stale[s], @)]
    /\ UNCHANGED <<cancelled, moving, res, sent, stale, local, conn, greeted, sc, rec, kept, rx, tx, txok, faults,
                   decided, helds, clash, idle>>

Cancel(s, f) ==
    /\ st[s][f] \in Open /\ ~cancelled[s][f]
    /\ cancelled' = [cancelled EXCEPT ![s][f] = TRUE]
    /\ IF st[s][f] = "queued" /\ ~offered[s][f] /\ (~sent[s][f] \/ Bug = "localcancel")
       THEN /\ st' = [st EXCEPT ![s][f] = "declined"]
            /\ local' = [local EXCEPT ![s][f] = TRUE]
            /\ UNCHANGED cs
       ELSE /\ cs' = IF conn[s] THEN [cs EXCEPT ![s] = Append(@, Msg("cancel", f))] ELSE cs
            /\ UNCHANGED <<st, local>>
    /\ UNCHANGED <<offered, moving, res, sent, stale, conn, greeted, sc, rec, kept, rx, tx, txok, faults,
                   decided, helds, clash, idle>>

(* The end of the sender's `transfer` after `send` resolved. *)
TxEnd(s, f, done) ==
    /\ moving' = [moving EXCEPT ![s][f] = FALSE]
    /\ tx' = [tx EXCEPT ![s] = 0] /\ txok' = [txok EXCEPT ![s] = FALSE]
    /\ LET r == [st[s] EXCEPT ![f] = IF res[s][f] # "none" THEN res[s][f]
                                     ELSE IF done THEN "held" ELSE @]
           pumps == res[s][f] # "none" \/ done
       IN /\ st' = [st EXCEPT ![s] = r]
          /\ offered' = IF pumps THEN [offered EXCEPT ![s] = PumpO(s, r, offered[s], stale[s])]
                         ELSE offered
          /\ cs' = IF pumps THEN [cs EXCEPT ![s] = PumpQ(s, r, offered[s], stale[s], @)] ELSE cs

SenderDone(s) ==
    /\ tx[s] # 0 /\ txok[s]
    /\ TxEnd(s, tx[s], TRUE)
    /\ UNCHANGED <<cancelled, res, sent, stale, local, conn, greeted, sc, rec, kept, rx, faults, decided,
                   helds, clash, idle>>

(* The sender's watchdog: the station does not receive this file. *)
SenderStall(s) ==
    /\ tx[s] # 0 /\ ~txok[s] /\ rx[s] # tx[s]
    /\ TxEnd(s, tx[s], FALSE)
    /\ UNCHANGED <<cancelled, res, sent, stale, local, conn, greeted, sc, rec, kept, rx, faults, decided,
                   helds, clash, idle>>

(* A message for a final file changes nothing.  An accept starts the transfer of a
   queued file, or sends a held file again to a station that lost it. *)
SenderGet(s) ==
    /\ conn[s] /\ sc[s] # <<>>
    /\ LET m == Head(sc[s])
           f == m.f
           r == st[s][f]
           o == [offered[s] EXCEPT ![f] = FALSE]
           k == [stale[s] EXCEPT ![f] = FALSE]
           go == r = "queued" \/ (r = "held" /\ Bug # "ignore")
       IN /\ sc' = [sc EXCEPT ![s] = Tail(@)]
          /\ IF r \notin Open
             THEN UNCHANGED <<st, offered, moving, res, sent, stale, tx, cs, clash>>
             ELSE CASE m.t = "accept" /\ go ->
                         /\ st' = [st EXCEPT ![s][f] = "sending"]
                         /\ moving' = [moving EXCEPT ![s][f] = TRUE]
                         /\ sent' = [sent EXCEPT ![s][f] = TRUE]
                         /\ stale' = [stale EXCEPT ![s] = k]
                         /\ clash' = (clash \/ tx[s] # 0)
                         /\ tx' = [tx EXCEPT ![s] = f]
                         /\ offered' = [offered EXCEPT ![s] = o]
                         /\ UNCHANGED <<res, cs>>
                    [] m.t = "held" ->
                         LET r2 == IF r = "queued" THEN [st[s] EXCEPT ![f] = "held"] ELSE st[s]
                         IN /\ st' = [st EXCEPT ![s] = r2]
                            /\ stale' = [stale EXCEPT ![s] = k]
                            /\ offered' = [offered EXCEPT ![s] = PumpO(s, r2, o, k)]
                            /\ cs' = [cs EXCEPT ![s] = PumpQ(s, r2, o, k, @)]
                            /\ UNCHANGED <<moving, res, sent, tx, clash>>
                    [] m.t = "refuse" ->
                         LET r2 == [st[s] EXCEPT ![f] = "refused"]
                         IN /\ st' = [st EXCEPT ![s] = r2]
                            /\ offered' = [offered EXCEPT ![s] = PumpO(s, r2, o, stale[s])]
                            /\ cs' = [cs EXCEPT ![s] = PumpQ(s, r2, o, stale[s], @)]
                            /\ UNCHANGED <<moving, res, sent, stale, tx, clash>>
                    [] m.t = "result" /\ ~moving[s][f] ->
                         LET r2 == [st[s] EXCEPT ![f] = m.o]
                         IN /\ st' = [st EXCEPT ![s] = r2]
                            /\ res' = [res EXCEPT ![s][f] = m.o]
                            /\ offered' = [offered EXCEPT ![s] = PumpO(s, r2, o, stale[s])]
                            /\ cs' = [cs EXCEPT ![s] = PumpQ(s, r2, o, stale[s], @)]
                            /\ UNCHANGED <<moving, sent, stale, tx, clash>>
                    [] m.t = "result" ->
                         /\ res' = [res EXCEPT ![s][f] = m.o]
                         /\ offered' = [offered EXCEPT ![s] = o]
                         /\ UNCHANGED <<st, moving, sent, stale, tx, cs, clash>>
                    [] OTHER ->
                         /\ offered' = [offered EXCEPT ![s] = o]
                         /\ UNCHANGED <<st, moving, res, sent, stale, tx, cs, clash>>
    /\ UNCHANGED <<cancelled, local, conn, greeted, rec, kept, rx, txok, faults, decided, helds, idle>>

(***************************************************************************)
(* Station actions.                                                        *)
(***************************************************************************)
Answer(s, f) ==
    CASE rec[s][f] = "held" -> <<Msg("held", f)>>
      [] rec[s][f] \in Outcomes -> <<Result(f, rec[s][f])>>
      [] OTHER -> <<>>

(* `decide`: the record ends with outcome `o`; the result goes to a greeted sender. *)
Ends1(s, f, o) ==
    /\ rec' = [rec EXCEPT ![s][f] = o]
    /\ decided' = [decided EXCEPT ![s][f] = @ \cup {o}]
    /\ sc' = IF greeted[s] THEN [sc EXCEPT ![s] = Append(@, Result(f, o))] ELSE sc

StationGet(s) ==
    /\ conn[s] /\ cs[s] # <<>>
    /\ LET m == Head(cs[s])
           f == m.f
       IN /\ cs' = [cs EXCEPT ![s] = Tail(@)]
          /\ CASE m.t = "hello" ->
                    /\ greeted' = [greeted EXCEPT ![s] = TRUE]
                    /\ UNCHANGED <<sc, rec, rx, decided, clash, idle>>
               [] m.t = "offer" /\ rec[s][f] # "none" ->
                    /\ sc' = [sc EXCEPT ![s] = @ \o Answer(s, f)]
                    /\ UNCHANGED <<greeted, rec, rx, decided, clash, idle>>
               [] m.t = "offer" /\ \E g \in Files : rec[s][g] = "receiving" ->
                    /\ sc' = [sc EXCEPT ![s] = Append(@, Msg("refuse", f))]
                    /\ UNCHANGED <<greeted, rec, rx, decided, clash, idle>>
               [] m.t = "offer" ->
                    /\ rec' = [rec EXCEPT ![s][f] = "receiving"]
                    /\ clash' = (clash \/ rx[s] # 0)
                    /\ rx' = [rx EXCEPT ![s] = f]
                    /\ sc' = [sc EXCEPT ![s] = Append(@, Msg("accept", f))]
                    /\ UNCHANGED <<greeted, decided>>
               [] m.t = "cancel" /\ rec[s][f] \in {"receiving", "held"} ->
                    /\ Ends1(s, f, "declined")
                    /\ UNCHANGED <<greeted, rx, clash, idle>>
               [] m.t = "cancel" /\ rec[s][f] = "none" /\ Bug # "silent" ->
                    /\ sc' = [sc EXCEPT ![s] = Append(@, Result(f, "declined"))]
                    /\ decided' = [decided EXCEPT ![s][f] = @ \cup {"declined"}]
                    /\ UNCHANGED <<greeted, rec, rx, clash>>
               [] m.t = "cancel" ->
                    /\ sc' = [sc EXCEPT ![s] = @ \o Answer(s, f)]
                    /\ UNCHANGED <<greeted, rec, rx, decided, clash, idle>>
    /\ UNCHANGED <<st, offered, cancelled, moving, res, sent, stale, local, conn, kept, tx, txok, faults,
                   helds, idle>>

(* The page stores the decision in the same step as `decide`. *)
Decide(s, f, o) ==
    /\ rec[s][f] = "held"
    /\ Ends1(s, f, o)
    /\ kept' = [kept EXCEPT ![s][f] = o]
    /\ UNCHANGED <<st, offered, cancelled, moving, res, sent, stale, local, conn, greeted, cs, rx, tx, txok,
                   faults, helds, clash, idle>>

(* Every byte arrives and passes its check: `settle` holds a file that is still received. *)
Land(s) ==
    /\ conn[s] /\ rx[s] # 0 /\ tx[s] = rx[s] /\ ~txok[s]
    /\ LET f == rx[s]
       IN /\ IF rec[s][f] = "receiving"
             THEN /\ rec' = [rec EXCEPT ![s][f] = "held"]
                  /\ helds' = [helds EXCEPT ![s][f] = @ + 1]
             ELSE UNCHANGED <<rec, helds>>
          /\ rx' = [rx EXCEPT ![s] = 0]
          /\ txok' = [txok EXCEPT ![s] = TRUE]
    /\ UNCHANGED <<st, offered, cancelled, moving, res, sent, stale, local, conn, greeted, cs, sc, kept, tx,
                   faults, decided, clash, idle>>

(* `settle` of a receive that failed: `queue.failed` ends a record that is still received. *)
RxFail(s) ==
    LET f == rx[s]
    IN /\ rx' = [rx EXCEPT ![s] = 0]
       /\ IF rec[s][f] = "receiving"
          THEN Ends1(s, f, "failed")
          ELSE UNCHANGED <<rec, decided, sc>>

(* The station's watchdog: the sender does not send this file. *)
StationStall(s) ==
    /\ rx[s] # 0 /\ tx[s] # rx[s]
    /\ \A i \in 1..Len(sc[s]) : sc[s][i] # Msg("accept", rx[s])
    /\ RxFail(s)
    /\ idle' = TRUE
    /\ UNCHANGED <<st, offered, cancelled, moving, res, sent, stale, local, conn, greeted, cs, kept, tx,
                   txok, faults, helds, clash>>

(***************************************************************************)
(* The environment.                                                        *)
(***************************************************************************)
RECURSIVE Again(_, _, _, _)
(* `greet` for files f..F after `hello`: its messages, and the offered and stale rows.
   It cancels again each cancelled open file and marks each held file stale; the old
   code offered every held file at once. *)
Again(s, f, o, k) ==
    IF f > F THEN <<<<>>, o, k>>
    ELSE LET r == st[s][f]
             burst == Bug = "burst" /\ r = "held" /\ ~cancelled[s][f]
             now == CASE r \notin Open -> <<>>
                      [] cancelled[s][f] -> <<Msg("cancel", f)>>
                      [] burst -> <<Msg("offer", f)>>
                      [] OTHER -> <<>>
             o2 == IF burst THEN [o EXCEPT ![f] = TRUE] ELSE o
             k2 == IF r = "held" /\ ~cancelled[s][f] /\ Bug # "burst" THEN [k EXCEPT ![f] = TRUE] ELSE k
             rest == Again(s, f + 1, o2, k2)
         IN <<now \o rest[1], rest[2], rest[3]>>

(* The sender finds the station, checks its key and greets it. *)
Connect(s) ==
    /\ ~conn[s]
    /\ conn' = [conn EXCEPT ![s] = TRUE]
    /\ LET g == Again(s, 1, offered[s], stale[s])
           q == <<Msg("hello", 0)>> \o g[1]
           p == Pick(s, st[s], g[2], g[3], TRUE)
       IN /\ offered' = [offered EXCEPT ![s] = IF p = 0 THEN g[2] ELSE [g[2] EXCEPT ![p] = TRUE]]
          /\ stale' = [stale EXCEPT ![s] = g[3]]
          /\ cs' = [cs EXCEPT ![s] = IF p = 0 THEN q ELSE Append(q, Msg("offer", p))]
    /\ UNCHANGED <<st, cancelled, moving, res, sent, local, greeted, sc, rec, kept, rx, tx, txok, faults,
                   decided, helds, clash, idle>>

(* Both `leave` handlers: the station drops a file it still receives; the sender
   requeues a file it sends with no result, and its send ends without `done`, which
   can be lost with the connection. *)
LeftSt(s) == [g \in Files |->
                 IF st[s][g] = "sending" /\ res[s][g] = "none" THEN "queued"
                 ELSE IF g = tx[s] /\ res[s][g] # "none" THEN res[s][g]
                 ELSE st[s][g]]
LeftMoving(s) == [g \in Files |-> IF g = tx[s] THEN FALSE ELSE moving[s][g]]
LeaveSender(s) ==
    /\ st' = [st EXCEPT ![s] = LeftSt(s)]
    /\ offered' = [offered EXCEPT ![s] = [g \in Files |-> FALSE]]
    /\ moving' = [moving EXCEPT ![s] = LeftMoving(s)]
    /\ tx' = [tx EXCEPT ![s] = 0]
    /\ txok' = [txok EXCEPT ![s] = FALSE]

Disconnect(s) ==
    /\ conn[s] /\ faults < MaxFaults
    /\ faults' = faults + 1
    /\ conn' = [conn EXCEPT ![s] = FALSE] /\ greeted' = [greeted EXCEPT ![s] = FALSE]
    /\ cs' = [cs EXCEPT ![s] = <<>>] /\ sc' = [sc EXCEPT ![s] = <<>>]
    /\ rec' = [rec EXCEPT ![s] = [f \in Files |-> IF @[f] = "receiving" THEN "none" ELSE @[f]]]
    /\ rx' = [rx EXCEPT ![s] = 0]
    /\ LeaveSender(s)
    /\ UNCHANGED <<cancelled, res, sent, stale, local, kept, decided, helds, clash, idle>>

(* The line breaks during a transfer; the connection stays. *)
Break(s) ==
    /\ conn[s] /\ rx[s] # 0 /\ tx[s] = rx[s] /\ ~txok[s] /\ faults < MaxFaults
    /\ faults' = faults + 1
    /\ RxFail(s)
    /\ UNCHANGED <<st, offered, cancelled, moving, res, sent, stale, local, conn, greeted, cs, kept, tx, txok,
                   helds, clash, idle>>

(* The station page reloads with the same key: it forgets every connection, and its
   queue starts from the stored decisions; the old code stored none. *)
Restart ==
    /\ faults < MaxFaults
    /\ faults' = faults + 1
    /\ conn' = [s \in Senders |-> FALSE] /\ greeted' = conn'
    /\ cs' = [s \in Senders |-> <<>>] /\ sc' = cs'
    /\ rec' = IF Bug = "forget" THEN [s \in Senders |-> [f \in Files |-> "none"]] ELSE kept
    /\ rx' = [s \in Senders |-> 0]
    /\ helds' = [s \in Senders |-> [f \in Files |-> 0]]
    /\ st' = [s \in Senders |-> IF conn[s] THEN LeftSt(s) ELSE st[s]]
    /\ offered' = [s \in Senders |-> IF conn[s] THEN [g \in Files |-> FALSE] ELSE offered[s]]
    /\ moving' = [s \in Senders |-> IF conn[s] THEN LeftMoving(s) ELSE moving[s]]
    /\ tx' = [s \in Senders |-> IF conn[s] THEN 0 ELSE tx[s]]
    /\ txok' = [s \in Senders |-> IF conn[s] THEN FALSE ELSE txok[s]]
    /\ UNCHANGED <<cancelled, res, sent, stale, local, kept, decided, clash, idle>>

Next ==
    \/ \E s \in Senders, f \in Files : Add(s, f) \/ Cancel(s, f)
    \/ \E s \in Senders, f \in Files, o \in Outcomes : Decide(s, f, o)
    \/ \E s \in Senders :
          \/ SenderGet(s) \/ SenderDone(s) \/ SenderStall(s)
          \/ StationGet(s) \/ Land(s) \/ StationStall(s)
          \/ Connect(s) \/ Disconnect(s) \/ Break(s)
    \/ Restart

Spec ==
    /\ Init /\ [][Next]_vars
    /\ \A s \in Senders :
          /\ WF_vars(SenderGet(s)) /\ WF_vars(SenderDone(s)) /\ WF_vars(SenderStall(s))
          /\ WF_vars(StationGet(s)) /\ WF_vars(Land(s)) /\ WF_vars(StationStall(s))
          /\ WF_vars(Connect(s))
          /\ \A f \in Files : WF_vars(\E o \in Outcomes : Decide(s, f, o))

(***************************************************************************)
(* Properties.                                                             *)
(***************************************************************************)
(* With no limits in the model, the station never refuses a file. *)
NoRefusal == \A s \in Senders, f \in Files : st[s][f] # "refused"

(* The sender shows an outcome only if the station gave it, or if the sender cancelled
   a file the station never had. *)
Agree ==
    \A s \in Senders, f \in Files :
        st[s][f] \in Outcomes => st[s][f] \in decided[s][f] \/ local[s][f]

(* A file that its sender shows as cancelled before the station had it is never printed. *)
CancelHolds == \A s \in Senders, f \in Files : local[s][f] => "printed" \notin decided[s][f]

(* One transfer at a time on a line, and a file arrives once in a station life. *)
OneLine == ~clash

(* The station waits for bytes only on a line that a fault broke. *)
NoWait == ~idle
HeldOnce == \A s \in Senders, f \in Files : helds[s][f] <= 1

(* A printed file never comes back to the operator, also after a restart. *)
NoReprint == \A s \in Senders, f \in Files : "printed" \in decided[s][f] => rec[s][f] \notin {"receiving", "held"}

(* Every file that the user adds ends. *)
Settles == \A s \in Senders, f \in Files : st[s][f] \in Open ~> st[s][f] \in Ends
=============================================================================
