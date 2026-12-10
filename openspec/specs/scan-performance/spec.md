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
The system SHALL NOT replay a persisted redaction produced under a different plugin version, redaction configuration or key, and SHALL scan the text again.

#### Scenario: A changed configuration is not replayed
- **WHEN** a text was redacted and persisted, and the plugin restarts with a different high-entropy setting
- **THEN** the text is scanned again with the current rules

#### Scenario: A missing key makes entries unreachable
- **WHEN** a text was persisted and the plugin restarts without the key file it created
- **THEN** the text is scanned again and a new key is created

### Requirement: Storage Problems Never Block A Request
The system SHALL treat an unavailable, slow, corrupt or malformed persisted entry as a miss and SHALL redact the request as it would without persistence.

#### Scenario: A malformed entry is rescanned and removed
- **WHEN** a stored entry for a text lacks a valid redacted string or a positive redaction count
- **THEN** the text is scanned again and the entry is removed

#### Scenario: Storage failure does not block redaction
- **WHEN** reading or writing persisted entries rejects or times out
- **THEN** the request is redacted by scanning and is not delayed beyond the hydration deadline

#### Scenario: An unwritable key file disables persistence
- **WHEN** the key file cannot be created or read
- **THEN** nothing is persisted and redaction works as before

### Requirement: Persisted Redactions Are Private And Bounded
The system SHALL keep the key file readable by its owner only, SHALL NOT store a detected secret, and SHALL remove a session's persisted entries when the session is deleted and any entry older than its retention period or beyond its global size limit.

#### Scenario: The key file is owner-only
- **WHEN** the key file is created
- **THEN** only its owner can read or write it

#### Scenario: Entries are removed with their session
- **WHEN** a session is deleted
- **THEN** every persisted entry of that session is removed

#### Scenario: Expired and over-limit entries are swept
- **WHEN** the plugin starts with entries older than the retention period or beyond the global limit
- **THEN** the expired entries and the oldest beyond the limit are removed
