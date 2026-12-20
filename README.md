# opencode-redact

An [opencode](https://github.com/anomalyco/opencode) V2 plugin that scans
tool output, user prompts and provider requests for secrets and redacts them
in place — before that text reaches the LLM.

## What it does

The plugin registers hooks on tool results (`execute.after`), user prompts
(`prompt`) and every provider request (`context`, `generate`, `compaction`,
`title`), so a secret is replaced before it reaches the LLM.

- Scans text with [secretlint](https://github.com/secretlint/secretlint)'s
  recommend rule preset (with the `filter-comments` rule disabled — see
  "Known limitations" below) plus an entropy check.
- Replaces each detected secret with a `***REDACTED:<rule>***` placeholder,
  merging overlapping findings and expanding to whitespace boundaries so a
  finding whose reported range only partially covers its secret doesn't leave
  a fragment of it in the output.
- Scans inputs of any size: large strings are scanned in bounded, overlapping
  slices that yield to the event loop, so a large tool result never blocks
  opencode.
- Within a session, identical text always redacts identically, so redaction
  never changes the request prefix between calls.
- **Fails open** on a scanner error or timeout — the original text passes
  through unmodified (and is scanned again on its next occurrence) rather
  than being blocked or corrupted.
- **Fails loud** at plugin startup if the secretlint rule configuration cannot
  load.

<img width="1453" height="657" alt="image" src="https://github.com/user-attachments/assets/ad1235e2-dfd8-4c25-9f6a-db7fc8ec1182" />

See `openspec/specs/tool-output-redaction/spec.md` for the full tool-output
behavior contract and `openspec/specs/user-message-redaction/spec.md` for the
user-message contract; see each change's `design.md` for implementation
rationale.

## User message redaction

- Registers the `prompt` hook, which fires when a new user prompt is
  admitted — before it is stored or reaches the LLM.
- **Scope: the prompt text only.** The hook never receives `@`-mentioned
  file bodies, directory listings, decoded pastes, or synthetic content, so
  those are not scanned here (see "Known limitations").
- The prompt text is redacted using the same detect →
  merge → splice pipeline as tool output (`***REDACTED:<rule>***`
  placeholders, merged overlapping findings, token-boundary expansion).
- **The ` ```noredact ` fence** lets you exempt part of your own message from
  scanning — useful for sending a checksum, hash, or other string that only
  *looks* like a secret. Wrap it in a fenced code block whose info string is
  exactly `noredact` (case-insensitive):

  ````
  ```noredact
  0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd
  ```
  ````

  Rules of this fence (this plugin's own grammar — not full Markdown, and not
  CommonMark-conformant in every respect):
  - The opening line is 0–3 leading spaces, 3 or more backticks, then the word
    `noredact` (case-insensitive) and nothing else besides surrounding
    whitespace.
  - The closing line must have **exactly** the same number of backticks as
    the opener — not "at least", as CommonMark specifies. A 4-backtick opener
    closed by a 3- or 5-backtick line is **not** closed.
  - Only backticks are recognised; a `~~~noredact` block is ordinary text and
    **is** scanned.
  - **No nesting.** The first line with a matching bare backtick run of the
    right length closes the block — so a plain ` ``` ` line *inside* a
    3-backtick `noredact` block ends it early, and everything after that is
    scanned normally. If your content itself contains a bare ` ``` ` line,
    wrap it with a **longer** fence instead (e.g. ` ````noredact ` … ` ```` `),
    which is exempt from the nesting problem precisely because the closer
    must match the opener's exact length.
  - A malformed or unterminated fence is **not** exempt — see "Known
    limitations".
  - This fence is honored **only** in user messages, never in tool output.
    In V2, the exemption persists through `context`, `generate`, and
    `compaction` request rescans for messages whose role is exactly `user`.
    System-prompt segments and messages with any other or missing role remain
    scanned, including inside fences. Each text block is parsed independently;
    a fence cannot span blocks or messages.
  - **V2 role is not proof of human authorship.** Synthetic messages, expanded
    file text, and compaction summaries represented as user-role text also
    receive the exemption. A real secret inside a valid fence in that text
    can reach the model provider; no provenance check is performed.
- **No in-band annotations.** Redacted text carries only the placeholder; the
  plugin never appends a note to a message or tool output. Instead, the
  first time it sees a session it adds **one** visible session message
  explaining that redaction is active and that a `***REDACTED:...***`
  placeholder is not the real value and must never be written into a file,
  command, or message. The message is static, adds no counts or rule ids,
  and is added again once after a compaction. It never mentions the
  `noredact` fence: the `prompt` hook also fires for subagent/task-tool
  turns authored by the parent model, so teaching the fence to the model
  would document a way to bypass this control.
- Logs one `debug` audit entry per rewritten message (see "Logging").
- **Fails open**, and **never rejects**, even on an unexpected internal
  error — a rejection from this hook would abort the user's entire turn, not
  just skip redaction, so failures here are always swallowed and logged
  rather than propagated.

## High-entropy secret detection

All of the rules above are vendor-pattern based — each requires a literal
prefix or format (`sk-ant-`, `ghp_`, `-----BEGIN`, etc.). A credential with no
recognizable format — an internal API key, a bespoke session token — passes
through every one of them undetected. This plugin additionally runs a
Shannon-entropy check that flags secret-*shaped* substrings regardless of
vendor, alongside (not instead of) the pattern-based rules.

- **How it works**: candidate substrings (runs of base64/hex/base64url
  characters) are scored for randomness. A run is flagged when its entropy
  exceeds **4.5 bits/character** (base64-shaped) or **3.0 bits/character**
  (hex-shaped) — the same thresholds [detect-secrets](https://github.com/Yelp/detect-secrets)
  uses. Below a minimum length (23 for base64, 9 for hex — the shortest
  length at which each threshold is even mathematically reachable) nothing
  is scored at all.
- **Always runs, unlike every other rule.** The existing prescreen only
  works because every anchored rule requires a literal token; an
  entropy-based secret has no such anchor; this check runs on every scanned
  message, tool output and user message alike, at the cost of the extra
  scan.
- **Built-in allowlist** — never flagged, regardless of measured entropy:
  - a git commit id or common hash digest, in **one consistent letter
    case** (lowercase or uppercase, never mixed): 7–12 hex characters (an
    abbreviated commit id) or exactly 32/40/64/128 (md5/sha1/sha256/sha512
    digest lengths);
  - a canonical UUID (`8-4-4-4-12` hyphenated hex, any case);
  - a Subresource Integrity / lockfile hash (`sha256-<base64>`,
    `sha1-`/`sha384-`/`sha512-` likewise) — this is specifically what keeps
    `npm install`'s own `package-lock.json` from tripping this plugin on
    every dependency.
- **URLs, filesystem paths, and decimal numbers are not entropy-scored.**
  This applies to both the generic and short-password checks. Complete
  `scheme://` URLs (including userinfo, query, and fragment), anchored Linux
  paths, and Windows drive, UNC, and dot/home-relative paths are exempt.
  Numbers include signed integers, decimals, and scientific notation, both
  standalone and assigned to an identifier with `=` or `:`. Numeric-looking
  fragments inside other tokens are not exempt.
  URL/path spans end at whitespace, quotes, backticks, or brackets; commas
  and semicolons remain part of the span. Unanchored `name/file` strings
  are not treated as filesystem paths.
  **Trade-off:** opaque secrets inside exempt URLs or filenames, and secrets
  consisting entirely of numeric values, are no longer caught by entropy alone.
  Explicit secret-pattern rules still run,
  and JWT signature detection remains active, including inside those spans.
- **JWTs are handled specially.** A JWT's header and payload are not scored
  (they're expected to be readable claims, not secret material); its
  signature segment — the part that actually makes the token usable — is
  flagged unconditionally, with no entropy check at all, since even a short
  signature must never survive. In the current version this still redacts
  the **entire token** as one placeholder (not just the signature) — see
  "Known limitations" below for why.

**Short, password-shaped secrets.** The check above only fires at 23+
characters (base64-shaped) or 9+ characters (hex-shaped) — a typed or
generated password is often shorter, and frequently contains punctuation
the check above doesn't even scan (`!`, `@`, `#`, etc. immediately split a
run into fragments it never sees). A second, independent check
specifically targets this case:

- **Length: 14–22 characters.** An 8-character floor was the original
  target, but it isn't mathematically deliverable together with a
  false-positive-safe threshold — see below.
- **Character set**: letters (upper + lower), digits, and exactly these
  ten punctuation characters: `! # $ % ^ + - _ ~ @`. Common punctuation
  such as `. , = & * ? / \ < > ( ) [ ] { } | " '` and the backtick is
  deliberately excluded — each is a top contributor to false positives in
  ordinary text (sentence punctuation, `key:value`/`.env`/query-string
  shapes, Markdown emphasis, paths, quoting) when measured against this
  project's own source and dependencies.
- **A candidate must clear all three of the following** — none is
  sufficient alone:
  1. contains at least one lowercase **and** at least one uppercase
     letter (digits and symbols are optional bonus signals, not
     required);
  2. contains **no run of 4 or more consecutive characters from the same
     class** (lowercase, uppercase, digit, or symbol);
  3. its Shannon entropy strictly exceeds **3.75 bits/character** — a
     threshold calibrated specifically for this character set and length
     range, not reused from the 4.5/3.0 thresholds above.
- **How the thresholds were chosen.** Shannon entropy over a string's own
  character distribution cannot, by itself, distinguish a random password
  from an ordinary all-distinct-character identifier of the same length —
  both reach the same `log2(length)` ceiling. Measured directly against
  real identifiers in this project's own dependencies (`Configurable`,
  `rightHandSymbols`, `$ZodBase64URL`, and others), several reach or
  exceed the entropy of an equal-length random password. The
  character-class-run cap (condition 2 above) is what restores the
  separation: `rightHandSymbols` clears the entropy threshold but is
  rejected by the run cap (`right` is five consecutive lowercase
  characters); a genuine password with the same entropy but no such run
  survives. With that cap in place, the lowest defensible threshold pushes
  the floor to 14 characters — below that, an all-distinct ordinary
  identifier and an all-distinct random password become mathematically
  indistinguishable by entropy alone. This favors precision over recall,
  deliberately: some real short passwords (especially word-based ones,
  e.g. `Hunter2024!`) will still not be caught — see "Known limitations".
- **Excludes JWT and existing-allowlist content.** A candidate inside a
  JWT-shaped span, or inside an existing-path allowlisted run (e.g. a
  Subresource Integrity hash's digest), is never independently evaluated
  by this check — it defers entirely to the existing handling for that
  content.

## Install

```bash
npm install opencode-redact
```

The package requires opencode V2 (`@opencode/plugin`, peer dependency) and
Node.js 22.5 or newer. List it by name in the `plugins` array of your opencode
configuration, or load it through a one-line shim in an `.opencode/plugins/`
directory (project or global):

```js
// .opencode/plugins/opencode-redact.ts
export { default } from "opencode-redact";                 // package in node_modules
// or, from a local checkout:
// export { default } from "/abs/path/opencode-redact/src/plugin.v2.js";
```

Restart opencode. No further configuration is needed (see "Configuration").
The config `plugins` array accepts package names or **directory** targets
only; a bare absolute *file* path is rejected. See `docs/v2-compat-audit.md`
for the host contracts the plugin relies on.

## Configuration

This plugin has two settings: whether high-entropy detection is on, and which
tool-call arguments are never scanned. Everything else — which vendor rules
run, thresholds, the built-in allowlist — is fixed and not configurable.

Create `redact.jsonc` (JSON with comments; trailing commas are fine) in
opencode's own configuration directory (`$XDG_CONFIG_HOME/opencode/redact.jsonc`,
i.e. `~/.config/opencode/redact.jsonc` by default):

```jsonc
{
  // Turn off the high-entropy check; every other rule keeps running.
  "disableHighEntropy": true,
  // Top-level tool-call arguments to leave unscanned, as "<tool>.<argument>"
  // ("*" as the tool matches any tool). Other arguments of the same call
  // are still scanned.
  "allowToolInputs": ["figma.fileKey", "*.sessionId"]
}
```

`allowToolInputs` applies only to tool-call inputs in requests to the model,
not to tool results or prompts, and is read only from `redact.jsonc` (plugin
options cannot set it). Listed values reach the LLM provider unredacted. The
tool name is the one in the tool call; a call made through another tool (for
example code passed to a generic `execute` tool) is matched against that outer
tool, not the nested one.

- The file is entirely optional — no file means every default applies
  (high-entropy detection **on**).
- **Plugin options can only tighten.** Options given to the plugin in
  opencode's `plugins` configuration (`{ "package": "opencode-redact",
  "options": { "disableHighEntropy": false } }`) can re-enable detection that
  `redact.jsonc` turned off, but can never disable it: a project-level
  configuration from an untrusted checkout must not weaken redaction. An
  option of the wrong type or an unknown key is ignored with a warning.
- **Fails open on every problem** with the settings file: a missing file is
  silent; a file that can't be read, doesn't parse as valid JSONC, or has the
  wrong shape falls back to every default and logs a warning (never the
  file's contents). This is deliberately the opposite failure direction from
  the secretlint rule bundle itself, which fails loud on startup if it can't
  load.
- Restart opencode after changing configuration — it is read once at plugin
  startup.

### Logging

Log lines are JSON on stderr: `{"service":"opencode-redact","level":...,
"message":...,"extra":{...}}`. Variable data is only in `extra`, and an
error is reported by class and code, never its message. Startup logs the
plugin version and each resolved setting with its source (`default`,
`user-config`, or `plugin-options`). At `info` it also logs, per plugin instance (tagged with
an `instanceID`), startup and disposal, every `session.created`,
`session.compaction.ended` and `session.deleted` event it receives, and each
disclosure row it requests, skips (with the reason, e.g. `duplicate-event`) or adds, so a repeated
"opencode-redact is active" row can be traced to its source. Set `OPENCODE_REDACT_LOG_LEVEL` to
`debug`, `info` (default), `warn`, or `error`. At `debug`, each rewritten
content item logs one audit entry with its channel and replacement count —
never content, hashes, or rule text.

## Prompt-cache stability and data at rest

Redaction output for a given input is memoised per session, so the request
prefix stays byte-identical and the provider's prompt cache keeps hitting.
Completed redactions are also persisted in opencode's plugin storage, so the
memo survives a restart. An entry holds only the positions and rule ids of
the redactions plus a timestamp, under a keyed digest of the input. It never
holds the input, the redacted text or a detected secret; after a restart the
positions are re-applied to the same text. A keyed tag over each entry makes
one that was edited, moved or re-aged in storage unusable. Clean results, scans that timed out
or only partly completed, and user prompts containing a `noredact` fence are
never stored.

- **What remains at rest.** No document text is stored. Positions reveal
  where in an input a redaction sits, roughly how long the secret was (the
  range is widened to the surrounding token) and a lower bound on the input
  length; the rule ids name the kind of secret; the session id is part of the
  storage key; the timestamp shows when the input was first seen; and the
  presence of a digest shows that an input was seen and redacted. Entries are removed when the session is deleted and
  dropped after 30 days; an entry that is replayed more than a day after it
  was written is rewritten, so an active session never expires. The store is
  capped at 20,000 entries (oldest first), checked at startup and after every
  1000 writes. A result with more than 1000 redactions, or a redaction merged from more than 64 rules, is not stored, and a
  restart replays at most the 4096 newest entries of a session, loaded within
  300 ms; whatever is not loaded in time is simply scanned again.
- **Rule changes invalidate it.** Entries are namespaced by a fingerprint of
  the plugin version, its detection code, the installed secretlint packages,
  the resolved rule configuration, `disableHighEntropy` and the key. After an
  upgrade or a settings change the old entries are never replayed (they are
  dropped by the age and size limits above), so a fixed detection always
  applies; expect one prompt-cache rebuild.
- **The key file** `memo.key` holds 32 random bytes, mode `0600`, in
  `$XDG_DATA_HOME/opencode/opencode-redact/` (`~/.local/share/opencode/opencode-redact/`
  by default). Set `OPENCODE_REDACT_KEY_FILE` to an absolute path to use another
  location. It is
  deliberately not in the configuration directory, which is often versioned,
  and is never logged. It protects the digests against someone who can read
  the storage but not this file; anyone who can read both the key and the
  opencode database can already read the session's originals. A key file
  that is a symbolic link or a pipe, is owned by another user or is accessible to group
  or others is rejected, not repaired: fix its owner and permissions
  (`chown` yourself, `chmod 600`) or remove it to get a new key. File
  ownership and modes are not checked on Windows, where the key file's
  protection is whatever the directory's access control provides; and on a
  file system that reports other owners or modes (some WSL mounts) the key is
  rejected, so persistence stays off. The key file's directory is created owner-only but an existing directory is not checked: keep it out of shared locations. If the key cannot be created, read or trusted,
  nothing is persisted and the plugin behaves as a memory-only memo.
- **Moving to another machine.** Copy `memo.key` to the same path (or point
  `OPENCODE_REDACT_KEY_FILE` at it) together with opencode's data
  (`~/.local/share/opencode/`) and keep the same plugin version, installed
  dependencies and settings; the persisted memo then keeps replaying. Without
  the key the entries are unreachable and age out, costing one prompt-cache
  rebuild.
- **Rollback.** An older plugin version ignores the stored entries; a newer
  one drops them by age or size.

## Rollback / disabling

There is no way to turn off vendor-pattern detection — the plugin's hooks are
always on. The only partial control is `disableHighEntropy` in `redact.jsonc`
(see "Configuration" above), which turns off just the entropy check. To turn
everything off, remove the plugin from your opencode configuration (or delete
the shim in `.opencode/plugins/`) and restart opencode.

## Known limitations

- **Truncated output can spill an unredacted secret to disk.** opencode
  truncates very large tool output to a managed on-disk retention path
  *before* this hook runs; redacting the in-context string does not redact
  that spill file.
- **`output.attachments` is not scanned.** Tool-result `metadata` is scanned,
  except `metadata.toolCalls` of the `execute` tool: that is a local display
  record of nested calls (also duplicated in the structured `output.toolCalls`,
  which is likewise not scanned) the model never receives, so masking it would only
  suggest protection that does not exist (the same text sits in the stored
  `code` argument). `attachments` carries references/URLs,
  not inline text, so it is left untouched by the redactor.
- **Provider-signed reasoning is not redacted.** In the V2 session hooks, a
  `reasoning` part is left completely untouched — its text and its
  `providerMetadata` (proof-of-generation: Anthropic signature, Gemini
  thought signature, OpenAI encrypted content) travel as generated, because
  Anthropic and AWS Bedrock reject requests whose thinking blocks were
  modified after generation. A secret inside such a part is intentionally
  not replaced; redacting signed reasoning needs a provider-compatible
  confidentiality policy and a tool-use/replay regression test, tracked as
  a follow-up. Refs:
  [Anthropic — extended thinking](https://platform.claude.com/docs/en/build-with-claude/thinking),
  [AWS Bedrock — conversation inference](https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html).
- **Structured V2 scans are bounded and fail open.** Metadata, tool errors,
  and structured history inputs/results are walked with at most 10,000 value
  visits per tool-result scan or request-hook invocation, with a maximum of
  128 nested containers per path. Every string reached is scanned in full
  (large strings in bounded slices that yield to the event loop). Cyclic
  back-edges and deeper branches remain unscanned; secrets there can reach
  the provider. A payload-free warning reports each skip reason once per
  tool-result scan or request-hook invocation, while independent siblings
  remain eligible for scanning until the visit budget is exhausted.
- **Some channels are never scanned.** Provider-signed `reasoning` parts,
  `media` and `effort` parts, URI `file` blocks in tool results, and
  `output.attachments` pass through untouched.
- **A `noredact` fence in user-role text is exempt from scanning.** Subagent
  prompts authored by a model arrive as user-role text, so a fence there is
  honoured too (see "User message redaction").
- **Non-plain structured objects are not cloned or scanned in V2.**
  Copy-on-write traverses only plain objects and arrays. Date, Map, Error,
  and other class instances remain untouched, including secrets in their
  fields. Host execution errors are still redacted in place.
- **Tool-call arguments are redacted during replay.** Call IDs, names,
  signature metadata, and ordering are preserved, including unsigned parallel
  siblings. This preserves the verified Gemini signature transport contract,
  but is not a live-provider replay certification or proof that signatures
  cannot bind argument bytes; see `docs/v2-compat-audit.md`.
- **The GCP p12 (binary) check never fires.** The GCP rule only runs when
  the scanned content's extension is `.json` or `.p12`; this plugin detects
  JSON-shaped text automatically and scans it as `.json`, but `.p12` is a
  binary format with no text-based fixture that could route a text-only
  pipeline into that branch.
- **AWS access-key-id and account-id detection is not active.** Those two
  checks in the AWS rule are gated behind an `enableIDScanRule` option that
  defaults to `false` and is not set by this plugin — only the AWS
  secret-access-key check is reachable. (Access key IDs alone are not
  secrets, so this is by design, not a gap.)
- **Detection is heuristic, not a guarantee.** The recommend preset is
  vendor-pattern-based and will not catch bespoke or opaque secret formats
  — mitigated, but not eliminated, by high-entropy detection (see above).
- **Over-redaction is still possible**, though narrower in scope, on dense
  content with no whitespace at all between tokens. Redaction range
  expansion (`expandToTokenBoundaries` in `src/redact.js`) stops at
  whitespace or a structural delimiter (`" ' \` , { } [ ]`), so a finding
  inside minified JSON expands only to its enclosing value — up to the
  surrounding quote, comma, or bracket — not the entire document. Content
  that is dense in some *other* way (e.g. a long path or query string with
  no whitespace and none of those delimiter characters) can still expand
  further than the exact secret. This is the safe direction for a security
  control, and the disclosure message tells the model not to write the
  placeholder back.
