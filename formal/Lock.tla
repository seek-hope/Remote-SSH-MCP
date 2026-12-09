---- MODULE Lock ----
\* Formal model of the cross-process target-store lock in src/lock.js, AFTER
\* the rename-publish fix (see LockHuskRace.tla for the pre-fix protocol that
\* TLC refutes).
\*
\* Acquisition now builds the lock in a PRIVATE staging directory and only then
\* publishes it with an atomic rename. The canonical `<store>.lock` path
\* therefore only ever appears with a complete owner record, so there is no
\* window in which a stalled creator can write its record into a successor's
\* directory. Recovery still runs under the `<store>.lock.recover` gate, and a
\* directory whose owner pid is alive is never recovered.
\*
\* The gate is acquired with the same staging+rename publish as the lock, so
\* the model includes its move-aside and publish steps explicitly.
\*
\* Legacy artifacts are modelled as environment injections: an ownerless husk
\* may appear only where the canonical path is absent. This keeps the husk
\* replacement/recovery actions reachable, and the checked property is that a
\* husk never carries an owner record (the protocol itself never publishes a
\* husk; only the environment creates one).

EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Procs

NoOne == "no-one"

States == {"start", "pre", "confirm", "hold",
           "release", "done", "judge", "wait", "recover", "inGate", "crashed"}

VARIABLES
  pc, alive,                                                \* per process
  lockPresent, lockHusk, lockOwner, lockAged,               \* <store>.lock
  gatePresent, gateHusk, gateOwner, gateAged                \* <store>.lock.recover

vars == <<pc, alive, lockPresent, lockHusk, lockOwner, lockAged,
          gatePresent, gateHusk, gateOwner, gateAged>>

GateLive ==
  IF ~gatePresent THEN FALSE
  ELSE IF ~gateHusk THEN alive[gateOwner]
  ELSE ~gateAged

JudgeLock ==
  IF ~lockPresent THEN "gone"
  ELSE IF ~lockHusk THEN (IF alive[lockOwner] THEN "held" ELSE "stale")
  ELSE (IF lockAged THEN "stale" ELSE "held")

HeldProcs == {p \in Procs : pc[p] = "hold"}

Init ==
  /\ pc = [p \in Procs |-> "start"]
  /\ alive = [p \in Procs |-> TRUE]
  /\ lockPresent = FALSE /\ lockHusk = FALSE /\ lockOwner = NoOne /\ lockAged = FALSE
  /\ gatePresent = FALSE /\ gateHusk = FALSE /\ gateOwner = NoOne /\ gateAged = FALSE

\* ------------------------------ environment ------------------------------

Crash(p) ==
  /\ alive[p] /\ pc[p] \notin {"done", "crashed"}
  /\ alive' = [alive EXCEPT ![p] = FALSE]
  /\ pc' = [pc EXCEPT ![p] = "crashed"]
  /\ UNCHANGED <<lockPresent, lockHusk, lockOwner, lockAged,
                 gatePresent, gateHusk, gateOwner, gateAged>>

AgeLock ==
  /\ lockPresent /\ lockHusk /\ ~lockAged
  /\ lockAged' = TRUE
  /\ UNCHANGED <<pc, alive, lockPresent, lockHusk, lockOwner,
                 gatePresent, gateHusk, gateOwner, gateAged>>

AgeGate ==
  /\ gatePresent /\ gateHusk /\ ~gateAged
  /\ gateAged' = TRUE
  /\ UNCHANGED <<pc, alive, lockPresent, lockHusk, lockOwner, lockAged,
                 gatePresent, gateHusk, gateOwner>>

\* A abandoned artifact: an ownerless husk at a path that is currently
\* absent. It cannot overwrite a live lock/gate.
CreateLockHusk ==
  /\ ~lockPresent
  /\ lockPresent' = TRUE /\ lockHusk' = TRUE /\ lockOwner' = NoOne /\ lockAged' = FALSE
  /\ UNCHANGED <<pc, alive, gatePresent, gateHusk, gateOwner, gateAged>>

CreateGateHusk ==
  /\ ~gatePresent
  /\ gatePresent' = TRUE /\ gateHusk' = TRUE /\ gateOwner' = NoOne /\ gateAged' = FALSE
  /\ UNCHANGED <<pc, alive, lockPresent, lockHusk, lockOwner, lockAged>>

\* --------------------------- acquisition ---------------------------------

Begin(p) ==
  /\ pc[p] = "start" /\ alive[p]
  /\ pc' = [pc EXCEPT ![p] = "pre"]
  /\ UNCHANGED <<alive, lockPresent, lockHusk, lockOwner, lockAged,
                 gatePresent, gateHusk, gateOwner, gateAged>>

