// Names the rule set a persisted redaction was produced under. Replaying an
// entry made by older detection would pin a missed secret in a long-lived
// session, so any change to the plugin, its detection code, the installed
// secretlint packages, the resolved rule configuration or the key yields a new
// fingerprint and the old entries are never read again.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const DETECTION_SOURCES = ["redact.js", "entropy-rule.js", "prescreen.js", "slicing.js", "secretlint.js"];
const FINGERPRINT_CHARS = 32;
const DIRECT_PACKAGES = ["@secretlint/core", "@secretlint/config-loader", "@secretlint/secretlint-rule-preset-recommend"];
// Dependencies of the engine, resolved from the config loader, which depends on
// all three: a strict package layout does not expose them to this plugin.
const ENGINE_PACKAGES = ["@secretlint/profiler", "@secretlint/resolver", "@secretlint/types"];

const sha256 = (...parts) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return hash.digest("hex");
};

const hashConfig = (config) => sha256(JSON.stringify(config, (_key, value) => (typeof value === "function" ? String(value) : value)));

/**
 * Installed versions of the secretlint engine, loader, preset and the engine
 * packages they run on: the patterns live in those packages, not in the
 * resolved configuration, and `^` ranges let them change under a fixed plugin
 * version.
 */
function dependencyVersions() {
  const own = createRequire(import.meta.url);
  const engine = createRequire(own.resolve("@secretlint/config-loader/package.json"));
  const versionOf = (load, name) => `${name}@${load(`${name}/package.json`).version}`;
  return [...DIRECT_PACKAGES.map((name) => versionOf(own, name)), ...ENGINE_PACKAGES.map((name) => versionOf(engine, name))];
}

const hashDetectionSources = () =>
  sha256(...DETECTION_SOURCES.map((name) => readFileSync(new URL(name, import.meta.url), "utf8")));

/** Throws when an input cannot be read; the caller then runs without persistence. */
export function computeFingerprint({ version, disableHighEntropy, config, keyId }) {
  return sha256(version, String(disableHighEntropy), hashDetectionSources(), dependencyVersions().join(","), hashConfig(config), keyId).slice(0, FINGERPRINT_CHARS);
}