- **The disclosure row is added when a session is created.** It is a visible
  message above the first prompt and is added again after each compaction. A
  session that existed before the plugin loaded gets it at its next
  compaction instead.
- **Configuration is limited to two settings** (`disableHighEntropy` and `allowToolInputs` — see
  "Configuration" above); no per-rule enable/disable beyond that, no custom
  allowlist, no threshold tuning.
- **Hook ordering relative to other `tool.execute.after` plugins is
  undefined** — opencode runs hooks sequentially in registration order.
- **Live streaming preview is not redacted.** opencode's `bash` tool
  (`src/tool/shell.ts`) streams stdout chunk-by-chunk into a live preview
  field (`ctx.metadata({ metadata: { output: ... } })`) as the command runs,
  and this is what a human watching the TUI in real time sees — entirely
  separate from, and populated *before*, the final `tool.execute.after`
  hook this plugin uses. Confirmed by direct testing (2026-09-04): a
  previously-unseen randomly generated secret, read back through `cat`,
  never reached the model (only `***REDACTED:aws***` was ever visible in
  the conversation/tool-result history — the value the LLM provider
  actually receives), but the live terminal-style rendering in the TUI can
  still show raw output while a command is executing. **This is a
  human-visible-only gap, not a model/provider leak** — the redaction
  guarantee this plugin makes (secrets don't reach the LLM or persist in
  replayed conversation history) still holds; only a live-updating visual
  preview during execution is unaffected.
