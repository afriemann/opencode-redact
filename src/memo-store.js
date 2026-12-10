// Durable copy of the scanner memo in the host's plugin storage, so a restart
// replays completed redactions byte for byte and the provider prompt cache
// stays warm (see openspec/specs/scan-performance/spec.md).
//
// Layout: `memo/<sessionID>/<fingerprint>/<hmac>`, one record per entry, so one
// session is removable by prefix whatever rule set wrote its entries. Only the
// `memo/` namespace is ever scanned or swept. Every storage failure is a miss: nothing here may
// block or alter a request.

import { createHmac } from "node:crypto";
import { errorFields } from "./logger.js";

const NAMESPACE = "memo/";
const REDACTION_MARKER = "***REDACTED:";
const DAY_MS = 86_400_000;
const DEFAULT_TTL_MS = 30 * DAY_MS;
const DEFAULT_MAX_ENTRIES = 20_000;
const DEFAULT_MAX_CHARS = 20_000_000;
const DEFAULT_MAX_ENTRY_CHARS = 2_000_000;
const DEFAULT_MAX_SESSION_ENTRIES = 4096;
const DEFAULT_MAX_SESSION_CHARS = 2_000_000;
const DEFAULT_PAGE_SIZE = 500;
const DEFAULT_HYDRATE_TIMEOUT_MS = 300;
const DEFAULT_SWEEP_EVERY_PUTS = 1000;
const MAX_RULE_IDS = 64;
const MAX_PENDING_WRITES = 256;
const MAX_TOMBSTONES = 256;
// Bounds a scan loop against a host that never ends its cursor.
const MAX_PAGES = 1000;

/**
 * @param {{
 *   storage: { get: Function, set: Function, remove: Function, scan: Function },
 *   key: Buffer,
 *   fingerprint: string,
 *   ttlMs?: number, maxEntries?: number, maxChars?: number, maxEntryChars?: number,
 *   maxSessionEntries?: number, maxSessionChars?: number, pageSize?: number, hydrateTimeoutMs?: number,
 *   sweepEveryPuts?: number, now?: () => number, log?: Function,
 * }} params `fingerprint` names the rule set the entries were produced under;
 *   entries of any other fingerprint are never replayed.
 */
export function createMemoStore({
  storage,
  key,
  fingerprint,
  ttlMs = DEFAULT_TTL_MS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxChars = DEFAULT_MAX_CHARS,
  maxEntryChars = DEFAULT_MAX_ENTRY_CHARS,
  maxSessionEntries = DEFAULT_MAX_SESSION_ENTRIES,
  maxSessionChars = DEFAULT_MAX_SESSION_CHARS,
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

  const isValidEntry = (value) =>
    value !== null &&
    typeof value === "object" &&
    typeof value.redacted === "string" &&
    value.redacted.length <= maxEntryChars &&
    value.redacted.includes(REDACTION_MARKER) &&
    Number.isInteger(value.redactionCount) &&
    value.redactionCount >= 1 &&
    Array.isArray(value.ruleIds) &&
    value.ruleIds.length <= MAX_RULE_IDS &&
    value.ruleIds.every((id) => typeof id === "string") &&
    Number.isFinite(value.at) &&
    value.at <= now() + DAY_MS;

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

  async function withDeadline(work, cancel) {
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        cancel();
        resolve(undefined);
      }, hydrateTimeoutMs);
      timer.unref?.();
    });
    try {
      return (await Promise.race([work, deadline])) ?? [];
    } catch (err) {
      warn(err);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /** Removes invalid and expired entries, then the oldest beyond the global limits. */
  async function runSweep() {
    const kept = [];
    let chars = 0;
    try {
      await draining;
      for await (const entries of pages(NAMESPACE)) {
        for (const { key: storageKey, value } of entries) {
          if (isValidEntry(value) && now() - value.at <= ttlMs) {
            kept.push({ storageKey, at: value.at, chars: value.redacted.length });
            chars += value.redacted.length;
          } else {
            await removeQuietly(storageKey);
          }
        }
      }
      kept.sort((a, b) => a.at - b.at);
      let oldest = 0;
      while (kept.length - oldest > maxEntries || chars > maxChars) {
        chars -= kept[oldest].chars;
        await removeQuietly(kept[oldest].storageKey);
        oldest += 1;
      }
    } catch (err) {
      warn(err);
    }
  }

  const sweep = () => (sweeping ??= runSweep().finally(() => (sweeping = null)));

  return {
    /** Keyed digest of a memo key: what a persisted entry is addressed by. */
    keyed: (memoKey) => createHmac("sha256", key).update(memoKey).digest("hex"),

    /**
     * The newest valid persisted entries of one session, within the in-memory
     * budget, as `[keyed, entry]`; never rejects.
     */
    hydrate: (sessionID) => {
      const prefix = sessionPrefix(sessionID);
      if (prefix === null) return Promise.resolve([]);
      const ownPrefix = `${prefix}${fingerprint}/`;
      let cancelled = false;
      const load = async () => {
        const candidates = [];
        for await (const entries of pages(ownPrefix, () => cancelled)) {
          for (const { key: storageKey, value } of entries) {
            if (isValidEntry(value)) candidates.push({ storageKey, value });
            else void removeQuietly(storageKey);
          }
        }
        candidates.sort((a, b) => b.value.at - a.value.at);
        const loaded = [];
        let chars = 0;
        for (const { storageKey, value } of candidates) {
          chars += value.redacted.length;
          if (loaded.length >= maxSessionEntries || chars > maxSessionChars) break;
          loaded.push([storageKey.slice(ownPrefix.length), { redacted: value.redacted, redactionCount: value.redactionCount, ruleIds: value.ruleIds }]);
        }
        return loaded.reverse();
      };
      return withDeadline(load(), () => {
        cancelled = true;
      });
    },

    /** Queues a completed, redacted result for writing; never awaited, never throws. */
    put: (sessionID, keyed, result) => {
      const prefix = sessionPrefix(sessionID);
      if (prefix === null || deleted.has(sessionID) || result.text.length > maxEntryChars || queue.length >= MAX_PENDING_WRITES) return;
      queue.push({
        storageKey: `${prefix}${fingerprint}/${keyed}`,
        value: { redacted: result.text, redactionCount: result.redactionCount, ruleIds: result.ruleIds, at: now() },
      });
      void drain();
      putsSinceSweep += 1;
      if (putsSinceSweep >= sweepEveryPuts) {
        putsSinceSweep = 0;
        void sweep();
      }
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
