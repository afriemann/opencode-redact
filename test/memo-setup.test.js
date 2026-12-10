// spec: openspec/specs/scan-performance/spec.md
//
// Plugin wiring of the persisted redaction memo: the key file, the rule-set
// fingerprint, the session.deleted removal and the startup sweep.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEY_FILE_ENV } from "../src/memo-key.js";
import { loadV2 } from "./host.js";
import { SECRET, stubLint } from "./stub-lint.js";
import { fakeStorage, flush } from "./storage.js";

const DAY_MS = 86_400_000;
const PROMPT = `token ${SECRET}`;

let keyDir;
const cleanups = [];

beforeEach(() => {
  keyDir = mkdtempSync(join(tmpdir(), "opencode-redact-setup-"));
  process.env[KEY_FILE_ENV] = join(keyDir, "memo.key");
});

afterEach(async () => {
  delete process.env[KEY_FILE_ENV];
  while (cleanups.length > 0) await cleanups.pop()();
});

/** Starts the plugin over `storage`; returns its host and the stub linter it scans with. */
async function start(storage, { disableHighEntropy = false } = {}) {
  const lint = stubLint();
  const host = await loadV2(
    {
      _createSecretlintConfigOverride: async () => ({ rules: [] }),
      _createLinterOverride: () => lint,
      _loadPluginConfigOverride: async () => ({ disableHighEntropy }),
    },
    { storage },
  );
  cleanups.push(host.cleanup);
  return { ...host, lint };
}

async function submit(host, sessionID = "s1") {
  const event = { sessionID, prompt: { text: PROMPT } };
  await host.hooks.prompt(event);
  await flush();
  return event.prompt.text;
}

describe("persisted redaction memo wiring", () => {
  it("A changed configuration is not replayed", async () => {
    const storage = fakeStorage();
    const first = await start(storage);
    const redacted = await submit(first);
    await first.cleanup();
    cleanups.pop();

    const same = await start(storage);
    expect(await submit(same)).toBe(redacted);
    expect(same.lint).not.toHaveBeenCalled();
    await same.cleanup();
    cleanups.pop();

    const changed = await start(storage, { disableHighEntropy: true });
    expect(await submit(changed)).toBe(redacted);
    expect(changed.lint).toHaveBeenCalledTimes(1);
  });

  it("A missing key makes entries unreachable", async () => {
    const storage = fakeStorage();
    const first = await start(storage);
    const redacted = await submit(first);
    await first.cleanup();
    cleanups.pop();

    const keyPath = process.env[KEY_FILE_ENV];
    rmSync(keyPath);
    const second = await start(storage);
    expect(await submit(second)).toBe(redacted);
    expect(second.lint).toHaveBeenCalledTimes(1);
    expect(existsSync(keyPath)).toBe(true);
    expect(new Set([...storage.data.keys()].map((key) => key.split("/")[2])).size).toBe(2);
  });

  it("An unwritable key file disables persistence", async () => {
    const blocker = join(keyDir, "blocker");
    writeFileSync(blocker, "not a directory");
    process.env[KEY_FILE_ENV] = join(blocker, "memo.key");
    const storage = fakeStorage();
    const host = await start(storage);
    expect(await submit(host)).toContain("***REDACTED:");
    expect(storage.set).not.toHaveBeenCalled();
    expect(storage.scan).not.toHaveBeenCalled();
  });

  it("Entries are removed with their session", async () => {
    const storage = fakeStorage();
    const host = await start(storage);
    await submit(host, "s1");
    await submit(host, "s2");
    expect(storage.data.size).toBe(2);
    host.emit({ type: "session.deleted", data: { sessionID: "s1" } });
    await flush();
    expect([...storage.data.keys()].map((key) => key.split("/")[1])).toEqual(["s2"]);
  });

  it("Expired and over-limit entries are swept", async () => {
    const storage = fakeStorage();
    storage.data.set("memo/s1/stale-fingerprint/abc", { redacted: "x ***REDACTED:stub***", redactionCount: 1, ruleIds: ["stub"], at: Date.now() - 31 * DAY_MS });
    const host = await start(storage);
    await submit(host);
    await host.cleanup();
    cleanups.pop();
    const [persisted] = [...storage.data.keys()].filter((key) => !key.startsWith("memo/s1/stale-fingerprint/"));
    storage.data.set(persisted, { ...storage.data.get(persisted), at: Date.now() - 31 * DAY_MS });
    await start(storage);
    await flush();
    expect(storage.data.size).toBe(0);
  });
});
