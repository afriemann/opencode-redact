// In-memory fake of the V2 plugin `ctx.storage` (get/set/remove/scan), with the
// host's scan semantics: ascending key order, literal prefix range, exclusive
// `after` cursor, `next` set to the last returned key when more rows remain.

import { vi } from "vitest";

const MAX_SCAN_LIMIT = 1000;
const DEFAULT_SCAN_LIMIT = 100;

export function fakeStorage() {
  const data = new Map();
  const storage = {
    data,
    get: vi.fn(async (key) => data.get(key)),
    set: vi.fn(async (key, value) => void data.set(key, structuredClone(value))),
    remove: vi.fn(async (key) => void data.delete(key)),
    scan: vi.fn(async ({ prefix, after, limit = DEFAULT_SCAN_LIMIT }) => {
      const size = Math.min(Math.max(Math.floor(limit), 1), MAX_SCAN_LIMIT);
      const rows = [...data.keys()]
        .filter((key) => key.startsWith(prefix) && (after === undefined || key > after))
        .sort()
        .slice(0, size + 1);
      const entries = rows.slice(0, size).map((key) => ({ key, value: data.get(key) }));
      return rows.length <= size ? { entries } : { entries, next: entries[entries.length - 1].key };
    }),
  };
  return storage;
}

/** Lets pending fire-and-forget writes settle. */
export const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
