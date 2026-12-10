// Durable copy of the scanner memo in the host's plugin storage, so a restart
// replays completed redactions byte for byte and the provider prompt cache
// stays warm (see openspec/specs/scan-performance/spec.md).
//
// An entry holds redaction spans, a timestamp and an integrity tag only: no
// input text and no redacted text is ever at rest. Replay re-applies the spans
// to the live text. The tag (an HMAC over the entry address and its spans)
// makes a span list that was edited in storage unreachable.
//
// Layout: `memo/<sessionID>/<fingerprint>/<hmac>`, one record per entry, so one
// session is removable by prefix whatever rule set wrote its entries. Only the
// `memo/` namespace is ever scanned or swept. Every storage failure is a miss: nothing here may
// block or alter a request.

import { createHmac, timingSafeEqual } from "node:crypto";
import { errorFields } from "./logger.js";
import { isValidSpan } from "./redact.js";

const NAMESPACE = "memo/";
const DAY_MS = 86_400_000;
const DEFAULT_TTL_MS = 30 * DAY_MS;
const DEFAULT_MAX_ENTRIES = 20_000;
const DEFAULT_MAX_SESSION_ENTRIES = 4096;
const DEFAULT_PAGE_SIZE = 500;
const DEFAULT_HYDRATE_TIMEOUT_MS = 300;
const DEFAULT_SWEEP_EVERY_PUTS = 1000;
const MAX_SPANS = 1000;
const CLOCK_SKEW_MS = 5 * 60_000;
// A replayed entry older than this is rewritten, so retention never expires an active session.
const TOUCH_AFTER_MS = DAY_MS;
const MAX_PENDING_WRITES = 256;
const MAX_TOMBSTONES = 256;
// Bounds a scan loop against a host that never ends its cursor.
const MAX_PAGES = 1000;

/**
 * Integrity tag of an entry: binds its spans and timestamp to the storage key
 * they are stored under, which carries the session, rule-set fingerprint and
 * keyed address, so an entry cannot be moved or aged without the key.
 */
export const entryTag = (key, storageKey, at, spans) =>
  createHmac("sha256", key).update(`span-entry\0${storageKey}\0${at}\0${JSON.stringify(spans)}`).digest("hex");

const TAG_PATTERN = /^[0-9a-f]{64}$/;
const sameTag = (a, b) => typeof a === "string" && TAG_PATTERN.test(a) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * @param {{
 *   storage: { get: Function, set: Function, remove: Function, scan: Function },
 *   key: Buffer,
 *   fingerprint: string,
 *   ttlMs?: number, maxEntries?: number, maxSessionEntries?: number, pageSize?: number,
 *   hydrateTimeoutMs?: number, sweepEveryPuts?: number, now?: () => number, log?: Function,
 * }} params `fingerprint` names the rule set the entries were produced under;
 *   entries of any other fingerprint are never replayed.
 */
