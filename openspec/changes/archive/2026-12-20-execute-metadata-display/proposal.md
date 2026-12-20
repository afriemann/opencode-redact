# Proposal

## Why

The TUI renders Code Mode `execute` nested-call inputs from `metadata.toolCalls`, which the model never receives; redacting it makes non-secret values look protected when the same text stays unredacted in the stored `code` argument.

## What Changes

- Do not scan `metadata.toolCalls` of an `execute` tool result; every other metadata key and all model-facing content stay scanned.
- README note on the exception.

## Capabilities

### New Capabilities

### Modified Capabilities
- `tool-output-redaction`: Metadata scan excludes execute's toolCalls display record

## Impact

`src/setup.js`, `test/`, `README.md`, spec `tool-output-redaction`. Model-facing paths unchanged.

## Product intent

Actors: user (trusted), LLM (untrusted). Job: keep secrets from the LLM; the display must not imply protection that does not exist. Must keep: redaction of everything the model receives.
