# KeyNest AI — Publication State Design (revision 3)

Status: design for approval. Nothing here is implemented. V4, publication, UI, and any protocol change wait for approval.

Scope: publishing records written before the outbox existed (V1-era data), each only after the user confirms, with the server as the authority on whether it already holds a record ID.

## 1. Decisions carried in

- A dedicated V4 store, `recordLineage`, holds durable per-record lineage. The checkpoint holds no candidate list.
- Publication is never automatic. Renumbering to version 1 is the mechanism (approved Option 1). The AAD excludes the version, so renumbering changes metadata only.
- Verification uses a complete retained-history scan. A 410 history gap prevents publication.
- Verification is bounded by configurable page, record, and elapsed-time limits. Reaching a limit leaves it incomplete and resumable.
- The epoch audit summary holds counts and status only. It contains no record IDs, ciphertext, or titles.
- Conflicts from cancelled or partial epochs must be resolved before affected records can be confirmed again.
- Operation identity stays as it is (Option C). A separate protocol review compares A, B, and C.

## 2. Facts that constrain the design

- Pull is not snapshot-consistent across pages. The server reads `snapshot_seq` on every request (`vaults.py`, around line 1004). A scan is therefore a sequence-ordered log walk, not a frozen view. Its completeness has to be stated relative to a sequence number, `S`, that the final page establishes.
- `end_of_stream` requires the last change of the final page to equal that request's snapshot. So a scan that reports `end_of_stream` proves that every change with sequence at most `S` was seen, provided it started from sequence zero and no page was skipped.
- The existing apply path overwrites a local record when a remote version is higher (`indexedDbRepository.ts`, the `apply` branch). Without a rule, verification could overwrite a local V1-era copy. Section 6 adds that rule.
- Acknowledgement deletes the outbox row, so outbox state cannot prove a record was never synced. Lineage is the only durable record of origin.

## 3. Lineage store

Store `recordLineage`, keyPath `['vaultId', 'recordId']`.

Value:

```
{
  vaultId, recordId,
  state: 'native' | 'unverified' | 'candidate' | 'remoteKnown' | 'remoteKnownDiverged'
       | 'publishing' | 'publishBlocked' | 'published',
  epoch: number | null,             // owning publication epoch for publishing, publishBlocked, published
  originalVersion: number | null,   // local version before renumbering
  publishedVersion: number | null,  // 1 once renumbered for publication
  verifiedPass: number | null,      // pass that set 'candidate' or the remote-evidence state
  remoteEvidenceSeq: number | null, // sequence of the first remote change seen for this ID
  remoteVersion: number | null,     // version the server reported in that change
  updatedAt: number
}
```

Indexes:
- `byVaultState` on `['vaultId', 'state']`. This is how the candidate set, blocked rows, and verification work are found.

Values contain no ciphertext, names, or secrets.

### Allowed transitions

