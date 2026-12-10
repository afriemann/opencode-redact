## Context

Scope, intent and trust model: see `proposal.md`. The memo in `src/scanner.js` is in-memory (32 sessions). `ctx.storage` offers get/set/remove and paged prefix scan of JSON values.

## Goals / Non-Goals

Goals: replay completed redactions after restart; never weaken fail-open. Non-goals: persisting clean, failed or exempt results; cross-machine sync.

## Decisions

1. **Read**: one single-flight hydration per session (paged prefix scan of its records, current fingerprint only, newest first within the in-memory budget) into the existing map, 300 ms deadline; expiry or error means today's behaviour and the session is marked hydrated for the process, so no repeated delay. An evicted session rehydrates once on next use (bounded by eviction rate). Afterwards only in-memory hits. Rejected: per-request `get` (latency on every call).
2. **Write**: fire-and-forget, batched per request, never awaited; failures swallowed with one warning.
3. **Keys**: `memo/<sessionID>/<fingerprint>/<hmac>`, one record per entry, so a session is removable under every rule set (`session.deleted`; later writes for it are dropped) and only the `memo/` namespace is ever scanned or swept. Caps: 20,000 entries, 20M chars, 30-day TTL, 2M chars per entry, oldest first across fingerprints; sweep at setup and after every 1000 writes. Rejected: per-session blob (rewrite cost, all-or-nothing corruption). `session.compaction.ended` does not prune: compaction output reuses entries and TTL bounds the rest. No persistence when `sessionID` is undefined.
4. **Fingerprint** = hash of plugin version, `disableHighEntropy`, the detection source files, installed versions of the secretlint packages (the patterns live there), resolved rule-config hash, key id. Mismatch invalidates: replaying an older rule set would pin a missed detection.
5. **Key file**: 32 random bytes, `0600`, created complete (temporary file, hard link) so a concurrent instance reads it whole; at `${XDG_DATA_HOME:-~/.local/share}/opencode/opencode-redact/`, never the config directory (dotfiles are often versioned), never logged. Override env `OPENCODE_REDACT_KEY_FILE` (absolute). Create/read failure disables persistence. Migration: copy the file with the opencode data; without it entries are unreachable, age out, and one cache rebuild follows.
6. **Persist condition**: `ok`, `redactionCount > 0`, and for the user path no exempt segment. The scanner calls `splitNoRedactSegments` itself on user text and skips persistence if any segment is exempt; `redact.js` is unchanged.
7. **Validation**: string `redacted` within size bound, integer `redactionCount >= 1`, string-array `ruleIds`, marker present; invalid is a miss and removed.
8. **Helper**: `persistInjection` lookup order, failure handling and never-re-derive were applied. The helper itself is not used: it persists `""` when `build` throws, contradicting "A Failed Scan Is Never Treated As Clean", and stores one string per anchor.

## Risks / Trade-offs

Accepted: the key sits beside the opencode data, so a reader of that directory has the key and the session database; the keyed digest only defeats readers of the KV store alone. Hydration may add up to 300 ms once per session after restart.

## Migration Plan

First start after upgrade: no entries, one cache rebuild. Rollback: old versions ignore the namespace; entries remain until a newer version's limits remove them.