- **Synthetic content in a user turn is not scanned.** `@`-mentioned file
  bodies, directory listings, decoded pastes, and subagent/task-tool prompts
  all arrive as *synthetic* parts and never reach the `prompt` hook (see
  "User message redaction" above) — a secret pasted via one of those paths
  is not redacted by that hook. Such content reaches the model through the
  request hooks, where it is scanned as ordinary message text.
- **A malformed or unterminated `noredact` fence fails safe by being
  scanned, not exempted.** If you open a fence and never close it, or close
  it with the wrong number of backticks, that content is treated as
  ordinary text and scanned like anything else — it is never silently
  dropped from scanning by a broken fence.
- **Segment-splitting can suppress the GCP JSON-key detection.** The GCP
  rule only fires when the *scanned segment* parses as JSON
  (`JSON.parse` succeeds). If a `noredact` fence splits a pasted JSON blob
  into multiple segments, no single segment may parse as valid JSON on its
  own, and the GCP rule then never fires on that message — even though the
  same content pasted as tool output, or as a user message with no fence in
  it, would be caught. This is a narrower case of a pre-existing gap: any
  prose+JSON mix already fails to parse as JSON today.
- **Possible TUI optimistic-render gap for user messages, analogous to the
  tool-output streaming-preview limitation above.** Some TUI clients may
  render the user's just-typed message optimistically before this hook's
  redacted version returns over the session event stream, similar to the
  bash live-preview gap. This has not yet been empirically confirmed (unlike
  the tool-output case, which was directly tested) — treat it as a
  suspected, not verified, human-visible-only gap until confirmed.
