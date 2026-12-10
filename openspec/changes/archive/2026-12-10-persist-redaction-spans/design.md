## Context

Scope, intent and trust model: see `proposal.md`. Builds on the archived `persist-redaction-memo` design; its HMAC addressing, fingerprint invalidation, key layout `memo/<sessionID>/<fingerprint>/<hmac>` and 30-day TTL are unchanged. This change only narrows what an entry holds and tightens the surrounding rules.

## Decisions

1. **Spans, not text.** An entry value is `{spans: [[start, end, [ruleIds]]], at}`. Redaction is a pure function of the input and the merged spans, so replay stays byte-identical while no document text, redacted or not, is at rest. `scanAndRedact` also returns the merged spans. `redactUserMessage` returns spans only when the text has no noredact segment, so the scanner no longer calls `splitNoRedactSegments`.
2. **`applySpans(text, spans)`** in `redact.js` checks integers, in-bounds, ordered, disjoint, then reuses `spliceRedactions`; it returns `null` when invalid. The scanner discards the entry and rescans on `null`. Spans that do not fit the live text therefore cost a rescan and can never produce a silent pass.
3. **Validation**: 1 to 1000 spans, at most 64 rule ids per span (merged intervals can union many rules), each matching a plain-identifier pattern because it is echoed into the model-facing placeholder; `at` not later than now plus 5 minutes and not older than the TTL. An HMAC tag over the full storage key (session, fingerprint, address), the timestamp and the spans makes an entry that was edited, moved or re-aged in storage unreachable; it is verified on hydrate only, so a sweep never deletes entries another key wrote. Old-format entries fail validation and are removed; nothing shipped, so no migration shim.
4. **Counts-only bounds**: 20,000 global, 4096 per session, 256 queued writes. Character budgets go because entries are small.
5. **Hydration** keeps what it loaded when the 300 ms deadline fires and is not retried in the process. A replayed entry older than 1 day is rewritten (touch), so the 30-day TTL cannot expire an active session.
6. **Key file** is rejected, not chmodded: the file is opened without following symlinks or blocking on a pipe and the descriptor is checked for regular file, size, owner and group/other bits, so it cannot be swapped between check and read; persistence is then disabled with a warning. Rejection avoids silently trusting a file that may already have been read. uid and mode checks are skipped where unavailable (win32).
7. **Fingerprint** also hashes installed versions of `@secretlint/profiler`, `@secretlint/resolver` and `@secretlint/types`, since they affect detection output.

## Risks / Trade-offs

- Remaining at-rest exposure: span positions, rule ids, keyed digests and timing. Documented in the README. Positions reveal secret lengths and locations to a reader of the store.
- A reader holding both key and store can test candidate inputs against digests; accepted, as before (the key sits beside opencode data).
- Replay now costs a splice and validation per hit; negligible next to a scan.
- Hydration cut by the deadline leaves later entries unloaded for the process: rescans, not wrong output.
- A user who finds the key file rejected loses persistence until they fix its permissions.
