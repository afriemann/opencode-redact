# Tasks

## 1. Key file and fingerprint

- [x] 1.1 Add `src/memo-key.js` creating the owner-only key file (exclusive create, re-read on EEXIST, `OPENCODE_REDACT_KEY_FILE` override); verify "The key file is owner-only" and "An unwritable key file disables persistence" tests pass
- [x] 1.2 Add the rule-set fingerprint in `src/memo-fingerprint.js` and wire it in `src/setup.js`; verify "A changed configuration is not replayed" and "A missing key makes entries unreachable" tests pass

## 2. Durable memo

- [x] 2.1 Add `src/memo-store.js` (hydrate, batched write, validate, remove, sweep over `ctx.storage`); verify "A malformed entry is rescanned and removed" and "Storage failure does not block redaction" tests pass
- [x] 2.2 Wire the store into `src/scanner.js`, persisting only completed, redacting, non-exempt results; verify "A redaction is replayed after a restart", "A partly completed scan is not replayed after a restart", "A fenced prompt is not persisted" and the existing scanner tests pass
- [x] 2.3 Remove a session's entries on `session.deleted` and sweep expired and over-limit entries at setup; verify "Entries are removed with their session" and "Expired and over-limit entries are swept" tests pass

## 3. Docs

- [x] 3.1 Document data at rest, retention and migration to another machine in `README.md`, and update the `AGENTS.md` layout line; verify both mention the key file and `OPENCODE_REDACT_KEY_FILE`
