# Spec Delta

## ADDED Requirements

### Requirement: Exempt AWS ARN Spans From Entropy Scoring

The system SHALL exclude complete AWS ARN spans from generic and short-password entropy scoring, without disabling explicit secret-pattern rules or unconditional JWT-signature detection.

#### Scenario: Preserves complete AWS ARNs regardless of resource entropy

- **WHEN** a message contains an ARN of the form `arn:<partition>:<service>:<region>:<account>:<resource>` whose resource part has high entropy, with a region and account that are either empty or well-formed
- **THEN** neither entropy-scoring pass reports any part of that ARN
- **AND** the span ends at the first character outside letters, digits and `/:_.+=@*-`, so whitespace, quotes, backticks, brackets, commas and semicolons terminate it

#### Scenario: Detects secrets adjacent to AWS ARNs

- **WHEN** a high-entropy secret occurs outside an ARN span, separated by a terminator
- **THEN** the secret is reported at its original source range while the ARN remains unreported

#### Scenario: Keeps explicit credential detection active inside AWS ARNs

- **WHEN** an ARN span contains a credential recognized by an explicit secret-pattern rule
- **THEN** that rule still reports the credential
