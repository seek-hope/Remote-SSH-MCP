---- MODULE Jobs ----
\* Safety contract of the remote worker: bounded retained logs, explicit
\* overflow termination, cleanup only after the reader consumed the log, and
\* age-based retention that can remove only finished jobs after aging.
EXTENDS Naturals, TLC

CONSTANTS MaxBytes, SafeCleanup

VARIABLES
  exists, running, exitRecorded, killed, overflow, outLen, readPos, aged

vars == <<exists, running, exitRecorded, killed, overflow, outLen, readPos, aged>>

Init ==
  /\ exists = FALSE
  /\ running = FALSE /\ exitRecorded = FALSE /\ killed = FALSE
  /\ overflow = FALSE /\ outLen = 0 /\ readPos = 0 /\ aged = FALSE

Start ==
  /\ ~exists
  /\ exists' = TRUE /\ running' = TRUE
  /\ exitRecorded' = FALSE /\ killed' = FALSE
  /\ overflow' = FALSE /\ outLen' = 0 /\ readPos' = 0 /\ aged' = FALSE

Emit ==
  /\ exists /\ running /\ ~overflow /\ outLen < MaxBytes
  /\ outLen' = outLen + 1
  /\ UNCHANGED <<exists, running, exitRecorded, killed, overflow, readPos, aged>>

\* The next excess byte is discarded and atomically triggers termination.
Overflow ==
  /\ exists /\ running /\ ~overflow /\ outLen = MaxBytes
  /\ overflow' = TRUE /\ killed' = TRUE /\ running' = FALSE
  /\ UNCHANGED <<exists, exitRecorded, outLen, readPos, aged>>

Finish ==
  /\ exists /\ running /\ ~overflow
  /\ running' = FALSE /\ exitRecorded' = TRUE
  /\ UNCHANGED <<exists, killed, overflow, outLen, readPos, aged>>

CrashWorker ==
  /\ exists /\ running
  /\ running' = FALSE
  /\ UNCHANGED <<exists, exitRecorded, killed, overflow, outLen, readPos, aged>>

Kill ==
  /\ exists /\ running
  /\ killed' = TRUE /\ running' = FALSE
  /\ UNCHANGED <<exists, exitRecorded, overflow, outLen, readPos, aged>>

RecordExit ==
  /\ exists /\ ~running /\ ~exitRecorded
  /\ exitRecorded' = TRUE
  /\ UNCHANGED <<exists, running, killed, overflow, outLen, readPos, aged>>

Read ==
  /\ exists
  /\ readPos' = (IF readPos + 1 > outLen THEN outLen ELSE readPos + 1)
  /\ UNCHANGED <<exists, running, exitRecorded, killed, overflow, outLen, aged>>

\* Nondeterministic passage of the configured retention period.
Age ==
  /\ exists /\ ~aged
  /\ aged' = TRUE
  /\ UNCHANGED <<exists, running, exitRecorded, killed, overflow, outLen, readPos>>

Cleanup ==
  /\ exists
  /\ (SafeCleanup = TRUE => (~running /\ readPos = outLen))
  /\ exists' = FALSE
  /\ UNCHANGED <<running, exitRecorded, killed, overflow, outLen, readPos, aged>>

\* Retention may reclaim an aged job only after it stopped running. It does not
\* require the reader to have consumed the log; this is the documented policy
\* the model exposes instead of hiding it inside an implicit timer.
ReapExpired ==
  /\ exists /\ ~running /\ aged
  /\ exists' = FALSE
  /\ UNCHANGED <<running, exitRecorded, killed, overflow, outLen, readPos, aged>>

Next == Start \/ Emit \/ Overflow \/ Finish \/ CrashWorker \/ Kill \/ RecordExit \/ Read \/ Age \/ Cleanup \/ ReapExpired

Spec == Init /\ [][Next]_vars

Status ==
  IF ~exists THEN "gone"
  ELSE IF running THEN "running"
  ELSE IF killed THEN "killed"
  ELSE IF exitRecorded THEN "completed"
  ELSE "lost"

TypeOK ==
  /\ exists \in BOOLEAN
  /\ running \in BOOLEAN
  /\ exitRecorded \in BOOLEAN
  /\ killed \in BOOLEAN
  /\ overflow \in BOOLEAN
  /\ outLen \in 0..MaxBytes
  /\ readPos \in 0..MaxBytes
  /\ aged \in BOOLEAN

NoCleanupWhileRunning == ~exists => ~running
\* Readable output is preserved unless the job was both finished and passed
\* the configured retention age. Running jobs can never be aged out.
NoUnreadOutputLost == ~exists => (readPos = outLen \/ aged)
OutputBounded == outLen <= MaxBytes
OverflowStops == overflow => killed
NoSuccessfulOverflow == overflow => Status # "completed"
StatusConsistent ==
  /\ (Status = "killed") => killed
  /\ (Status = "completed") => exitRecorded
  /\ (Status = "running") => running

====