\* rename(staging, lockPath) with an absent target: atomic, exclusive,
\* owner record already present in the staging directory.
PublishAbsent(p) ==
  /\ pc[p] = "pre" /\ alive[p] /\ ~GateLive /\ ~lockPresent
  /\ lockPresent' = TRUE /\ lockHusk' = FALSE /\ lockOwner' = p /\ lockAged' = FALSE
  /\ pc' = [pc EXCEPT ![p] = "confirm"]
  /\ UNCHANGED <<alive, gatePresent, gateHusk, gateOwner, gateAged>>

\* An abandoned empty husk (only abandoned artifacts have no owner record) is
\* replaced by the rename once it is past the grace period.
PublishStaleHusk(p) ==
  /\ pc[p] = "pre" /\ alive[p] /\ ~GateLive
  /\ lockPresent /\ lockHusk /\ lockAged
  /\ lockPresent' = TRUE /\ lockHusk' = FALSE /\ lockOwner' = p /\ lockAged' = FALSE
  /\ pc' = [pc EXCEPT ![p] = "confirm"]
  /\ UNCHANGED <<alive, gatePresent, gateHusk, gateOwner, gateAged>>

\* rename fails against a non-empty lock: go judge it.
ContendOwned(p) ==
  /\ pc[p] = "pre" /\ alive[p] /\ ~GateLive
  /\ lockPresent /\ ~lockHusk
  /\ pc' = [pc EXCEPT ![p] = "judge"]
  /\ UNCHANGED <<alive, lockPresent, lockHusk, lockOwner, lockAged,
                 gatePresent, gateHusk, gateOwner, gateAged>>

\* A young ownerless husk is protected by the grace period: retry later.
SkipHeldHusk(p) ==
  /\ pc[p] = "pre" /\ alive[p] /\ ~GateLive
  /\ lockPresent /\ lockHusk /\ ~lockAged
  /\ UNCHANGED vars

\* Re-read the owner record: proceed only when our own token is on disk.
Confirm(p) ==
  /\ pc[p] = "confirm" /\ alive[p]
  /\ lockPresent /\ ~lockHusk /\ lockOwner = p /\ ~GateLive
  /\ pc' = [pc EXCEPT ![p] = "hold"]
  /\ UNCHANGED <<alive, lockPresent, lockHusk, lockOwner, lockAged,
                 gatePresent, gateHusk, gateOwner, gateAged>>

ConfirmMismatch(p) ==
  /\ pc[p] = "confirm" /\ alive[p]
  /\ (~lockPresent \/ lockHusk \/ lockOwner # p)
  /\ pc' = [pc EXCEPT ![p] = "pre"]
  /\ UNCHANGED <<alive, lockPresent, lockHusk, lockOwner, lockAged,
                 gatePresent, gateHusk, gateOwner, gateAged>>

ConfirmWait(p) ==
  /\ pc[p] = "confirm" /\ alive[p] /\ GateLive
  /\ UNCHANGED vars

\* --------------------------- release --------------------------------------

ReleaseStart(p) ==
  /\ pc[p] = "hold" /\ alive[p]
  /\ pc' = [pc EXCEPT ![p] = "release"]
  /\ UNCHANGED <<alive, lockPresent, lockHusk, lockOwner, lockAged,
                 gatePresent, gateHusk, gateOwner, gateAged>>

Release(p) ==
  /\ pc[p] = "release" /\ alive[p]
  /\ lockPresent /\ ~lockHusk /\ lockOwner = p
  /\ lockPresent' = FALSE /\ lockHusk' = FALSE /\ lockOwner' = NoOne /\ lockAged' = FALSE
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<alive, gatePresent, gateHusk, gateOwner, gateAged>>

\* --------------------------- contention / recovery ------------------------

JudgeStep(p) ==
  /\ pc[p] = "judge" /\ alive[p]
  /\ pc' = [pc EXCEPT ![p] = CASE JudgeLock = "gone" -> "pre"
                                  [] JudgeLock = "held" -> "wait"
                                  [] OTHER -> "recover"]
  /\ UNCHANGED <<alive, lockPresent, lockHusk, lockOwner, lockAged,
                 gatePresent, gateHusk, gateOwner, gateAged>>

WaitStep(p) ==
  /\ pc[p] = "wait" /\ alive[p]
  /\ pc' = [pc EXCEPT ![p] = "pre"]
  /\ UNCHANGED <<alive, lockPresent, lockHusk, lockOwner, lockAged,
                 gatePresent, gateHusk, gateOwner, gateAged>>

