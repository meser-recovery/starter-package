# Speaker final save: incident and recovery preparation

## Evidence, 2026-12-05

Read-only archive snapshot `1641e83bb73881d81dfe9b8a46286506620b3775` contained Source Session `1388e68e-0b49-58b1-860e-71a6ea412780` (Zoom 2026-11-30 17:28:34 UTC), revision 12, Speaker draft 7 and next version 2. Transaction `431f1f8a-f7d3-57b3-a331-b5777bc0e51f` reserved version 1 against revision 11, advancing the session to revision 12. It was `uploading`, with part 1 of 3 recorded and no Speaker output. Its recipe, draft and immutable state 7 matched. The canonical history records reservation at 14:55:11 UTC and part 1 at 14:55:50 UTC.

The planned result is 50,083,722 bytes with SHA-256 `b220b415aa49646dabcf995355e69e0c5ab85de4c5b27e960a9fb41a2a61d4ea`. The candidate fingerprint is `0001a136237b326371144fc2d03c40b65289bda1c94573f38e1aeba3b26920b7`; immutable state fingerprint is `f8cd0125e5b6e7992ef5540c399f8fc57401fc73eb02a0e08e6f0690683d67ed`. Matching the displayed 47.8 MiB alone does not prove the downloaded file is identical.

The original 409 and the reason part 2 did not complete are unproven. The previous UI displayed a generic other-window message for every 409. The old Gateway log recorded status and route but not the conflict reason. The archive evidence does not identify the failed request's idempotency key, body or response; neither an S13 cache fault nor a GitHub commit race has been established as its cause.

## Recovery plan — do not execute without separate authorization

1. Preserve the downloaded MP3 and any still-open editor tab; do not reload a tab that holds the only local candidate. Re-read the current canonical session, draft, immutable state, transaction and output list. Stop if their identity, lifecycle, revisions, transaction status, version or accepted parts differ from the expected state, and reassess rather than overwrite or discard anything.
2. Independently calculate the local MP3's byte length and SHA-256; proceed only if both match the canonical transaction above. Verify session ID, Speaker workflow, draft 7, revision 11, immutable state fingerprint and candidate fingerprint against the transaction's immutable recipe. Verify the ordered part sizes and hashes against its plan. An exact SHA match identifies the bytes but does not by itself recreate a lost in-browser candidate object.
3. Once the matching gateway/client changes have been separately approved and deployed, use a reviewed authenticated recovery client that binds the exact local file and the canonical transaction identity to `resumeSpeakerSave`, checks the full-file and individual-part hashes, and reads the current job immediately before transfer. The existing UI recovery action requires the original candidate and project state in the live tab; a downloaded file cannot currently be reattached to that UI as a candidate. If that object is gone, the reviewed recovery client must explicitly bind the local file to the canonical recipe; do not render again merely to fabricate the candidate.
4. After separate authorization for the production mutation, resume **this transaction**, not a new reservation. Preserve accepted part 1 and upload only parts still missing from the freshly read plan; use the existing server integrity and concurrency checks. If identity or revision checks fail, stop. Do not force writes, delete the transaction, or reserve version 2.
5. Finalize the same transaction and verify canonical output version 1, immutable recipe and lineage, all part hashes, full SHA-256, and monotonic `nextVersion`. Reconcile again after any uncertain response before sending another mutation.

No production recovery, restart, deployment, merge or archive mutation was performed for this report.
