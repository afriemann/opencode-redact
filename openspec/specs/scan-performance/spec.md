# scan-performance Specification

## Purpose
Keeps scanning of arbitrarily large input from blocking the host, from missing boundary-straddling secrets, or from changing a session's request prefix between calls.

## Requirements

### Requirement: Scans Must Not Block The Host Event Loop
The system SHALL yield to the host event loop between bounded slices of a large input, so that other host work proceeds while a scan of any input size is running.

#### Scenario: A large scan yields
- **WHEN** an input of at least 500000 characters is scanned
- **THEN** a callback scheduled on the host event loop runs before the scan completes

### Requirement: Slicing Must Not Miss A Boundary-Straddling Secret
The system SHALL report every secret that a whole-input scan would report, regardless of where slice boundaries fall, and SHALL keep a multi-line private-key block within one scanned unit.

#### Scenario: A secret at every slice offset is found
- **WHEN** a detectable secret is placed at each offset of a large input relative to the slice size
- **THEN** each is redacted exactly as in an unsliced scan

#### Scenario: A private-key block is redacted whole
- **WHEN** a PEM private-key block spans a slice boundary
- **THEN** the entire block is redacted

### Requirement: Repeated Redaction Is Stable Within A Session
The system SHALL produce byte-identical redacted text for identical input within a session once a scan of that input has completed and redacted it, including after a host restart, so that the request prefix does not change between calls.

#### Scenario: Identical input redacts identically
- **WHEN** the same text is scanned in two request hooks of one session
- **THEN** both redacted outputs are byte-identical

#### Scenario: A redaction is replayed after a restart
- **WHEN** a session's text was redacted by a completed scan, the plugin is restarted, and the same text is scanned again
- **THEN** the output is byte-identical to the earlier one, even if the scanner would now fail on that text

### Requirement: A Failed Scan Is Never Treated As Clean
The system SHALL NOT reuse or persist the result of a scan that timed out, errored or only partly completed, and SHALL scan that input again on its next occurrence.

#### Scenario: A timed-out scan is retried
- **WHEN** a scan times out and the same text occurs again
- **THEN** the text is scanned again and redacted if it contains a secret

#### Scenario: A partly completed scan is not replayed after a restart
- **WHEN** a scan redacted some slices of a text but failed on others, the plugin is restarted, and the text is scanned again
- **THEN** the text is scanned again rather than replayed

### Requirement: Persisted Redactions Never Contain Exempt Text
The system SHALL NOT persist the redacted result of a user prompt that contains a `noredact` fenced segment.

#### Scenario: A fenced prompt is not persisted
- **WHEN** a user prompt with a fenced secret and an unfenced secret is redacted and the plugin is restarted
- **THEN** no stored entry contains the fenced text, and the prompt is scanned again

### Requirement: A Rule-Set Change Invalidates Persisted Redactions
The system SHALL NOT replay a persisted redaction produced under a different plugin version, redaction configuration, installed detection packages or key, and SHALL scan the text again.

#### Scenario: A changed configuration is not replayed
- **WHEN** a text was redacted and persisted, and the plugin restarts with a different high-entropy setting
- **THEN** the text is scanned again with the current rules

#### Scenario: A changed rule-set fingerprint is not replayed
- **WHEN** a text was redacted and persisted, and the plugin restarts with a different rule-set fingerprint but the same configuration
- **THEN** the text is scanned again with the current rules

#### Scenario: A missing key makes entries unreachable
- **WHEN** a text was persisted and the plugin restarts without the key file it created
- **THEN** the text is scanned again and a new key is created

### Requirement: Storage Problems Never Block A Request
The system SHALL treat an unavailable, slow, corrupt or malformed persisted entry as a miss and SHALL redact the request as it would without persistence.

#### Scenario: A malformed entry is rescanned and removed
- **WHEN** a stored entry for a text lacks a valid span list or a matching integrity tag, names a rule id that is not a plain identifier, or has a timestamp more than five minutes in the future or older than the retention period
- **THEN** the text is scanned again and the entry is removed

#### Scenario: A span list that does not fit the text is discarded
- **WHEN** a stored entry's spans fall outside, overlap or are out of order within the text it is replayed on
- **THEN** the entry is removed and the text is scanned again

#### Scenario: Storage failure does not block redaction
- **WHEN** reading or writing persisted entries rejects or times out
- **THEN** the request is redacted by scanning and is not delayed beyond the hydration deadline

#### Scenario: A hydration past its deadline keeps the entries loaded so far
- **WHEN** loading a session's persisted entries passes the hydration deadline after some entries were loaded
- **THEN** the entries loaded so far are replayed and every other text is scanned

#### Scenario: An unwritable key file disables persistence
- **WHEN** the key file cannot be created or read
- **THEN** nothing is persisted and redaction works as before

### Requirement: Persisted Redactions Are Private And Bounded
The system SHALL store only redaction spans, a timestamp and an integrity tag for a persisted entry, never document text or a detected secret, SHALL use only a key file that is a regular file (not a link or pipe) owned by the current user and not accessible to group or others, SHALL remove a session's persisted entries when the session is deleted, and SHALL remove any entry older than its retention period or beyond its count limit unless it was replayed within the last day.

#### Scenario: A persisted entry holds no text
- **WHEN** a text containing a secret is redacted and persisted
- **THEN** no stored key or value contains any part of the text or of the redacted output

#### Scenario: The key file is owner-only
- **WHEN** the key file is created
- **THEN** only its owner can read or write it

#### Scenario: An unsafe key file is not used
- **WHEN** the key file is a symbolic link or a pipe, is owned by another user, or is accessible to group or others
- **THEN** nothing is persisted, the file is left unchanged and redaction works as before

#### Scenario: Entries are removed with their session
- **WHEN** a session is deleted
- **THEN** every persisted entry of that session is removed

#### Scenario: Expired and over-limit entries are swept
- **WHEN** the plugin starts with entries older than the retention period or beyond the count limit
- **THEN** the expired entries and the oldest beyond the limit are removed

#### Scenario: A restart replays a session's newest entries within its limit
- **WHEN** a session has more persisted entries than its per-session limit and the plugin restarts
- **THEN** the newest entries up to the limit are replayed

#### Scenario: An entry in use is not expired
- **WHEN** a persisted entry older than one day is replayed
- **THEN** its timestamp is renewed so it outlives the retention period of an inactive entry