export function createMemoStore({
  storage,
  key,
  fingerprint,
  ttlMs = DEFAULT_TTL_MS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxSessionEntries = DEFAULT_MAX_SESSION_ENTRIES,
  pageSize = DEFAULT_PAGE_SIZE,
  hydrateTimeoutMs = DEFAULT_HYDRATE_TIMEOUT_MS,
  sweepEveryPuts = DEFAULT_SWEEP_EVERY_PUTS,
  now = Date.now,
  log = () => {},
}) {
  let warned = false;

  const warn = (err) => {
    if (warned) return;
    warned = true;
    log("warn", "redaction memo storage failed; persistence degraded", errorFields(err));
  };

  /** `null` when the session id cannot be encoded: such a session is simply not persisted. */
  const sessionPrefix = (sessionID) => {
    try {
      return `${NAMESPACE}${encodeURIComponent(sessionID)}/`;
    } catch {
      return null;
    }
  };

  const isValidSpanList = (spans) => Array.isArray(spans) && spans.length >= 1 && spans.length <= MAX_SPANS && spans.every(isValidSpan);

  /** Shape and age. Authenticity is checked only on hydrate: an entry another key wrote is not ours to sweep. */
  const isValidEntry = (value) =>
    value !== null &&
    typeof value === "object" &&
    isValidSpanList(value.spans) &&
    Number.isFinite(value.at) &&
    value.at <= now() + CLOCK_SKEW_MS &&
    now() - value.at <= ttlMs;

  const isAuthentic = (value, storageKey) => sameTag(value.tag, entryTag(key, storageKey, value.at, value.spans));

  const ruleIdsOf = (spans) => [...new Set(spans.flatMap((span) => span[2]))].sort();

  async function* pages(prefix, isCancelled = () => false) {
    let after;
    for (let page = 0; page < MAX_PAGES && !isCancelled(); page += 1) {
      const result = await storage.scan({ prefix, after, limit: pageSize });
      yield result.entries;
      after = result.next;
      if (after === undefined) return;
    }
  }

  const removeQuietly = (storageKey) =>
    Promise.resolve()
      .then(() => storage.remove(storageKey))
      .catch(warn);

  const queue = [];
  const deleted = new Set();
  let draining = null;
  let inflightWrite = Promise.resolve();
  let putsSinceSweep = 0;
  let sweeping = null;

  async function writeQueued() {
    while (queue.length > 0) {
      const { storageKey, value } = queue.shift();
      inflightWrite = Promise.resolve()
        .then(() => storage.set(storageKey, value))
        .catch(warn);
      await inflightWrite;
    }
  }

  const drain = () => (draining ??= writeQueued().finally(() => (draining = null)));

  /**
   * Resolves with `work`, or with `partial()` when the hydration deadline passes
   * or `work` rejects: what was loaded by then is still replayed.
   */
  async function withDeadline(work, partial) {
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve(partial()), hydrateTimeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([work, deadline]);
    } catch (err) {
      warn(err);
      return partial();
    } finally {
      clearTimeout(timer);
    }
  }

  /** Removes invalid and expired entries, then the oldest beyond the global limit. */
  async function runSweep() {
    const kept = [];
    try {
      await draining;
      for await (const entries of pages(NAMESPACE)) {
        for (const { key: storageKey, value } of entries) {
          if (isValidEntry(value)) {
            kept.push({ storageKey, at: value.at });
          } else {
            await removeQuietly(storageKey);
          }
        }
      }
      kept.sort((a, b) => a.at - b.at);
      let oldest = 0;
      while (kept.length - oldest > maxEntries) {
        await removeQuietly(kept[oldest].storageKey);
        oldest += 1;
      }
    } catch (err) {
      warn(err);
    }
  }

  /**
   * Queues a completed redaction's spans for writing; never awaited, never
   * throws. Returns the entry's timestamp, or `undefined` when nothing was queued.
   */
  function put(sessionID, keyed, spans) {
    const prefix = sessionPrefix(sessionID);
    if (prefix === null || deleted.has(sessionID) || !isValidSpanList(spans) || queue.length >= MAX_PENDING_WRITES) return undefined;
    const at = now();
    const storageKey = `${prefix}${fingerprint}/${keyed}`;
    queue.push({ storageKey, value: { spans, at, tag: entryTag(key, storageKey, at, spans) } });
    void drain();
    putsSinceSweep += 1;
    if (putsSinceSweep >= sweepEveryPuts) {
      putsSinceSweep = 0;
      void sweep();
    }
    return at;
  }

  const sweep = () => (sweeping ??= runSweep().finally(() => (sweeping = null)));

  return {
    /** Keyed digest of a memo key: what a persisted entry is addressed by. */
    keyed: (memoKey) => createHmac("sha256", key).update(memoKey).digest("hex"),

    /**
     * The newest valid persisted entries of one session, up to the per-session
     * limit, as `[keyed, { spans, at, redactionCount, ruleIds }]`; never rejects.
     * A deadline or failure part-way yields the entries loaded so far.
     */
    hydrate: (sessionID) => {
      const prefix = sessionPrefix(sessionID);
      if (prefix === null) return Promise.resolve([]);
      const ownPrefix = `${prefix}${fingerprint}/`;
      const candidates = [];
      let cancelled = false;
      const load = async () => {
        for await (const entries of pages(ownPrefix, () => cancelled)) {
          for (const { key: storageKey, value } of entries) {
            if (isValidEntry(value) && isAuthentic(value, storageKey)) candidates.push({ storageKey, value });
            else void removeQuietly(storageKey);
          }
        }
        return newest();
      };
      const newest = () => {
        cancelled = true;
        return candidates
          .toSorted((a, b) => b.value.at - a.value.at)
          .slice(0, maxSessionEntries)
          .map(({ storageKey, value }) => [
            storageKey.slice(ownPrefix.length),
            { spans: value.spans, at: value.at, redactionCount: value.spans.length, ruleIds: ruleIdsOf(value.spans) },
          ])
          .reverse();
      };
      return withDeadline(load(), newest);
    },

    put,

    /** Rewrites a replayed entry that has aged past a day, so an active session never expires. */
    touch: (sessionID, keyed, entry) => {
      if (entry.at === undefined || now() - entry.at <= TOUCH_AFTER_MS) return;
      entry.at = put(sessionID, keyed, entry.spans) ?? entry.at;
    },

    /** Removes one entry that did not fit the text it was replayed on. */
    discard: (sessionID, keyed) => {
      const prefix = sessionPrefix(sessionID);
      if (prefix !== null) void removeQuietly(`${prefix}${fingerprint}/${keyed}`);
    },

    /** Removes every persisted entry of a session; later writes for it are dropped. */
    removeSession: async (sessionID) => {
      const prefix = sessionPrefix(sessionID);
      if (prefix === null) return;
      deleted.add(sessionID);
      if (deleted.size > MAX_TOMBSTONES) deleted.delete(deleted.values().next().value);
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i].storageKey.startsWith(prefix)) queue.splice(i, 1);
      }
      try {
        await inflightWrite;
        for await (const entries of pages(prefix)) {
          await Promise.all(entries.map((entry) => removeQuietly(entry.key)));
        }
      } catch (err) {
        warn(err);
      }
    },

    sweep,
  };
}