- **The high-entropy allowlist can be reused to smuggle a real secret.**
  Any string shaped like an allowlisted form — a git commit id, a UUID, a
  common hash-digest length, an SRI hash — is never flagged, even if it is
  reused as an actual credential rather than what it appears to be. This is
  an accepted trade-off to keep the false-positive rate bounded; it is not
  possible to distinguish "looks like a git SHA" from "is a git SHA" by
  content alone.
- **A JWT's claims are not preserved, despite signature-only targeting.**
  The entropy rule reports only the JWT's signature segment as a finding,
  but the existing token-boundary-expansion logic (unchanged, shared with
  every other rule) widens any finding to the surrounding whitespace — and
  a JWT has none internally — so the entire token is replaced by one
  placeholder in this version. The security goal (the token becomes
  unusable) is achieved in full; only the debugging convenience of keeping
  the claims readable is not.
- **An unsigned JWT (`alg: none`, empty signature) is not redacted at
  all.** Its header and payload are exempt from generic scoring by design
  (they're expected to be readable claims), and with no signature segment
  to unconditionally flag, nothing is reported. An unsigned token is not a
  bearer credential, so this is the intended outcome, but it does mean its
  claims pass through completely unprotected if they happen to contain
  something sensitive.
- **Case-uniform git-object-id/hash-digest lengths outside {7-12, 32, 40,
  64, 128} are not exempt** and are scored normally — this is deliberate
  (those are the lengths git and common hash algorithms actually produce),
  but a hex string of some other length that happens to *look* like a
  digest is not specially treated.
- **The short password-shaped check catches modest recall, by design.**
  Many real short passwords — especially word-based ones such as
  `Hunter2024!` — will not be flagged: the character-class-run cap that
  keeps ordinary identifiers from flooding the results also rejects any
  password built from dictionary words with few internal case/class
  transitions. This is the accepted precision-over-recall trade-off (see
  "High-entropy secret detection" above); it is not a bug.
- **Short password-shaped secrets under 14 characters are never caught,
  by any means.** Below that length, Shannon entropy alone cannot
  distinguish a random password from an ordinary all-distinct-character
  identifier — there is no threshold, with or without the run cap, that
  would separate them, so shorter candidates are excluded entirely rather
  than accepted at a degraded precision.
- **A password containing punctuation outside the short check's 10-symbol
  set (`. , = & * ? / \ < > ( ) [ ] { } | " '` and the backtick) is
  invisible to that check** even within the 14–22 character window,
  because such punctuation splits the candidate into shorter fragments the
  same way it always has. A password built entirely from the 10 included
  symbols plus letters and digits is unaffected.

## History and request ownership

Every path this plugin writes is either a provider-bound payload or a record
the host explicitly surfaces through a hook — and it is deliberately one or
the other, never both by accident:

- **Session hooks (`context` / `generate` / `compaction` / `title`).** The host
  derives the hook-bound `system`/`messages` fresh on every provider call
  and consumes the hook's result only for the outgoing request; the
  session's persisted message history is re-derived from storage on the
  next call. Nested tool inputs can still share stored objects. The handler
  therefore replaces array *slots* copy-on-write: no part object or shared
  nested object is written in place (pinned by deep-frozen-parts,
  identity, and untouched-original tests in
  `test/plugin-conformance.test.js`). The full trace against v2.0.26
  source is in `docs/v2-compat-audit.md`, "V2 content-part and ownership contracts".
- **`tool.execute.after`.** The object this hook receives backs the tool's
  visible result (and, for an error, the execution's `Tool.Error` the host
  persists). Redacting it therefore rewrites both the provider-bound payload
  and the tool record — intended: the placeholder the provider sees is the
  one the record keeps.
- **Provider-signed reasoning is untouched on every path.** See
  "Known limitations" above; scanning it requires a provider-compatible
  confidentiality policy and is tracked as a follow-up.

## Development

```bash
npm test
```

Tests use [vitest](https://vitest.dev). `test/fixtures.js` contains one
verified-real fixture per reachable secretlint rule, derived empirically by
probing the installed rule bundle rather than invented from documentation —
see `design.md` D2 for why the fixture list, not hand-derivation, is the
source of truth.
