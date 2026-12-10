// spec: openspec/specs/scan-performance/spec.md
import { describe, it, expect, vi } from "vitest";
import { createScanner } from "../src/scanner.js";
import { createMemoStore } from "../src/memo-store.js";
import { SECRET, stubLint } from "./stub-lint.js";
import { fakeStorage, flush } from "./storage.js";

const KEY = Buffer.alloc(32, 7);
const NOW = 1_700_000_000_000;
const DAY_MS = 86_400_000;

function makeStore(storage, overrides = {}) {
  return createMemoStore({ storage, key: KEY, fingerprint: "fp1", now: () => NOW, ...overrides });
}

const failingLint = () => vi.fn(async () => Object.assign([], { incomplete: true }));
const secretText = `token ${SECRET}`;

/** Scans once with a fresh scanner and waits for the writes to land. */
async function persist(storage, text = secretText, options = { sessionID: "s1" }, storeOverrides = {}) {
  const scanner = createScanner({ lint: stubLint(), store: makeStore(storage, storeOverrides) });
  const result = await scanner.scan(text, options);
  await flush();
  return result;
}

describe("persisted redactions", () => {
  it("A redaction is replayed after a restart", async () => {
    const storage = fakeStorage();
    await persist(storage, "nothing here");
    const first = await persist(storage);
    expect(storage.data.size).toBe(1);
    expect(JSON.stringify([...storage.data])).not.toContain(SECRET);
    storage.scan.mockClear();

    const lint = failingLint();
    const restarted = createScanner({ lint, store: makeStore(storage) });
    const [replayed] = await Promise.all([
      restarted.scan(secretText, { sessionID: "s1" }),
      restarted.scan("other", { sessionID: "s1" }),
    ]);
    expect(replayed).toEqual(first);
    expect(replayed.text).toContain("***REDACTED:");
    expect(lint).toHaveBeenCalledTimes(1);
    expect(storage.scan).toHaveBeenCalledTimes(1);
  });

  it("A partly completed scan is not replayed after a restart", async () => {
    const storage = fakeStorage();
    const partial = vi.fn(async (text) => Object.assign(await stubLint()(text), { incomplete: true }));
    const scanner = createScanner({ lint: partial, store: makeStore(storage) });
    const result = await scanner.scan(secretText, { sessionID: "s1" });
    await flush();
    expect(result).toMatchObject({ ok: false });
    expect(result.redactionCount).toBeGreaterThan(0);
    expect(storage.data.size).toBe(0);
    const lint = stubLint();
    await createScanner({ lint, store: makeStore(storage) }).scan(secretText, { sessionID: "s1" });
    expect(lint).toHaveBeenCalledTimes(1);
  });

  it("A fenced prompt is not persisted", async () => {
    const storage = fakeStorage();
    const prompt = `\`\`\`noredact\n${SECRET}\n\`\`\`\nand ${SECRET}`;
    const first = await persist(storage, prompt, { sessionID: "s1", honorNoRedact: true });
    expect(first.redactionCount).toBeGreaterThan(0);
    expect(storage.data.size).toBe(0);
    const lint = stubLint();
    await createScanner({ lint, store: makeStore(storage) }).scan(prompt, { sessionID: "s1", honorNoRedact: true });
    expect(lint).toHaveBeenCalledTimes(1);
  });

  it("A malformed entry is rescanned and removed", async () => {
    const damages = [
      { redacted: undefined },
      { redactionCount: 0 },
      { ruleIds: "stub" },
      { ruleIds: ["stub", 7] },
      { redacted: "token plain" },
      { at: "yesterday" },
    ];
    for (const damage of damages) {
      const storage = fakeStorage();
      await persist(storage);
      const [key] = [...storage.data.keys()];
      storage.data.set(key, { ...storage.data.get(key), ...damage });
      const lint = stubLint();
      const result = await createScanner({ lint, store: makeStore(storage) }).scan(secretText, { sessionID: "s1" });
      await flush();
      expect(lint, JSON.stringify(damage)).toHaveBeenCalledTimes(1);
      expect(result.text).toContain("***REDACTED:");
      expect(storage.remove).toHaveBeenCalledWith(key);
      expect(storage.data.get(key)).toMatchObject({ redactionCount: 1 });
    }
  });

  it("Storage failure does not block redaction", async () => {
    const storage = fakeStorage();
    storage.scan.mockImplementation(() => new Promise(() => {}));
    storage.set.mockRejectedValue(new Error("disk full"));
    const log = vi.fn();
    const scanner = createScanner({ lint: stubLint(), log, store: makeStore(storage, { hydrateTimeoutMs: 20, log }) });
    const started = Date.now();
    const result = await scanner.scan(secretText, { sessionID: "s1" });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.text).toContain("***REDACTED:");
    await scanner.scan(`other ${SECRET}`, { sessionID: "s1" });
    await flush();
    expect(log.mock.calls.filter(([level]) => level === "warn")).toHaveLength(1);
  });
});

