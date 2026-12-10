# Tasks

## 1. Spans in redaction

- [x] 1.1 Return merged spans from `scanAndRedact` and `redactUserMessage` (none when a noredact segment exists) and add `applySpans` in `src/redact.js`; verify replay equals the scanned output and invalid spans return null (scenario "A span list that does not fit the text is discarded")

## 2. Store and scanner

- [x] 2.1 Store `{spans, at}` entries with the validation, count-only bounds and touch rule in `src/memo-store.js`; verify "A persisted entry holds no text", "A malformed entry is rescanned and removed" and "An entry in use is not expired"
- [x] 2.2 Keep hydrated entries after the deadline in `src/memo-store.js`; verify "A hydration past its deadline keeps the entries loaded so far"
- [x] 2.3 Replay through `applySpans` in `src/scanner.js`, drop the scanner's own fence check, catch hydration rejection; verify "A redaction is replayed after a restart" and "A fenced prompt is not persisted"

## 3. Key file and fingerprint

- [x] 3.1 Reject symlink, foreign-owned and group/other-accessible key files in `src/memo-key.js`; verify "An unsafe key file is not used" and "The key file is owner-only"
- [x] 3.2 Hash the secretlint profiler, resolver and types versions in `src/memo-fingerprint.js`; verify "A changed rule-set fingerprint is not replayed" and a fingerprint unit test over version, high-entropy setting, key id and configuration

## 4. Docs and cleanup

- [x] 4.1 Rewrite the README data-at-rest and key-file sections and replace the 20 ms timer tests with `vi.waitFor`; verify `npm test` passes
