# Proposal

## Why

Provider prompt caches match on the request prefix. The scan memo keeps redacted text byte-identical for identical input only while the process lives. After a restart or resume, a previously redacted block can fail open and render unredacted, so the prefix changes and the next request pays a full cache rebuild.

## Product intent

Actors: an opencode user and the model. Job: detected secrets never reach the model. Must keep: fail-open scanning, the `noredact` fence, redaction of every request kind. Trust model: scanner output is trusted; the model is not; plugin-local files are readable by the local user only.

## What Changes

- Persist each completed scan that produced a redaction in `ctx.storage` and replay it after a restart. Stability covers completed scans only.
- Not persisted: clean, failed or partial scans, and results of a prompt containing a `noredact` fenced segment.
- Entries are namespaced by a rule-set fingerprint (plugin version, rule and entropy configuration, key id); a mismatch invalidates and never replays an older rule set's output.
- Lookup uses an HMAC of the input under a per-install random key in a `0600` file, outside `ctx.storage` and the opencode config directory.
- Entries are bounded in count, size and age, removed with their session, and swept at startup when expired or foreign.
- Loaded entries are validated; a failure, timeout or storage error is a miss and the request proceeds as today.
- README documents the data at rest, retention, and migration to another machine: copy the key file with the opencode data; without it the entries are unreachable and swept, and one cache rebuild follows.

## Capabilities

### Modified Capabilities

- `scan-performance`: "Repeated Redaction Is Stable Within A Session" holds across a host restart; persisted entries follow "A Failed Scan Is Never Treated As Clean".

## Impact

- `src/scanner.js`, `src/setup.js`, and new storage and key-file modules.
- Uses `ctx.storage` of `@opencode/plugin`; no new package.
- New data at rest: redacted text and a key file; one cache rebuild after an upgrade, a config change or a missing key.
