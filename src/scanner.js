// Per-session scan memo. A completed scan of identical input yields
// byte-identical redacted text, so the request prefix stays stable across
// calls even if a later scan would fail or time out.
//
// Only completed scans are stored (`ok`): a timeout or scanner error reports
// `redactionCount: 0` exactly like a clean scan and must be retried. Keys are
// SHA-256 digests (never the text); values hold the redaction spans, or the
// redacted output only for a prompt with a `noredact` fence, so the memo never
// retains a detected secret. Digests are never logged.
//
// With a `store` (src/memo-store.js) completed redactions also survive a
// restart: memo keys become keyed digests, a session's persisted spans are
// loaded once before its first scan, and each new redaction is written
// behind the request. A replay re-applies the spans to the live text and
// rescans when they do not fit.

import { createHash } from "node:crypto";
import { applySpans, scanAndRedact, redactUserMessage } from "./redact.js";

const MAX_ENTRIES_PER_SESSION = 4096;
const MAX_CHARS_PER_SESSION = 2_000_000;
const MAX_TRACKED_SESSIONS = 32;
// Rough size of one span in the per-session memory budget, which counts characters.
const SPAN_MEMORY_CHARS = 64;

function memoKey(text, honorNoRedact, configId) {
  return createHash("sha256").update(`${honorNoRedact ? 1 : 0}\0${configId}\0`).update(text).digest("hex");
}

function newSession() {
  return { entries: new Map(), chars: 0, inflight: new Map(), warnedIncomplete: false, hydration: null };
}

/**
 * @param {{
 *   lint: (text: string) => Promise<unknown[]>,
 *   configId?: string,
 *   maxEntries?: number,
 *   maxChars?: number,
 *   maxSessions?: number,
 *   log?: Function,
 *   store?: ReturnType<typeof import("./memo-store.js").createMemoStore>,
 * }} params `configId` identifies the linter configuration, so a memo can
 *   never outlive a configuration change.
 */
export function createScanner({
  lint,
  configId = "",
  maxEntries = MAX_ENTRIES_PER_SESSION,
  maxChars = MAX_CHARS_PER_SESSION,
  maxSessions = MAX_TRACKED_SESSIONS,
  log = () => {},
  store,
}) {
  const sessions = new Map();

  function sessionState(sessionID) {
    let state = sessions.get(sessionID);
    if (state) {
      sessions.delete(sessionID);
    } else {
      state = newSession();
    }
    sessions.set(sessionID, state);
    while (sessions.size > maxSessions) {
      sessions.delete(sessions.keys().next().value);
    }
    return state;
  }

  /** Loads a session's persisted entries once; `store.hydrate` never rejects, a failure leaves the memo as it was. */
  function hydrate(sessionID, state) {
    state.hydration ??= store.hydrate(sessionID).then((loaded) => {
      for (const [key, entry] of loaded) {
        if (!state.entries.has(key)) remember(state, key, entry);
      }
    });
    return state.hydration;
  }

  /**
   * A result with spans is kept as its spans; one without (a prompt with a
   * `noredact` fence) keeps its redacted text, so a replay never needs the
   * original. `at` is the persisted timestamp; it is unset when nothing was
   * persisted (no store, or the write queue was full), and then never touched.
   */
  function remember(state, key, result) {
    const redacted = result.redactionCount > 0 && !result.spans ? result.text : null;
    const chars = redacted?.length ?? (result.spans?.length ?? 0) * SPAN_MEMORY_CHARS;
    state.entries.set(key, { redacted, spans: result.spans ?? null, at: result.at, redactionCount: result.redactionCount, ruleIds: result.ruleIds, chars });
    state.chars += chars;
    while (state.entries.size > maxEntries || state.chars > maxChars) {
      const [oldestKey, oldest] = state.entries.entries().next().value;
      forgetEntry(state, oldestKey, oldest);
    }
  }

  /** The redacted text for a memo hit, or `null` when its spans do not fit `text`. */
  function replay(hit, text) {
    if (hit.redactionCount === 0) return text;
    return hit.spans ? applySpans(text, hit.spans) : hit.redacted;
  }

  function forgetEntry(state, key, entry) {
    state.entries.delete(key);
    state.chars -= entry.chars;
  }

  /** Scans without the memo; callers see `{ text, redactionCount, ruleIds, ok }` plus `spans` for a redaction. */
  async function compute(text, honorNoRedact, state) {
    const result = honorNoRedact ? await redactUserMessage(text, { lint }) : await scanAndRedact(text, { lint });
    if (!result.ok && !state?.warnedIncomplete) {
      if (state) state.warnedIncomplete = true;
      log("warn", "scan incomplete; text may not be fully redacted");
    }
    return result;
  }

  const withoutSpans = ({ text, redactionCount, ruleIds, ok }) => ({ text, redactionCount, ruleIds, ok });

  /**
   * Scans `text`, honouring the user-role `noredact` fence when
   * `honorNoRedact` is set. Returns `{ text, redactionCount, ruleIds, ok }`.
   */
  async function scan(text, { sessionID, honorNoRedact = false } = {}) {
    if (typeof text !== "string" || text.length === 0 || sessionID === undefined) {
      return withoutSpans(await compute(text, honorNoRedact));
    }

    const state = sessionState(sessionID);
    if (store) await hydrate(sessionID, state);
    const digest = memoKey(text, honorNoRedact, configId);
    const key = store ? store.keyed(digest) : digest;

    const hit = state.entries.get(key);
    if (hit) {
      const replayed = replay(hit, text);
      if (replayed !== null) {
        state.entries.delete(key);
        state.entries.set(key, hit);
        store?.touch(sessionID, key, hit);
        return { text: replayed, redactionCount: hit.redactionCount, ruleIds: hit.ruleIds, ok: true };
      }
      forgetEntry(state, key, hit);
      store?.discard(sessionID, key);
    }

    const pending = state.inflight.get(key);
    if (pending) {
      const shared = withoutSpans(await pending);
      return { ...shared, text: shared.redactionCount > 0 ? shared.text : text };
    }

    const running = compute(text, honorNoRedact, state);
    state.inflight.set(key, running);
    try {
      const result = await running;
      if (result.ok) {
        const at = store && result.spans ? store.put(sessionID, key, result.spans) : undefined;
        remember(state, key, { ...result, at });
      }
      return withoutSpans(result);
    } finally {
      state.inflight.delete(key);
    }
  }

  return {
    scan,
    forget: (sessionID) => void sessions.delete(sessionID),
    clear: () => sessions.clear(),
  };
}
