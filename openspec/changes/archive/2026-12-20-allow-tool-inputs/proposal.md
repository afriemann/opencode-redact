# Proposal

## Why

High-entropy detection redacts non-secret identifiers (e.g. Figma file keys) in tool-call arguments, which breaks the model's follow-up calls. Users need a generic way to exempt specific tool arguments.

## What Changes

- Add `allowToolInputs` to `redact.jsonc`: a list of `<tool>.<argument>` strings (`*` wildcard for the tool part).
- Tool-call input fields matching an entry are not scanned; all other fields of the call and all tool results and prompts are still scanned.
- Plugin options cannot add entries (only user-level `redact.jsonc` can).

## Capabilities

### New Capabilities

### Modified Capabilities
- `plugin-configuration`: New allowToolInputs setting

## Impact

`src/config.js`, `src/setup.js`, tests, `README.md`. No change to detection rules or thresholds.

## Product intent

Actors: user (trusted), LLM (untrusted). Job: keep secrets from the LLM without breaking normal tool workflows. Must keep: redaction of tool output, prompts and requests. Trust: only the user-level config may weaken detection.
