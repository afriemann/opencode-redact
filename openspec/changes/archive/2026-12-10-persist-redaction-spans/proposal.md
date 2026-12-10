# Proposal

## Why

The durable memo from the previous change stores whole redacted documents at rest. A reviewer found that this is more data than the goal needs, and found gaps in its bounds, key-file handling, hydration deadline, expiry and fingerprint coverage. Redaction is a pure function of the input and the span list, so persisting only the redacted spans keeps the request prefix byte-stable across restarts without writing any document text.

## Product intent

Users of long opencode sessions that handle secrets want a byte-stable redacted prefix across restarts. Every detected secret must stay redacted, scanning must still fail open, and prompt-cache stability must hold. The local user and local storage are trusted. A reader of the storage without the key must not be able to guess inputs.

## What Changes

- A persisted entry holds only the merged redaction spans (start, end, rule ids), a timestamp and an HMAC integrity tag; no input text and no redacted text is stored. Entries with an invalid tag, a rule id that is not a plain identifier or a timestamp past retention are rejected. A replay re-applies the spans to the live input and discards the entry if they do not fit.
- Entry bounds are counts only: per session, global and write queue. Character budgets are dropped.
- A hydration that passes its deadline keeps the entries loaded so far.
- A replayed entry older than one day is rewritten so an active session never expires.
- A loaded entry is rejected when its timestamp is more than five minutes ahead.
- The key file is rejected, not repaired, when it is a symlink, a pipe, owned by another user or readable by group or others; persistence is then disabled.
- The rule-set fingerprint also covers the installed secretlint profiler, resolver and types packages.
- The README documents what remains at rest (positions, rule ids, keyed digests).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `scan-performance`: persisted entries carry spans only; hydration, expiry, timestamp, key-file and fingerprint rules tighten.

## Impact

`src/redact.js`, `src/scanner.js`, `src/memo-store.js`, `src/memo-key.js`, `src/memo-fingerprint.js`, `README.md`, tests, and the `scan-performance` spec. No public config change. Entries written by the previous format fail validation and are removed.
