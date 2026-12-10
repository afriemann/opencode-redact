// spec: openspec/specs/scan-performance/spec.md
import { describe, it, expect, vi } from "vitest";

const versions = vi.hoisted(() => ({}));
vi.mock("node:module", () => ({
  createRequire: () =>
    Object.assign((specifier) => ({ version: versions[specifier.replace("/package.json", "")] ?? "1.0.0" }), { resolve: (specifier) => specifier }),
}));

const { computeFingerprint } = await import("../src/memo-fingerprint.js");

const base = { version: "1.0.0", disableHighEntropy: false, config: { rules: [{ id: "a" }] }, keyId: "key1" };
const fingerprint = (overrides = {}, installed = {}) => {
  for (const key of Object.keys(versions)) delete versions[key];
  Object.assign(versions, installed);
  return computeFingerprint({ ...base, ...overrides });
};

describe("rule-set fingerprint", () => {
  it("changes with every input of the fingerprint", () => {
    const reference = fingerprint();
    expect(reference).toMatch(/^[0-9a-f]{32}$/);
    expect(fingerprint()).toBe(reference);
    expect(fingerprint({ version: "1.0.1" })).not.toBe(reference);
    expect(fingerprint({ disableHighEntropy: true })).not.toBe(reference);
    expect(fingerprint({ keyId: "key2" })).not.toBe(reference);
    expect(fingerprint({ config: { rules: [{ id: "b" }] } })).not.toBe(reference);
  });

  it.each([
    "@secretlint/core",
    "@secretlint/config-loader",
    "@secretlint/secretlint-rule-preset-recommend",
    "@secretlint/profiler",
    "@secretlint/resolver",
    "@secretlint/types",
  ])("changes when the installed version of %s changes", (name) => {
    expect(fingerprint({}, { [name]: "2.0.0" })).not.toBe(fingerprint());
  });
});