\* Publish the gate into an absent canonical path (atomic rename).
GatePublish(p) ==
  /\ pc[p] = "recover" /\ alive[p] /\ ~gatePresent
  /\ gatePresent' = TRUE /\ gateHusk' = FALSE /\ gateOwner' = p /\ gateAged' = FALSE
  /\ pc' = [pc EXCEPT ![p] = "inGate"]
  /\ UNCHANGED <<alive, lockPresent, lockHusk, lockOwner, lockAged>>

\* Replace an aged ownerless gate husk (abandoned artifact) with our gate.
GateReplaceHusk(p) ==
  /\ pc[p] = "recover" /\ alive[p]
  /\ gatePresent /\ gateHusk /\ gateAged
  /\ gatePresent' = TRUE /\ gateHusk' = FALSE /\ gateOwner' = p /\ gateAged' = FALSE
  /\ pc' = [pc EXCEPT ![p] = "inGate"]
  /\ UNCHANGED <<alive, lockPresent, lockHusk, lockOwner, lockAged>>

\* A live gate (including a young ownerless husk) blocks us: back off.
GateBackoff(p) ==
  /\ pc[p] = "recover" /\ alive[p] /\ GateLive
  /\ pc' = [pc EXCEPT ![p] = "wait"]
  /\ UNCHANGED <<alive, lockPresent, lockHusk, lockOwner, lockAged,
                 gatePresent, gateHusk, gateOwner, gateAged>>

\* Move a dead non-empty gate aside so the next publish can succeed.
GateMoveAside(p) ==
  /\ pc[p] = "recover" /\ alive[p]
  /\ gatePresent /\ ~gateHusk /\ ~GateLive
  /\ gatePresent' = FALSE /\ gateHusk' = FALSE /\ gateOwner' = NoOne /\ gateAged' = FALSE
  /\ UNCHANGED <<pc, alive, lockPresent, lockHusk, lockOwner, lockAged>>

InGate(p) ==
  /\ pc[p] = "inGate" /\ alive[p] /\ gateOwner = p
  /\ IF JudgeLock = "stale"
       THEN lockPresent' = FALSE /\ lockHusk' = FALSE /\ lockOwner' = NoOne /\ lockAged' = FALSE
       ELSE UNCHANGED <<lockPresent, lockHusk, lockOwner, lockAged>>
  /\ gatePresent' = FALSE /\ gateHusk' = FALSE /\ gateOwner' = NoOne /\ gateAged' = FALSE
  /\ pc' = [pc EXCEPT ![p] = "pre"]
  /\ UNCHANGED <<alive>>

Next ==
  \/ \E p \in Procs: Crash(p)
  \/ AgeLock
  \/ AgeGate
  \/ CreateLockHusk
  \/ CreateGateHusk
  \/ \E p \in Procs:
       \/ Begin(p)
       \/ PublishAbsent(p) \/ PublishStaleHusk(p) \/ ContendOwned(p) \/ SkipHeldHusk(p)
       \/ Confirm(p) \/ ConfirmMismatch(p) \/ ConfirmWait(p)
       \/ ReleaseStart(p) \/ Release(p)
       \/ JudgeStep(p) \/ WaitStep(p)
       \/ GatePublish(p) \/ GateReplaceHusk(p) \/ GateBackoff(p) \/ GateMoveAside(p)
       \/ InGate(p)

Spec == Init /\ [][Next]_vars

\* --------------------------- properties -----------------------------------

TypeOK ==
  /\ pc \in [Procs -> States]
  /\ alive \in [Procs -> BOOLEAN]
  /\ lockPresent \in BOOLEAN
  /\ lockHusk \in BOOLEAN
  /\ lockOwner \in Procs \cup {NoOne}
  /\ lockAged \in BOOLEAN
  /\ gatePresent \in BOOLEAN
  /\ gateHusk \in BOOLEAN
  /\ gateOwner \in Procs \cup {NoOne}
  /\ gateAged \in BOOLEAN
  /\ (lockPresent /\ lockOwner # NoOne) => (lockHusk = FALSE)

\* SAFETY: at most one process is ever inside the critical section.
MutualExclusion == Cardinality(HeldProcs) <= 1

\* SAFETY: at most one process holds the recovery gate.
GateExclusion == Cardinality({p \in Procs : pc[p] = "inGate"}) <= 1

\* The fix's key structural property: a husk (only ever a abandoned artifact,
\* injected by the environment) never carries an owner record. The protocol
\* never publishes a husk, because a lock is only published once its owner
\* record is already inside the staging directory.
NoOwnedHusk ==
  /\ (lockPresent /\ lockHusk) => lockOwner = NoOne
  /\ (gatePresent /\ gateHusk) => gateOwner = NoOne

\* Negative reachability check (LockNoHusk.cfg): the environment can actually
\* introduce a husk, so NoOwnedHusk is not vacuously true.
NoHuskEver == ~(lockHusk \/ gateHusk)

=============================================================================
