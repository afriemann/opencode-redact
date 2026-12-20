// spec: openspec/specs/plugin-configuration/spec.md

import { describe, it, expect, afterEach } from "vitest";
import { ENTROPY_FIXTURES } from "./entropy-fixtures.js";
import { RULE_FIXTURES } from "./fixtures.js";
import { loadV2 } from "./host.js";

const cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()();
});

const keyLike = ENTROPY_FIXTURES.find((f) => f.expectFinding && f.name.startsWith("base64 positive")).content;
const otherSecret = RULE_FIXTURES.find((f) => f.rule === "privatekey").content;

const callEvent = (name, input) => ({
  system: [],
  messages: [{ role: "assistant", content: [{ type: "tool-call", id: "1", name, input }] }],
});

async function run(fileConfig, ctxOptions, name = "figma", input = { fileKey: keyLike, note: otherSecret }) {
  const host = await loadV2({ _loadPluginConfigOverride: async () => fileConfig }, ctxOptions);
  cleanups.push(host.cleanup);
  const event = callEvent(name, input);
  await host.hooks.generate(event);
  return event.messages[0].content[0].input;
}

describe("allowToolInputs", () => {
  it("Listed argument passes while sibling is redacted", async () => {
    const input = await run({ disableHighEntropy: false, allowToolInputs: ["figma.fileKey"] });
    expect(input.fileKey).toBe(keyLike);
    expect(input.note).not.toContain(otherSecret);
  });

  it("matches any tool with a wildcard and still scans unlisted tools", async () => {
    const cfg = { disableHighEntropy: false, allowToolInputs: ["*.fileKey"] };
    expect((await run(cfg, {}, "other")).fileKey).toBe(keyLike);
    const unlisted = await run({ disableHighEntropy: false, allowToolInputs: ["figma.fileKey"] }, {}, "other");
    expect(unlisted.fileKey).not.toContain(keyLike);
  });

  it("Plugin options cannot add an allowance", async () => {
    const input = await run({ disableHighEntropy: false, allowToolInputs: [] }, { options: { allowToolInputs: ["figma.fileKey"] } });
    expect(input.fileKey).not.toContain(keyLike);
  });
});

describe("allowToolInputs robustness", () => {
  it("scans an own __proto__ key even when another field is allowed", async () => {
    const input = JSON.parse(`{"fileKey":"x","__proto__":"${otherSecret.replace(/\n/g, "\\n")}"}`);
    const out = await run({ disableHighEntropy: false, allowToolInputs: ["figma.fileKey"] }, {}, "figma", input);
    expect(Object.getOwnPropertyDescriptor(out, "__proto__")?.value).not.toContain(otherSecret);
  });

  it.each([
    ["array input", [otherSecret]],
    ["string input", otherSecret],
  ])("falls back to full scanning for %s", async (_n, input) => {
    const out = await run({ disableHighEntropy: false, allowToolInputs: ["figma.fileKey"] }, {}, "figma", input);
    expect(JSON.stringify(out)).not.toContain(otherSecret.slice(0, 40));
  });
});
