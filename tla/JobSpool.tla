------------------------------ MODULE JobSpool ------------------------------
(***************************************************************************)
(* The job lifecycle of `src/jobs.ts` on the spool of `src/spool.ts`, with *)
(* the IPP flows of `src/ipp/operations.ts` that drive it.                 *)
(*                                                                         *)
(* One action is one synchronous piece of JavaScript between two awaits:   *)
(* the event loop runs it without interruption.  An awaited file          *)
(* operation completes in a later action, so other actions can run         *)
(* between its call and its completion.                                    *)
(*                                                                         *)
(* Actors per job: the request handler H (Print-Job, or Create-Job then    *)
(* one Send-Document with last-document), the runner R (convert and        *)
(* publish), the Cancel-Job request C and the Create-Job time-out T.       *)
(* `Spool.save` takes a snapshot of the record and appends it to the job's *)
(* write chain; the writes of one job complete in call order.  A crash     *)
(* drops memory, the write chain and every timer, and keeps the files.     *)
(* Recovery (`Jobs.recover`) runs before the server accepts requests, so   *)
(* it is one action.  `close()` starts an orderly stop; the process exits  *)
(* when it resolves, which is a crash for the files.                       *)
(*                                                                         *)
(* `Bug` names one earlier defect to put back, as a negative control:      *)
(*   "unsettled" close() does not wait for the started record writes;      *)
(*   "unordered" the writes of one job complete in any order;              *)
(*   "unsealed"  Cancel-Job is accepted while the PDF is published;        *)
(*   "orphan"    recovery ignores a published PDF of an unfinished job;    *)
(*   "untidy"    recovery keeps the private files of a finished job;       *)
(*   "late"      a document that arrives after the job finished is kept.   *)
(* "none" is the current code.                                             *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS
    N,        \* jobs
    W,        \* conversion workers
    MaxStops, \* crashes and orderly stops together
    Bug

Jobs == 1..N
Actors == {"H", "R", "C", "T"}
Terminal == {"completed", "canceled", "aborted"}
States == {"none", "pending", "processing"} \cup Terminal

VARIABLES
    up,       \* the process runs
    stops,    \* crashes and orderly stops so far
    closing,  \* "no"; "closing": close() was called; "early": it resolved too soon
    owed,     \* per job: writes that were in the chain when close() was called and have not completed
    mem,      \* per job: the record in memory
    disk,     \* per job: the stored record
    wq,       \* per job: the write chain, a sequence of [rec, by]
    inp, out, pdf, \* per job: the spooled document, the conversion output, the published PDF
    tmr,      \* per job: the Create-Job time-out is armed
    abortc,   \* per job: the job has an abort controller (it runs)
    aborted,  \* per job: its abort controller fired
    sealed,   \* per job: its PDF is being published, so Cancel-Job is refused
    queue,    \* job ids waiting for a worker
    running,  \* workers in use
    pc,       \* per actor and job: the program counter
    next,     \* per actor and job: where `finish` returns to
    keep,     \* per actor and job: `finish` keeps the private files (the job had an abort controller)
    result,   \* per job: the final state the runner computed
    emitted   \* per job: `job:completed` events

vars == <<up, stops, closing, owed, mem, disk, wq, inp, out, pdf, tmr, abortc, aborted, sealed,
          queue, running, pc, next, keep, result, emitted>>

None == [st |-> "none", rcv |-> FALSE, inc |-> FALSE]
Stored(r) == [st |-> r.st, rcv |-> r.rcv]
Rest == {"new", "idle", "done", "gone"}

TypeOK ==
    /\ up \in BOOLEAN /\ stops \in 0..MaxStops
    /\ closing \in {"no", "closing", "early"}
    /\ owed \in [Jobs -> Nat]
    /\ mem \in [Jobs -> [st : States, rcv : BOOLEAN, inc : BOOLEAN]]
    /\ disk \in [Jobs -> [st : States, rcv : BOOLEAN]]
    /\ inp \in [Jobs -> BOOLEAN] /\ out \in [Jobs -> BOOLEAN] /\ pdf \in [Jobs -> BOOLEAN]
    /\ tmr \in [Jobs -> BOOLEAN] /\ abortc \in [Jobs -> BOOLEAN] /\ aborted \in [Jobs -> BOOLEAN]
    /\ sealed \in [Jobs -> BOOLEAN]
    /\ running \in 0..W
    /\ result \in [Jobs -> States]
    /\ emitted \in [Jobs -> 0..2]

Init ==
    /\ up = TRUE /\ stops = 0 /\ closing = "no" /\ owed = [j \in Jobs |-> 0]
    /\ mem = [j \in Jobs |-> None]
    /\ disk = [j \in Jobs |-> Stored(None)]
    /\ wq = [j \in Jobs |-> <<>>]
    /\ inp = [j \in Jobs |-> FALSE] /\ out = [j \in Jobs |-> FALSE] /\ pdf = [j \in Jobs |-> FALSE]
    /\ tmr = [j \in Jobs |-> FALSE] /\ abortc = [j \in Jobs |-> FALSE] /\ aborted = [j \in Jobs |-> FALSE]
    /\ sealed = [j \in Jobs |-> FALSE]
    /\ queue = <<>> /\ running = 0
    /\ pc = [a \in Actors, j \in Jobs |-> IF a = "H" THEN "new" ELSE "idle"]
    /\ next = [a \in Actors, j \in Jobs |-> "idle"]
    /\ keep = [a \in Actors, j \in Jobs |-> FALSE]
    /\ result = [j \in Jobs |-> "none"]
    /\ emitted = [j \in Jobs |-> 0]

Writing(j, a) == \E i \in 1..Len(wq[j]) : wq[j][i].by = a
Save(j, r, a) == wq' = [wq EXCEPT ![j] = Append(@, [rec |-> Stored(r), by |-> a])]
Go(a, j, p) == pc' = [pc EXCEPT ![a, j] = p]
Drop(s, x) == SelectSeq(s, LAMBDA y : y # x)
Final(j) == mem[j].st \in Terminal

(* The synchronous part of `Jobs.finish`; actor `a` continues at `then`. *)
Finish(a, j, s, then) ==
    IF Final(j)
    THEN /\ Go(a, j, then)
         /\ UNCHANGED <<mem, wq, tmr, abortc, queue, next, keep>>
    ELSE /\ mem' = [mem EXCEPT ![j].st = s, ![j].inc = FALSE]
         /\ tmr' = [tmr EXCEPT ![j] = FALSE]
         /\ keep' = [keep EXCEPT ![a, j] = abortc[j]]
         /\ queue' = Drop(queue, j)
         /\ Save(j, mem'[j], a)
         /\ next' = [next EXCEPT ![a, j] = then]
         /\ Go(a, j, "finSave")
         /\ UNCHANGED abortc

FinSave(a, j) ==
    /\ up /\ pc[a, j] = "finSave" /\ ~Writing(j, a)
    /\ Go(a, j, IF keep[a, j] THEN next[a, j] ELSE "finDiscard")
    /\ UNCHANGED <<up, stops, closing, owed, mem, disk, wq, inp, out, pdf, tmr, abortc, aborted,
                   sealed, queue, running, next, keep, result, emitted>>

FinDiscard(a, j) ==
    /\ up /\ pc[a, j] = "finDiscard"
    /\ inp' = [inp EXCEPT ![j] = FALSE] /\ out' = [out EXCEPT ![j] = FALSE]
    /\ Go(a, j, next[a, j])
    /\ UNCHANGED <<up, stops, closing, owed, mem, disk, wq, pdf, tmr, abortc, aborted,
                   sealed, queue, running, next, keep, result, emitted>>

(*************************** request handler H ****************************)

Create(j) ==
    /\ up /\ closing = "no" /\ pc["H", j] = "new"
    /\ disk' = [disk EXCEPT ![j] = [st |-> "pending", rcv |-> FALSE]]
    /\ mem' = [mem EXCEPT ![j] = [st |-> "pending", rcv |-> FALSE, inc |-> TRUE]]
    /\ \/ Go("H", j, "recv") /\ UNCHANGED tmr
       \/ tmr' = [tmr EXCEPT ![j] = TRUE] /\ Go("H", j, "sdCheck")
    /\ UNCHANGED <<up, stops, closing, owed, wq, inp, out, pdf, abortc, aborted, sealed, queue,
                   running, next, keep, result, emitted>>

(* Send-Document arrives: the checks before `await body.empty()`. *)
SendCheck(j) ==
    /\ up /\ closing = "no" /\ pc["H", j] = "sdCheck"
    /\ Go("H", j, IF Final(j) \/ ~mem[j].inc THEN "done" ELSE "sdEmpty")
    /\ UNCHANGED <<up, stops, closing, owed, mem, disk, wq, inp, out, pdf, tmr, abortc, aborted,
                   sealed, queue, running, next, keep, result, emitted>>

SendEmpty(j) ==
    /\ up /\ pc["H", j] = "sdEmpty"
    /\ Go("H", j, IF Final(j) /\ Bug # "late" THEN "done" ELSE "recv")
    /\ UNCHANGED <<up, stops, closing, owed, mem, disk, wq, inp, out, pdf, tmr, abortc, aborted,
                   sealed, queue, running, next, keep, result, emitted>>

Receive(j) ==
    /\ up /\ pc["H", j] = "recv"
    /\ tmr' = [tmr EXCEPT ![j] = FALSE]
    /\ inp' = [inp EXCEPT ![j] = TRUE]
    /\ Go("H", j, "recving")
    /\ UNCHANGED <<up, stops, closing, owed, mem, disk, wq, out, pdf, abortc, aborted,
                   sealed, queue, running, next, keep, result, emitted>>

(* `spool.receive` resolved; with a complete document the handler runs on into `start`. *)
Received(j) ==
    /\ up /\ pc["H", j] = "recving"
    /\ IF Final(j) /\ Bug # "late"
       THEN /\ next' = [next EXCEPT !["H", j] = "done"]
            /\ Go("H", j, "finDiscard")
            /\ UNCHANGED <<mem, wq, tmr, abortc, queue, keep>>
       ELSE \/ /\ mem' = [mem EXCEPT ![j].rcv = TRUE, ![j].inc = FALSE]
               /\ Save(j, mem'[j], "H")
               /\ Go("H", j, "startSave")
               /\ UNCHANGED <<tmr, abortc, queue, next, keep>>
            \/ Finish("H", j, "aborted", "done")
    /\ UNCHANGED <<up, stops, closing, owed, disk, inp, out, pdf, aborted, sealed, running,
                   result, emitted>>

Started(j) ==
    /\ up /\ pc["H", j] = "startSave" /\ ~Writing(j, "H")
    /\ queue' = Append(queue, j)
    /\ Go("H", j, "done")
    /\ UNCHANGED <<up, stops, closing, owed, mem, disk, wq, inp, out, pdf, tmr, abortc, aborted,
                   sealed, running, next, keep, result, emitted>>

(*************************** Cancel-Job C and time-out T ******************)

Cancel(j) ==
    /\ up /\ closing = "no" /\ pc["C", j] = "idle"
    /\ mem[j].st \notin {"none"} \cup Terminal
    /\ ~sealed[j]
    /\ aborted' = [aborted EXCEPT ![j] = abortc[j] \/ @]
    /\ Finish("C", j, "canceled", "done")
    /\ UNCHANGED <<up, stops, closing, owed, disk, inp, out, pdf, sealed, running, result, emitted>>

Expire(j) ==
    /\ up /\ tmr[j] /\ pc["T", j] = "idle"
    /\ Finish("T", j, "aborted", "done")
    /\ UNCHANGED <<up, stops, closing, owed, disk, inp, out, pdf, aborted, sealed, running,
                   result, emitted>>

(*************************** runner R *************************************)

Pump ==
    /\ up /\ queue # <<>> /\ running < W
    /\ LET j == Head(queue) IN
       IF Final(j)
       THEN /\ queue' = Tail(queue)
            /\ UNCHANGED <<mem, wq, abortc, aborted, running, pc>>
       ELSE /\ pc["R", j] = "idle"
            /\ queue' = Tail(queue)
            /\ running' = running + 1
            /\ abortc' = [abortc EXCEPT ![j] = TRUE]
            /\ aborted' = [aborted EXCEPT ![j] = FALSE]
            /\ mem' = [mem EXCEPT ![j].st = "processing"]
            /\ Save(j, mem'[j], "R")
            /\ Go("R", j, "runSave")
    /\ UNCHANGED <<up, stops, closing, owed, disk, inp, out, pdf, tmr, sealed, next, keep,
                   result, emitted>>

RunSaved(j) ==
    /\ up /\ pc["R", j] = "runSave" /\ ~Writing(j, "R")
    /\ Go("R", j, "convert")
    /\ UNCHANGED <<up, stops, closing, owed, mem, disk, wq, inp, out, pdf, tmr, abortc, aborted,
                   sealed, queue, running, next, keep, result, emitted>>

Convert(j) ==
    /\ up /\ pc["R", j] = "convert"
    /\ IF aborted[j]
       THEN /\ result' = [result EXCEPT ![j] = "canceled"]
            /\ Go("R", j, "discard") /\ UNCHANGED <<out, sealed>>
       ELSE \/ /\ out' = [out EXCEPT ![j] = TRUE]
               /\ sealed' = [sealed EXCEPT ![j] = Bug # "unsealed"]
               /\ Go("R", j, "publish") /\ UNCHANGED result
            \/ /\ result' = [result EXCEPT ![j] = "aborted"]
               /\ Go("R", j, "discard") /\ UNCHANGED <<out, sealed>>
    /\ UNCHANGED <<up, stops, closing, owed, mem, disk, wq, inp, pdf, tmr, abortc, aborted,
                   queue, running, next, keep, emitted>>

Publish(j) ==
    /\ up /\ pc["R", j] = "publish"
    /\ IF pdf[j]
       THEN /\ result' = [result EXCEPT ![j] = IF aborted[j] THEN "canceled" ELSE "aborted"]
            /\ UNCHANGED <<out, pdf>>
       ELSE /\ pdf' = [pdf EXCEPT ![j] = TRUE] /\ out' = [out EXCEPT ![j] = FALSE]
            /\ result' = [result EXCEPT ![j] = "completed"]
    /\ Go("R", j, "discard")
    /\ UNCHANGED <<up, stops, closing, owed, mem, disk, wq, inp, tmr, abortc, aborted, sealed,
                   queue, running, next, keep, emitted>>

Discard(j) ==
    /\ up /\ pc["R", j] = "discard"
    /\ abortc' = [abortc EXCEPT ![j] = FALSE]
    /\ Go("R", j, "discarding")
    /\ UNCHANGED <<up, stops, closing, owed, mem, disk, wq, inp, out, pdf, tmr, aborted, sealed,
                   queue, running, next, keep, result, emitted>>

Discarded(j) ==
    /\ up /\ pc["R", j] = "discarding"
    /\ inp' = [inp EXCEPT ![j] = FALSE] /\ out' = [out EXCEPT ![j] = FALSE]
    /\ IF mem[j].st = "processing"
       THEN Finish("R", j, result[j], "emit")
       ELSE /\ Go("R", j, "emit")
            /\ UNCHANGED <<mem, wq, tmr, abortc, queue, next, keep>>
    /\ UNCHANGED <<up, stops, closing, owed, disk, pdf, aborted, sealed, running, result, emitted>>

Emit(j) ==
    /\ up /\ pc["R", j] = "emit"
    /\ emitted' = [emitted EXCEPT ![j] = IF mem[j].st = "completed" /\ result[j] = "completed"
                                        THEN @ + 1 ELSE @]
    /\ sealed' = [sealed EXCEPT ![j] = FALSE]
    /\ running' = running - 1
    /\ Go("R", j, "done")
    /\ UNCHANGED <<up, stops, closing, owed, mem, disk, wq, inp, out, pdf, tmr, abortc, aborted,
                   queue, next, keep, result>>

(*************************** spool, stop and recovery *********************)

WriteDone(j) ==
    /\ up /\ wq[j] # <<>>
    /\ \E i \in IF Bug = "unordered" THEN 1..Len(wq[j]) ELSE {1} :
         /\ disk' = [disk EXCEPT ![j] = wq[j][i].rec]
         /\ wq' = [wq EXCEPT ![j] = SubSeq(@, 1, i - 1) \o SubSeq(@, i + 1, Len(@))]
    /\ owed' = [owed EXCEPT ![j] = IF @ > 0 THEN @ - 1 ELSE 0]
    /\ UNCHANGED <<up, stops, closing, mem, inp, out, pdf, tmr, abortc, aborted, sealed,
                   queue, running, pc, next, keep, result, emitted>>

Halt ==
    /\ up' = FALSE /\ stops' = stops + 1 /\ closing' = "no"
    /\ owed' = [j \in Jobs |-> 0]
    /\ mem' = [j \in Jobs |-> None]
    /\ wq' = [j \in Jobs |-> <<>>]
    /\ tmr' = [j \in Jobs |-> FALSE] /\ abortc' = [j \in Jobs |-> FALSE]
    /\ aborted' = [j \in Jobs |-> FALSE] /\ sealed' = [j \in Jobs |-> FALSE]
    /\ queue' = <<>> /\ running' = 0
    /\ pc' = [a \in Actors, j \in Jobs |->
                IF a = "H" THEN (IF pc["H", j] = "new" THEN "new" ELSE "gone") ELSE "idle"]
    /\ next' = [a \in Actors, j \in Jobs |-> "idle"]
    /\ keep' = [a \in Actors, j \in Jobs |-> FALSE]
    /\ result' = [j \in Jobs |-> "none"]
    /\ UNCHANGED <<disk, inp, out, pdf, emitted>>

Crash == up /\ stops < MaxStops /\ Halt

Close ==
    /\ up /\ stops < MaxStops /\ closing = "no"
    /\ closing' = "closing"
    /\ owed' = [j \in Jobs |-> Len(wq[j])]
    /\ UNCHANGED <<up, stops, mem, disk, wq, inp, out, pdf, tmr, abortc, aborted, sealed,
                   queue, running, pc, next, keep, result, emitted>>

Closed ==
    /\ up /\ closing = "closing"
    /\ \A j \in Jobs : owed[j] = 0
    /\ Halt

(* `close()` resolves while a write it had to wait for is still running. *)
ClosedEarly ==
    /\ up /\ closing = "closing" /\ Bug = "unsettled"
    /\ \E j \in Jobs : owed[j] > 0
    /\ closing' = "early"
    /\ UNCHANGED <<up, stops, owed, mem, disk, wq, inp, out, pdf, tmr, abortc, aborted, sealed,
                   queue, running, pc, next, keep, result, emitted>>

Open(j) == disk[j].st \in {"pending", "processing"}
Adopt(j) == Open(j) /\ pdf[j] /\ Bug # "orphan"
Requeue(j) == Open(j) /\ ~Adopt(j) /\ disk[j].rcv /\ inp[j]
Tidy(j) == ~Open(j) /\ Bug # "untidy"

Recover ==
    /\ ~up /\ up' = TRUE
    /\ mem' = [j \in Jobs |->
                 CASE Adopt(j) -> [st |-> "completed", rcv |-> disk[j].rcv, inc |-> FALSE]
                   [] Requeue(j) -> [st |-> "pending", rcv |-> TRUE, inc |-> FALSE]
                   [] Open(j) -> [st |-> "aborted", rcv |-> disk[j].rcv, inc |-> FALSE]
                   [] OTHER -> [st |-> disk[j].st, rcv |-> disk[j].rcv, inc |-> FALSE]]
    /\ disk' = [j \in Jobs |-> Stored(mem'[j])]
    /\ inp' = [j \in Jobs |-> inp[j] /\ ~Tidy(j) /\ ~Adopt(j) /\ (Requeue(j) \/ ~Open(j))]
    /\ out' = [j \in Jobs |-> out[j] /\ ~Tidy(j) /\ ~Open(j)]
    /\ queue' = SelectSeq([i \in 1..N |-> i], Requeue)
    /\ UNCHANGED <<stops, closing, owed, wq, pdf, tmr, abortc, aborted, sealed, running, pc,
                   next, keep, result, emitted>>

Act(a, j) ==
    \/ FinSave(a, j) \/ FinDiscard(a, j)

Work ==
    \/ Pump
    \/ \E j \in Jobs :
         \/ SendEmpty(j) \/ Receive(j) \/ Received(j) \/ Started(j) \/ Expire(j)
         \/ RunSaved(j) \/ Convert(j) \/ Publish(j) \/ Discard(j) \/ Discarded(j) \/ Emit(j)
         \/ WriteDone(j)
         \/ \E a \in Actors : Act(a, j)
    \/ Closed \/ ClosedEarly \/ Recover

Clients ==
    \/ \E j \in Jobs : Create(j) \/ SendCheck(j) \/ Cancel(j)
    \/ Crash \/ Close

Next == Work \/ Clients

Spec == Init /\ [][Next]_vars /\ WF_vars(Work) /\ WF_vars(\E j \in Jobs : SendCheck(j))

(*************************** properties ***********************************)

Busy(j) ==
    \/ wq[j] # <<>>
    \/ \E a \in Actors : pc[a, j] \notin Rest
    \/ \E i \in 1..Len(queue) : queue[i] = j
    \/ tmr[j]

AtRest(j) == up /\ ~Busy(j)

(* A published PDF belongs to a completed job. *)
PdfOnlyCompleted == \A j \in Jobs : AtRest(j) /\ pdf[j] => disk[j].st = "completed"

(* A completed job has its PDF. *)
CompletedHasPdf == \A j \in Jobs : disk[j].st = "completed" => pdf[j]

(* A finished job keeps no private file. *)
NoLeftovers == \A j \in Jobs : AtRest(j) /\ Final(j) => ~inp[j] /\ ~out[j]

(* At rest, the stored record is the record in memory. *)
Agree == \A j \in Jobs : AtRest(j) => disk[j] = Stored(mem[j])

(* At rest, no job is left between its states. *)
Settled == \A j \in Jobs : AtRest(j) => mem[j].st \in {"none"} \cup Terminal

(* `job:completed` is emitted at most once per job. *)
OnceOnly == \A j \in Jobs : emitted[j] <= 1

(* close() resolves only after the writes that started before it. *)
CloseWaits == closing # "early"

(* A stored final state never changes. *)
FinalStays == [][\A j \in Jobs : disk[j].st \in Terminal => disk'[j].st = disk[j].st]_vars

(* Every stored job reaches a final state. *)
Ends == \A j \in Jobs : disk[j].st # "none" ~> disk[j].st \in Terminal
=============================================================================
