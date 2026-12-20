# Spec Delta

## ADDED Requirements

### Requirement: Exempt Listed Tool Inputs From Redaction

The system SHALL NOT redact a tool-call input field whose tool name and argument name match an `allowToolInputs` entry (`<tool>.<argument>`, `*` matching any tool) in the user-level `redact.jsonc`, SHALL still redact every other field of that call, and SHALL ignore `allowToolInputs` supplied through plugin options or with a wrong type.

#### Scenario: Listed argument passes while sibling is redacted

- **WHEN** `allowToolInputs` lists `figma.fileKey` and a `figma` tool call has a secret-shaped `fileKey` and a secret in another argument
- **THEN** the `fileKey` value is unchanged and the other argument is redacted

#### Scenario: Plugin options cannot add an allowance

- **WHEN** the plugin options set `allowToolInputs` and `redact.jsonc` does not
- **THEN** the secret-shaped argument is still redacted