| From | To | Trigger | Same transaction as |
| --- | --- | --- | --- |
| (none) | `native` | Create through the CAS path | Record write and enqueue |
| (none) | `native` | V3→V4 backfill: record with an outbox row, or tombstoned | V4 upgrade |
| (none) | `unverified` | V3→V4 backfill: live record with no outbox row and no tombstone | V4 upgrade |
| `unverified`, `candidate` | `remoteKnown` | Remote change for the ID, and no local live record or tombstone | Applying that page |
| `unverified`, `candidate` | `remoteKnownDiverged` | Remote change for the ID, and a local live record or tombstone exists | Applying that page (nothing applied) |
| `unverified` | `candidate` | Verification pass completes with no evidence for the ID | Pass completion |
| `candidate` | `publishing` | Confirmation | Confirmation |
| `publishing` | `published` | Baseline operation acknowledged | Acknowledgement |
| `publishing` | `publishBlocked` | Baseline operation rejected (collision) or failed | Outcome application |
| `publishing` | `candidate` | Cancellation of a never-attempted baseline | Cancellation |
| `publishBlocked` | `published` | Resolution: keep local | Resolution |
| `publishBlocked` | `remoteKnown` | Resolution: keep remote | Resolution |
| `publishBlocked` | `remoteKnown` | Resolution: keep both (the original ID mirrors the server, and the local copy is created under a new ID) | Resolution |
| `remoteKnownDiverged` | `native` | Resolution: keep local (sent as an update to the server's version) | Resolution |
| `remoteKnownDiverged` | `remoteKnown` | Resolution: keep remote | Resolution |

Terminal for publication: `native`, `published`, `remoteKnown`. A record in these states is never a candidate.

## 4. Verification pass

### 4.1 What "complete" means

A verification pass is a sequence scan from zero. It is complete only when all of these hold:

1. It started with no cursor (sequence zero).
2. Every page was applied in order, without a reset.
3. The final page reported `end_of_stream`, so its last change equals that request's snapshot `S`.

The pass records `endSeq = S`. Candidates are granted relative to `S`. Changes after `S` are not covered by this pass. Section 6 covers how they are handled.

### 4.2 Stored pass state

The `syncState` checkpoint gains one optional field, `verification`, holding a small object: `{ passId, status, cursor, lastSeq, endSeq, pages, changesExamined, startedAt, lastCompletedPassId }`. Its `status` is `running`, `incomplete`, `complete`, or `aborted`. The field has no list of IDs.

### 4.3 Distinguishing a partial scan from a complete one

- A limit (pages, changes examined, or elapsed time, all configurable) stops the pass with `incomplete`. The cursor and counters are stored, and the pass resumes from the stored cursor on the next run. Resumption is valid only while the server still serves that cursor.
- A 410 or a 409 "cursor ahead" response does not reset the pass silently. The pass becomes `aborted`. The next run starts a new pass from zero. This differs from the normal sync path, which resets the cursor and continues. Verification must not reuse that behaviour.
- A `payload-invalid` page aborts the pass.
- A 401 pauses the pass with its stored cursor. Re-authentication resumes it.
- Only one pass per vault can be `running` or `incomplete`. Normal pulls and pushes for the vault are paused while such a pass exists. This keeps every page in one ordered sequence, so no normal pull can interleave with the scan.

### 4.4 Evidence is monotonic

A remote change for a record ID shows that the server has held that ID. The fact stays true even if a later pass aborts. So `remoteKnown` and `remoteKnownDiverged` are recorded as soon as the evidence is seen, and they are never reverted. Only `candidate` depends on a complete pass.

### 4.5 Concurrent remote changes during the scan

Remote changes made while the scan runs have sequence numbers above the pages already read. They appear in later pages, so they are covered if they are at or below the final `S`. A change above `S` is outside this pass, and its record ID is not a candidate for this pass. Two rules cover that case:

- Confirmation requires `candidate.verifiedPass` to equal the vault's `lastCompletedPassId`, and it requires that no pass is `running` or `incomplete`. The confirmation shows `endSeq` to the user.
- If the server does hold a candidate's ID at confirmation time, the baseline create returns a collision. That is stored as a conflict, nothing is overwritten, and the record moves to `publishBlocked` (section 7).

## 5. Limits and resumption

Configurable per vault or globally: `maxPagesPerRun`, `maxChangesPerRun`, `maxElapsedMsPerRun`. Defaults are chosen at implementation and are not part of this approval.

Each run takes a monotonic start time. A run stops after the first limit is reached, persists the stored state, and returns `incomplete`. The coordinator then reports the reason. The next run resumes. Total pass duration is unbounded, but each run is bounded, so a large vault completes over several runs.

## 6. Local edits and deletes, and remote changes to unverified records

### 6.1 Writes to non-native records do not enqueue

When a record's lineage is `unverified` or `candidate`, a local CAS write updates the record and does not enqueue an operation. The lineage row is read in the same transaction. The consequence is deliberate: an enqueued update would base a server version the server may not hold, and the chain would be held forever.

- A `candidate` edited locally keeps its state. Its version changes, so the confirmation snapshot no longer matches and the user must confirm again.
- An `unverified` record edited locally keeps its state. If the pass later finds no evidence, it becomes `candidate` with the edited content. If evidence appears, it becomes `remoteKnownDiverged`.
- A local delete of an `unverified` or `candidate` record writes a tombstone and does not enqueue. Tombstoned IDs are never candidates. If evidence appears later, the record becomes `remoteKnownDiverged` because the local tombstone conflicts with the server's copy.

### 6.2 Remote changes never overwrite a non-native record

In the page-apply transaction, a remote change for an ID whose lineage is `unverified` or `candidate` is never applied to the local record. Instead:

- With no local live record or tombstone: the lineage becomes `remoteKnown` and the remote version is stored.
- Otherwise: the lineage becomes `remoteKnownDiverged`, a conflict is stored with both sides, and the local record is left unchanged.

This rule applies to every pull, not only verification. It removes the current overwrite path for V1-era data. A remote change for a `native` record follows the existing rules.

### 6.3 Publishing records

A `publishing` record already has a baseline operation in the outbox. Local edits to it enqueue normally as a chain from version 2. The baseline operation keeps its content, and head-of-record ordering holds. Deleting a `publishing` record is refused until its epoch resolves.

## 7. Atomic transactions

Each row names the stores it touches. All writes inside one transaction commit or none do.

| Operation | Stores in one readwrite transaction |
| --- | --- |
| V3→V4 upgrade | Versionchange: creates `recordLineage`, reads records, outbox, and tombstones, writes lineage only |
| CAS create or update | `records`, `syncOutbox`, `tombstones`, `recordLineage` (read; write `native` on create) |
| Local delete | `records`, `tombstones`, `syncOutbox`, `recordLineage` (read) |
| Verification page apply | `records`, `tombstones`, `syncOutbox`, `conflictRecords`, `syncState`, `recordLineage` |
| Verification completion | `syncState`, `recordLineage` |
| Confirmation | `syncState`, `recordLineage`, `records`, `syncOutbox`, `tombstones`, `conflictRecords` (read) |
| Outcome application (acknowledge, reject, fail) | `syncOutbox`, `conflictRecords`, `recordLineage`, `syncState` |
| Cancellation | `syncState`, `recordLineage`, `records`, `syncOutbox` |
| Resolution | `records`, `syncOutbox`, `conflictRecords`, `recordLineage`, `syncState` |

Confirmation in detail:

1. Read `publication`. Refuse unless the state is `idle` or `cancelled`. Refuse if any pass is `running` or `incomplete`.
2. Read the `candidate` rows for the vault through `byVaultState`.
3. Compare them with the confirmed set (record ID and version). Any difference aborts with "changed since confirmation".
4. For each candidate, check that it is live, has no outbox row, has no tombstone, and has no unresolved conflict row. Any failure aborts.
5. Check `verifiedPass` equals `lastCompletedPassId`.
6. For each candidate: write the record at version 1; set its lineage to `publishing` with the new epoch, `originalVersion`, and `publishedVersion = 1`; `add` the baseline outbox row with `origin: 'publication'` and `publicationEpoch`.
7. Set `publication` to `publishing` with the epoch and timestamps.

Confirmation writes nothing to the server. Sending happens later, under the vault lock.

## 8. Cancellation, partial publication, and resolution

### 8.1 Cancellation

Cancellation applies only while `publication.state` is `publishing`. It is one transaction. For each `publishing` row of the current epoch:

- If the baseline operation has never been attempted (pending, attempt count zero), and the record is still at `publishedVersion` with no later operation: remove the operation, restore the record to `originalVersion` (compare-and-set first), and set lineage to `candidate`. The record is confirmable again.
- If the record has a later operation, or its version changed: leave the row `publishing` and report it. The user must complete or resolve it.
- If the baseline has been attempted: leave it. It completes, and its acknowledgement sets `published`.

Cancellation does not touch `publishBlocked` rows. The epoch moves to `cancelling` until its blocked rows are resolved, then to `cancelled`.

### 8.2 Partial publication

An epoch is complete when no `publishing` row remains. Its final status is one of:

- `complete`: every row is `published`.
- `awaitingResolution`: at least one row is `publishBlocked`. Its affected records cannot be confirmed again.
- `cancelled`: cancelled with no blocked rows.

Acknowledgement recomputes this in the same transaction as the last outcome. Nothing relies on a stored field alone.

### 8.3 Conflict resolution and state

- A collision on a baseline create moves the row to `publishBlocked` and stores a conflict with both sides. Keep local, keep remote, and keep both are the three resolutions. Each one is listed in the transition table and is applied in one transaction.
- Before re-confirming a record, its unresolved conflicts must be zero (section 7, step 4). A cancelled epoch's conflicts therefore block re-confirmation for those records only. Other records from the same epoch are unaffected.
- Resolution UI and its exact user flow are a later milestone. This design fixes only the state effects.

### 8.4 Epoch audit summary

Stored in `syncState.publication.audit`: a bounded list of the last 5 epochs, each holding exactly `{ epochId, startedAt, endedAt, status, totalCandidates, publishedCount, conflictCount }`, where `status` is `complete`, `awaitingResolution`, or `cancelled`. These are counts and status only. No record IDs, ciphertext, or titles are stored. Deleting an old summary never touches lineage. (Approved set, revision 4.)

## 9. Crash recovery

- Every state change is transactional. A crash leaves the last committed state.
- A `running` or `incomplete` verification pass resumes from its stored cursor. Its evidence rows are already committed, so a crash loses no evidence and never creates a candidate that was not granted by a complete pass.
- After confirmation, baseline operations are ordinary outbox rows. The coordinator recovers in-flight rows under the vault lock, then resumes. Sending resumes with no publication-specific step.
- Completion is recomputed inside the transaction that applies the last outcome.

## 9.1 Blocked or interrupted V3→V4 upgrade

- Blocked: the same handling as V3. The open rejects with `VaultUpgradeBlockedError`, nothing is written, and when the other connection closes the upgrade runs once. Its connection is closed if no caller is waiting for it.
- Interrupted (throw during backfill or store creation): the versionchange transaction aborts and the database stays at version 3. Tests must confirm that no `recordLineage` store exists and that every V3 row is unchanged.
- A V3 database with a running verification pass cannot exist, because passes need V4 code. The upgrade therefore starts from no pass state.
- Forward-only: a V3-only build refuses a V4 database. There is no downgrade path.

## 10. Migration

Steps, all in the single versionchange transaction used by the V2→V3 upgrade:

1. Create `recordLineage` with keyPath `['vaultId', 'recordId']` and the `byVaultState` index.
2. Backfill from records, outbox rows, and tombstones using the classification in section 3.
3. Leave `records`, `tombstones`, `syncOutbox`, `conflictRecords`, `quarantinedOutbox`, `vaultMetadata`, and the checkpoint unchanged.
4. Set `DB_VERSION` to 4.

Unshipped context: V3 has not shipped, HEAD is schema version 1, and no app path calls `syncVault`. The design does not depend on that.

## 11. Test plan

Migration (V3 data intact, ambiguous records unverified):
1. A V3 fixture with native, pending, held, rejected, failed, conflict, tombstone, and quarantined data. After V4, every row is byte-identical except the new store.
2. Backfill classes: outbox-bearing → `native`; tombstoned → `native`; live with no outbox and no tombstone → `unverified`. No record is `candidate` or `remoteKnown` after migration.
3. Direct V1→V4 upgrade creates the store and classifies every record.
4. Interrupted migration: an injected throw during backfill. The database stays at version 3, `recordLineage` does not exist, and every row is unchanged.
5. Blocked upgrade: an older connection stays open. The open rejects, nothing is written, and the upgrade completes once the connection closes.
6. Reopen after V4 performs no writes.

Verification (completeness and bounds):
7. A full scan with no evidence marks every `unverified` row `candidate` and records `endSeq`.
8. Evidence on a page marks the row `remoteKnown` (no local record) or `remoteKnownDiverged` (local record or tombstone). Nothing local is overwritten.
9. A 410 mid-scan aborts the pass. Evidence already seen remains. No row becomes `candidate`.
10. A limit (pages, changes, elapsed time) stops with `incomplete`. The next run resumes from the stored cursor and reaches the same classification as an unbounded run.
11. A cursor reset is never silent: it aborts the pass, and a new pass starts from zero.
12. A remote change above `S` during the scan is not a candidate basis, and confirmation refuses the pass until a new pass completes.
13. Normal pull and push are paused while a pass is `running` or `incomplete`.

Local edits and deletes:
14. Editing a `candidate` changes its version and does not enqueue. Confirmation then refuses with "changed since confirmation".
15. Editing an `unverified` record does not enqueue, and its content is kept through the verification pass.
16. Deleting an `unverified` record writes a tombstone and does not enqueue. Evidence later yields `remoteKnownDiverged`.
17. Creating a record writes `native` and enqueues, as before.

Confirmation, cancellation, and resolution:
18. Confirmation publishes every candidate once. A second confirm is refused.
19. Two concurrent confirms: exactly one succeeds.
20. An injected failure after step 6 rolls back every renumbering, enqueue, and lineage write.
21. Tombstoned, outbox-bearing, `remoteKnown`, and `remoteKnownDiverged` records are never candidates.
22. Cancel before send restores versions and returns lineage to `candidate`.
23. Cancel after a record was edited refuses that record and keeps it `publishing`.
24. Cancel after partial send: attempted operations complete, and their acknowledgement sets `published`.
25. A baseline collision sets `publishBlocked`, stores a conflict with both sides, and nothing is overwritten.
26. Re-confirmation of a record with an unresolved conflict is refused. After resolution, it is allowed.
27. Each resolution (keep local, keep remote, keep both) produces the lineage state in section 3, in one transaction.
28. The audit summary contains counts and status only. A test checks that no record ID or ciphertext appears in it.

Recovery and concurrency:
29. Restart between confirmation and first send: rows survive reopen and are sent once, under the same IDs.
30. Lost response on a baseline create: acknowledged once through the existing echo path.
31. Restart during a pass: the pass resumes from its stored cursor.
32. A stale epoch from another tab is refused.
33. Re-creating a deleted record ID does not revive a candidate.

Regression:
34. Every checkpoint writer preserves `publication`, `verification`, and `pullRetryAt`.
35. The existing sync, storage, and live API suites stay green.

## 12. Items for approval

1. Approve revision 3 as the design, including the lineage states and transitions in section 3.
2. Approve the remote-change rule in section 6.2, which stops the apply path from overwriting non-native records. It changes normal sync behaviour for V1-era data.
3. Approve pausing normal sync and push while a pass is incomplete. It is the price of a single ordered scan.
4. Approve the default limits to be chosen at implementation, and confirm that a large vault may take several runs.
5. Approve the audit summary format in section 8.4.
6. Confirm that local writes to `unverified` and `candidate` records do not enqueue (section 6.1).

## 13. Revision 4: clarifications before implementation

Status: approved direction. The V4 migration and lineage storage foundation are implemented in this step. Verification passes, confirmation, cancellation, resolution, and publication UI are not.

### 13.1 The sequence recorded at end of stream, and the post-scan check

- `S` is the `snapshot_seq` of the final page of a verification pass. `checkPullPage` already requires that page's last change to equal `S` when `end_of_stream` is set. `S` is stored as `endSeq`, and the page's `cursor` (which encodes `S`) is stored as the pass cursor.
- Confirmation runs a freshness probe first: a pull request using the stored cursor with `limit=1`. The probe is fresh only if it returns no changes and `snapshot_seq == S`. Any change, or any snapshot above `S`, refuses confirmation and requires a new pass. The probe runs under the vault lock.
- Confirmation then runs its transaction. It re-checks that no pass is running or incomplete, and that each candidate's `verifiedPass` equals `lastCompletedPassId`.

### 13.2 Race between final verification and confirmation

The pass-completion transaction and the confirmation transaction both read and write `syncState` and `recordLineage`, so IndexedDB orders them. Either completion commits first, and confirmation then sees a completed pass, or confirmation commits first and sees a pass that is still running, so it refuses. The probe narrows the window between a fresh check and the transaction. The remaining window, a remote create after the probe, is handled by the server: the baseline create returns a collision, the row becomes `publishBlocked`, and nothing is overwritten. This residual window is an accepted risk and is listed in section 13.6.

### 13.3 Local edits and deletions during verification

- Edits to `unverified` or `candidate` records and deletions of them are committed normally: a record write or a tombstone, with no outbox entry (section 6.1). They are durable as soon as they commit.
- The pass-completion transaction re-reads every `unverified` row. An edited record becomes `candidate` with its new version, and confirmation later detects the version change through the snapshot comparison. A deleted record has a tombstone, so it is excluded from candidates.
- If evidence for the ID arrives while a local edit or tombstone exists, section 6.2 makes the record `remoteKnownDiverged`. The local content is kept in a conflict record with both sides, so it can be recovered through the resolution "keep local", which sends it as an update to the remote version recorded in the lineage row.

### 13.4 Crash with a persisted pause

- The pause is the pass state in `syncState.verification`, with status `running` or `incomplete` and the cursor.
- Each page's evidence, record writes, and cursor commit in the same transaction as `applyPullPage`. A crash therefore leaves a cursor that matches the evidence already written.
- On restart, a `running` or `incomplete` pass resumes from its cursor. If the server rejects that cursor (410, or 409 cursor-ahead), the pass moves to `aborted`, the pause is cleared, normal sync resumes, and publication stays refused.
- A crash between persisting the pause and the first page resumes from the start. No candidate is granted without the completion transaction, so a crash can never produce a partial candidate.
- The pause is cleared only by completion or abort, and both are transactions. A crash cannot leave a pass half-cleared.

### 13.5 A 410 or other unrecoverable cursor error

- The pass aborts. No candidate is granted, no record is changed by the abort, and normal sync resumes.
- Remote evidence written by pages already applied remains. It is monotonic, and it is true: the server did hold those IDs. Its records were handled under section 6.2, which never overwrites local data.
- Publication is refused for the vault until a new pass completes from zero. The UI must say why. No local data is removed or rewritten.

### 13.6 Remaining risks

1. The probe-to-confirmation window in section 13.2. The server collision path covers it, but it is a real window.
2. Normal sync is paused while verification is incomplete. A large vault may take several runs, and the pause is user-visible.
3. Section 6.2 changes behavior for V1-era data: a remote change to an unverified record no longer applies and produces a conflict.
4. A V3-era record that was acknowledged and then lost its outbox row is `unverified` after migration. It is classified safely only because verification checks the server. Until a pass completes, it is neither a candidate nor offered.
5. Limits: 100 pages, 10,000 changes, and 60 seconds per run. These are configurable starting values, and they are not yet implemented.

### 13.7 Test coverage in this step

This step implements the migration and repository foundation tests (section 11, items 1 to 6, and the write-path, tombstone, and re-creation items 14 to 17, 21, 33, and the remote-rule item 8). The remaining items depend on verification passes, confirmation, cancellation, or resolution, and are deferred with them.

## 14. Implementation status after this step

Implemented: the V4 lineage foundation (section 3), the verification pass with persistent pause and recovery (section 4), the page, change, and elapsed-time limits (section 5, defaults 100 pages, 10,000 changes, 60 seconds per run, page size 100), the freshness probe (`sync/freshness.ts`), and the missing-lineage rule below.

Not implemented: publication confirmation, cancellation, resolution, the publication UI, and any operation-ID change.

### 14.1 Missing lineage rows

- Every local write path creates a row: a create (`native`, or the state the rules in section 3 give), `saveRecord` (`native` only when no row exists), and a pull that applies a server record (`native`, or `remoteKnown` when it applies an unverified ID).
- A missing row is therefore an inconsistency. An update or delete with no row throws `LineageInconsistentError`, and it writes and enqueues nothing.
- `checkLineageConsistency` reports missing rows, orphan rows, records that are both live and tombstoned, and outbox rows on `unverified` or `candidate` records. A verification pass refuses to start while any problem exists.
- `remoteKnown` is an applied copy of the server's record, so edits to it enqueue normally. This corrects the revision 4 enqueue set, which omitted it.

### 14.2 Concurrency and the scan

- A remote change after the scan's end sequence is outside that scan. Confirmation must run the freshness probe first, and it refuses if the probe finds any change or a different snapshot.
- The probe-to-confirmation window cannot be closed by IndexedDB transactions, because the server is not part of them. The server's collision response is the backstop. It stores a conflict, and nothing is overwritten. This is stated as a residual risk, not as an atomic guarantee.
- A pass is complete only after a full scan from sequence zero reaches end of stream with no reset and no invalid page. A 409 cursor-ahead or 410 aborts the pass. It is never restarted silently.

### 14.3 Remaining risks

1. The probe-to-confirmation window in 14.2.
2. Normal sync is paused until the pass completes or aborts. A large vault may take several runs.
3. Local edits and deletes to `unverified` records are committed without an outbox entry. If the server later holds the ID, the record is marked diverged, and the local change is kept for resolution rather than sent.
4. `listLineageByState` is the only way to find blocked or local-only records. The UI does not show them yet.

## 16. Implementation status: cancellation

Implemented: `IndexedDbVaultRepository.cancelPublicationEpoch(vaultId, epoch, now)` and `SyncCoordinator.cancelPublication(vaultId, epoch)`, per §8.1. Not implemented: resolution of `publishBlocked` rows, the `cancelling`/`cancelled` epoch-level status, and the §8.4 audit summary (still deferred from the confirmation phase).

### 16.1 Design, as built

Cancellation is per-row, not all-or-nothing, matching §8.1's own per-row wording (unlike confirmation, which is all-or-nothing by design). For each `publishing` lineage row tagged with the requested epoch, in one transaction:

- **Revert to `candidate`** only if the baseline outbox row still exists, is `pending` with an attempt count of zero, no other outbox row exists for the record, and the record's version still equals `publishedVersion`. The record's version and lineage move back; its ciphertext is never touched. `verifiedPass` is preserved unchanged, so a reverted record can be confirmed again immediately if `lastCompletedPassId` has not advanced.
- **Leave exactly as `publishing`** otherwise, with a reason: `attempted` (the baseline has been in flight, retried, or otherwise touched — `markInFlight`, `recoverInFlight`, and `applyPushOutcomes`'s `retryLater` branch are the only paths that move it out of pending-with-zero-attempts, so checking that pair of fields is sufficient on its own), `has-later-operation` (a local edit was enqueued on top), `version-changed`, `record-missing`, or `baseline-missing` (the last two are defensive; they are not reachable through the public API today).

An attempted operation's stable operation ID is never regenerated or removed by cancellation. It is left for the ordinary push/pull cycle to resolve through the server's own result or a pull echo, exactly as confirmed by `publicationCancellation.test.ts`'s acknowledge-after-cancel test.

`publishBlocked` rows are filtered out before the per-row loop even starts (only `publishing` rows are read via the `byVaultState` index), so resolution of blocked rows remains fully out of scope here.

### 16.2 Idempotency and crash safety

No separate "cancellation in progress" state is persisted. The operation is naturally idempotent because it is a single atomic transaction with no network step: a repeated call for the same epoch simply finds fewer (or zero) `publishing` rows for that epoch and reports an empty `records` list — never an error. `SyncCoordinator.cancelPublication` calls `recoverInFlight` before the repository call, the same first step every sync cycle already takes, so a baseline stuck `inFlight` by a crash is normalized to `pending` with an incremented attempt count before cancellation classifies it — ensuring it is reported as `attempted`, not skipped for an unclear reason.

### 16.3 Test coverage

`apps/web/src/storage/__tests__/publicationCancellation.test.ts` (16 tests) and `apps/web/src/sync/__tests__/publicationCancellation.test.ts` (5 tests) cover: cancellation before sending; crash between `markInFlight` and a response (via a fresh repository instance plus `recoverInFlight`); a lost response; cancellation mid-retry/backoff; partial publication (one record reverts while a sibling from the same epoch is left, independently); repeated cancellation of the same epoch, an epoch that never existed, and an epoch already resolved by acknowledgement; durability across a simulated reload; a later local edit blocking reversion while preserving both operations; reconciliation of a left-publishing operation through the existing acknowledge path; `publishBlocked` rows never touched; and the two defensive anomaly cases.

## 17. Implementation status: conflict resolution

Implemented: the three approved strategies (keep local, keep remote, keep both) for both conflict sources (`publishBlocked` from a push rejection, `remoteKnownDiverged` from a pull divergence), per §8.3. The web Sync panel exposes conflict review and resolution controls; source-specific refusals remain enforced by the repository. Operation-ID format is unchanged.

### 17.1 Layering

- `VaultSession.reencryptUnderNewId(envelope, now)` (`packages/shared`) is the only place a conflict's local ciphertext is ever decrypted. It generates a new record ID, decrypts under the envelope's own (original) AAD, and re-encrypts the same plaintext fields under the new ID's AAD with a fresh nonce (`encryptRecord` always draws one). The vault key is wiped before returning, matching every other method on the class. Used only by `keep-both`.
- `apps/web/src/storage/conflictResolutionPlan.ts` is a pure, synchronous decision module: given already-read current state (record, tombstone, lineage, sibling outbox rows) and the stored conflict, it either refuses with a specific reason or returns exactly what to write. No hashing is needed here, unlike publication confirmation — both sides of every staleness check are already in storage, so a direct byte comparison inside the same read suffices.
- `IndexedDbVaultRepository.resolveConflict(vaultId, conflictId, strategy, now, duplicatedEnvelope?)` re-validates everything inside one atomic transaction (using the pure module) and performs the writes. It never decrypts anything and never checks lock state — `duplicatedEnvelope`, when needed, must already be fully computed by the caller before this method is invoked, so the transaction never awaits non-IndexedDB work, the same discipline `confirmPublication` already established.
- `apps/web/src/storage/conflictResolution.ts` is the required entry point: it checks `session.isLocked()` before anything happens, for every strategy — not only `keep-both` — and re-checks immediately before the one step that touches the vault key. It computes `duplicatedEnvelope` via `VaultSession` when `keep-both` has local content to preserve, then delegates to the repository.

### 17.2 Per-strategy effect, both conflict sources

- **Keep local**: the terminal baseline (rejected, for a push conflict) is removed — it already told us everything it ever will, unlike a merely-possibly-attempted operation, so removing it is not "discarding identity of an uncertain operation." The local content is proposed to the server as an ordinary update (or a delete, if the local side had since become a tombstone) based on the conflict's known remote version; lineage returns to `native`. This is not a silent override: the server adjudicates the proposal exactly as any other edit, and can reject it again if the remote has moved on since.
- **Keep remote**: the local side is overwritten with the remote's own content (or tombstoned, if the remote side was itself a deletion) under the original record ID; lineage becomes `remoteKnown` — the same state an ordinarily-applied remote copy carries.
- **Keep both**: performs keep-remote's effect on the original ID, and additionally writes the precomputed `duplicatedEnvelope` as a brand-new, ordinary native record, which then syncs independently like any other new record. Refused up front if the local side has nothing to duplicate (a tombstone only).

### 17.3 Staleness, idempotency, and safety

Every resolution re-validates, inside the transaction: the record's lineage still matches the conflict's source (`publishBlocked` or `native` for push, see section 18; `remoteKnownDiverged` for pull); for a pull conflict, the lineage row's own `remoteVersion` has not advanced past this specific conflict's (a later divergent pull would otherwise mean a newer, unresolved conflict already supersedes this one); the local side's version and ciphertext still match exactly what the conflict recorded; and no other outbox row exists for the record. Any mismatch refuses with no writes at all.

Resolving an already-resolved or nonexistent conflict is a safe, idempotent no-op (`conflict-missing`). No separate "resolution in progress" state is persisted — the operation is naturally idempotent because the conflict record's own presence or absence, and the lineage row's own state, are the single source of truth, re-read fresh on every call.

### 17.4 Test coverage

`conflictResolutionPlan.test.ts`, `conflictResolution.test.ts`, and `conflictResolutionSession.test.ts` cover: all three strategies for both sources; atomic refusal with nothing written (stale local content, a superseded remote, an unexpected sibling outbox row); keep-both's full decrypt/re-encrypt round trip verified against the original plaintext, and that the stored duplicate's ciphertext bytes contain no recognizable plaintext fragment; the lock requirement for every strategy, including keep-both specifically; repeated resolution and a nonexistent conflict ID; durability across a simulated reload; the newly-enqueued keep-local operation integrating correctly with the existing send/acknowledge path; and preservation of unrelated records and pending operations.

## 18. Revision 5: conflict-resolution boundaries after Milestone 6.5

### 18.1 What changed and why

Section 17 scoped push-conflict resolution to publication-origin conflicts (`publishBlocked`). Milestone 6.5 found that an ordinary edit rejected by the server (409, another device changed the record) leaves the record in lineage `native`, because `applyPublicationOutcome` returns early for any outbox row whose origin is not `publication`. Every such conflict was refused with `lineage-mismatch` and could not be resolved. The eligibility check is now source-specific (`isExpectedLineageState` in `conflictResolutionPlan.ts`):

| Conflict source | Accepted lineage states | Reason |
|---|---|---|
| push | `publishBlocked`, `native` | publication-origin rejection moves a record to `publishBlocked`; an ordinary rejection leaves it `native` |
| pull | `remoteKnownDiverged` | a pull conflict on an unverified or candidate record moved it there |

All other states are refused for both sources. Publication-origin protections are unchanged: any publication-origin outbox row passes through `applyPublicationOutcome`, which requires lineage `publishing` for the same epoch, so a publication-origin rejection can never leave a record `native`. The security review of this change found no path that bypasses epoch, `publishedVersion` or `publishBlocked` handling.

### 18.2 State transitions (identical for both push origins)

- Keep local: remove the rejected baseline, re-version the live record to `remoteVersion + 1` (or enqueue a delete based on `remoteVersion`), enqueue it as an ordinary pending operation, lineage `native`. The server adjudicates and can reject again.
- Keep remote: remove the baseline, mirror the remote content or tombstone under the original ID, lineage `remoteKnown`, epoch and version fields cleared.
- Keep both: keep-remote on the original ID plus a client-side decrypted and re-encrypted duplicate under a new record ID with a fresh nonce, written as a new `native` record with a version-1 outbox entry. The repository now refuses, inside the transaction, a duplicate whose ID equals the original, already exists as a record or tombstone, or belongs to another vault.

### 18.3 Additional safeguards added in 6.5

- Newer evidence on a sibling conflict: keep-remote and keep-both are refused with `stale-remote` when another unresolved conflict for the same record carries a higher remote version, because mirroring would install older-than-known remote data. Keep-local is unaffected, since the server re-adjudicates it.
- Orphaned pull conflicts: when a push conflict is resolved, pull conflicts on the same record whose remote version is not newer than the resolved one are removed in the same transaction, because their lineage can never be `remoteKnownDiverged`. Newer ones are retained, never discarded.

### 18.4 Known boundary: a pull conflict on a native-family record

A pull conflict on a record whose lineage is `native`, `published`, `remoteKnown` or `publishBlocked` is deliberately not directly resolvable. It is created only because a pending outbox row exists for the record; retrying that row lets the server's verdict create the source-validated push conflict, which is resolvable and, per 18.3, supersedes an older pull conflict. Resolution is refused with `has-later-operation` (or `lineage-mismatch`) in the meantime, with no write and no block on editing. The unresolved pull conflict blocks publication eligibility for that record while it remains open. In the current Sync panel it remains visible but has no resolution controls. The panel explains that a related push conflict or pending local operation must be handled first. When no specific dependency is available, it explains that the sync history does not match and keeps the actions unavailable. The repository continues to enforce the same refusal in its transaction. Eligibility was not widened because the pull conflict alone carries no proof that the remote version is safe to install.

### 18.5 Defects found by live concurrent testing (Milestone 6.5 closure)

Two defects surfaced only when two real devices raced against the live API, and were fixed with regression tests:

- A pull change at or below every pending operation's base version is now skipped as stale history (`decidePullChange` in `packages/shared`). Previously a device that created a record, synced, then edited offline pulled its own earlier create (pushing does not advance the pull cursor) and raised a false `pending-local-operation` conflict. A pending create has no base, so any remote change to its record is still a conflict.
- Keep-local when both sides are deletions now adopts the remote tombstone (no outbox row) instead of re-proposing a delete the server rejects again, which looped forever. No content exists on either side, so nothing can be lost. Keep-local of an edit over a remote tombstone is unchanged: the server correctly rejects it again, producing a fresh conflict with the local edit preserved, resolvable with keep-remote.

Live coverage is in `apps/web/src/sync/__tests__/e2e/liveApi.e2e.test.ts`. Server rate limits (login 10 per minute per IP, sync push 60 per minute and pull 120 per minute per user) mean the suite must be run in groups with the local API restarted between them, which resets the in-memory limiter.
