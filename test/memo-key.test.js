// spec: openspec/specs/scan-performance/spec.md
import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMemoKey } from "../src/memo-key.js";

const tempDir = () => mkdtempSync(join(tmpdir(), "opencode-redact-key-"));

describe("memo key file", () => {
  it("The key file is owner-only", () => {
    const defaultPath = join(process.env.XDG_DATA_HOME, "opencode", "opencode-redact", "memo.key");
    expect(loadMemoKey()).not.toBeNull();
    expect(statSync(defaultPath).mode & 0o077).toBe(0);

    const dir = tempDir();
    const path = join(dir, "nested", "memo.key");
    const created = loadMemoKey({ path });
    expect(statSync(path).mode & 0o077).toBe(0);
    expect(statSync(path).size).toBe(32);
    expect(readdirSync(join(dir, "nested"))).toEqual(["memo.key"]);
    expect(loadMemoKey({ path }).id).toBe(created.id);
  });

  it("An unsafe key file is not used", () => {
    const dir = tempDir();
    const path = join(dir, "memo.key");
    const { key } = loadMemoKey({ path });
    const log = vi.fn();

    chmodSync(path, 0o644);
    expect(loadMemoKey({ path, log })).toBeNull();
    expect(statSync(path).mode & 0o777).toBe(0o644);
    expect(readFileSync(path).equals(key)).toBe(true);
    chmodSync(path, 0o600);

    expect(loadMemoKey({ path, uid: process.getuid() + 1, log })).toBeNull();

    const link = join(dir, "link.key");
    symlinkSync(path, link);
    expect(loadMemoKey({ path: link, log })).toBeNull();
    expect(lstatSync(link).isSymbolicLink()).toBe(true);

    const pipe = join(dir, "pipe.key");
    execFileSync("mkfifo", [pipe]);
    expect(loadMemoKey({ path: pipe, log })).toBeNull();

    expect(log.mock.calls.every(([level]) => level === "warn")).toBe(true);
    expect(log).toHaveBeenCalledTimes(4);
    expect(loadMemoKey({ path }).key.equals(key)).toBe(true);
  });

  it("An unwritable key file disables persistence", () => {
    const dir = tempDir();
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "not a directory");
    const short = join(dir, "short.key");
    writeFileSync(short, "too short");
    expect(loadMemoKey({ path: join(blocker, "memo.key") })).toBeNull();
    expect(loadMemoKey({ path: short })).toBeNull();
    expect(loadMemoKey({ path: dir })).toBeNull();
    expect(loadMemoKey({ path: "relative/memo.key" })).toBeNull();
  });
});