describe("persisted entry lifecycle", () => {
  const sessionsOf = (storage) => [...storage.data.keys()].map((key) => key.split("/")[1]);

  it("Entries are removed with their session", async () => {
    const storage = fakeStorage();
    for (const text of ["a", "b", "c", "d", "e"]) await persist(storage, `${text} ${SECRET}`);
    await persist(storage, secretText, { sessionID: "s2" });
    const store = makeStore(storage, { pageSize: 2 });
    await store.removeSession("s1");
    expect(sessionsOf(storage)).toEqual(["s2"]);

    store.put("s1", store.keyed("late"), { text: "x ***REDACTED:stub***", redactionCount: 1, ruleIds: ["stub"] });
    await flush();
    expect(sessionsOf(storage)).toEqual(["s2"]);
  });

  it("Expired and over-limit entries are swept", async () => {
    const storage = fakeStorage();
    const entry = (at, redacted = "x ***REDACTED:stub***") => ({ redacted, redactionCount: 1, ruleIds: ["stub"], at });
    storage.data.set("other/record", { untouched: true });
    storage.data.set("memo/s/fp1/expired", entry(NOW - 31 * DAY_MS));
    storage.data.set("memo/s/fp0/expired-old-rules", entry(NOW - 31 * DAY_MS));
    storage.data.set("memo/s/fp1/old", entry(NOW - 3 * DAY_MS));
    storage.data.set("memo/s/fp1/mid", entry(NOW - 2 * DAY_MS));
    storage.data.set("memo/s/fp0/recent-old-rules", entry(NOW - DAY_MS));
    await makeStore(storage, { maxEntries: 2, pageSize: 2 }).sweep();
    expect([...storage.data.keys()].sort()).toEqual(["memo/s/fp0/recent-old-rules", "memo/s/fp1/mid", "other/record"]);

    const limited = fakeStorage();
    const result = (text) => ({ text, redactionCount: 1, ruleIds: ["stub"] });
    const store = makeStore(limited, { maxEntryChars: 40, maxEntries: 2, sweepEveryPuts: 4 });
    store.put("s1", "huge", result(`${"x".repeat(60)} ***REDACTED:stub***`));
    for (const name of ["a", "b", "c", "d"]) store.put("s1", name, result(`${name} ***REDACTED:stub***`));
    for (let i = 0; i < 20; i += 1) await flush();
    expect(limited.data.has("memo/s1/fp1/huge")).toBe(false);
    expect(limited.data.size).toBe(2);
  });

  it("Entries are removed with their session whatever rule set wrote them", async () => {
    const storage = fakeStorage();
    const entry = { redacted: "x ***REDACTED:stub***", redactionCount: 1, ruleIds: ["stub"], at: NOW };
    storage.data.set("memo/s1/fp0/a", entry);
    storage.data.set("memo/s1/fp1/b", entry);
    storage.data.set("memo/s10/fp1/c", entry);
    await makeStore(storage).removeSession("s1");
    expect([...storage.data.keys()]).toEqual(["memo/s10/fp1/c"]);
  });

  it("A restarted session replays its newest entries within the memory budget", async () => {
    const storage = fakeStorage();
    const entry = (name, at) => ({ redacted: `${name} ***REDACTED:stub***`, redactionCount: 1, ruleIds: ["stub"], at });
    for (const [name, at] of [["a", 1], ["b", 2], ["c", 3], ["d", 4]]) storage.data.set(`memo/s1/fp1/${name}`, entry(name, NOW - 5 + at));
    const loaded = await makeStore(storage, { maxSessionEntries: 2 }).hydrate("s1");
    expect(loaded.map(([name]) => name)).toEqual(["c", "d"]);
    const small = await makeStore(storage, { maxSessionChars: 40 }).hydrate("s1");
    expect(small.map(([name]) => name)).toEqual(["c", "d"].slice(1));
  });
});
