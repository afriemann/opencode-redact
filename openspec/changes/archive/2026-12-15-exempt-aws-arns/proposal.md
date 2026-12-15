# Proposal

## Why

The high-entropy rule scores long AWS ARN resource parts (role names, secret suffixes, key ids) as secrets and redacts useful infrastructure identifiers.

## What Changes

- Exclude complete AWS ARN spans from generic and short-password entropy scoring, like URL and path spans.
- Explicit secret-pattern rules and JWT signature detection stay active inside ARNs.

## Capabilities

### New Capabilities

### Modified Capabilities
- `high-entropy-secret-detection`: Adds AWS ARN spans to the entropy scoring exemptions.

## Impact

`src/entropy-rule.js` (new span finder added to scoring exemptions), `test/entropy-rule.test.js`, delta spec for `high-entropy-secret-detection`. Lite tier: one production file, no new API.

## Product intent

Actors: developers using opencode. Job: keep secrets out of LLM context without destroying infrastructure identifiers. Must-keep: real credentials still redacted. Trust model: the LLM provider is untrusted.
