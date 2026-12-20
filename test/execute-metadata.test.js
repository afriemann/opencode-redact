// spec: openspec/specs/tool-output-redaction/spec.md

import { describe, it, expect, afterEach } from "vitest";
import { ENTROPY_FIXTURES } from "./entropy-fixtures.js";
import { RULE_FIXTURES } from "./fixtures.js";
import { loadV2 } from "./host.js";

const cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()();
});

const keyLike = ENTROPY_FIXTURES.find((f) => f.expectFinding && f.name.startsWith("base64 positive")).content;
const secret = RULE_FIXTURES.find((f) => f.rule === "privatekey").content;

describe("execute metadata display record", () => {
  it("Execute's nested-call display record is not scanned", async () => {
    const host = await loadV2();
    cleanups.push(host.cleanup);
    const toolCalls = [{ tool: "figma.use_figma", status: "completed", input: { fileKey: keyLike } }];
    const event = {
      tool: "execute",
      sessionID: "s1",
      status: "completed",
      result: { content: `leak=${secret}`, metadata: { toolCalls, note: `leak=${secret}` } },
    };
    await host.hooks["execute.after"](event);
    expect(event.result.metadata.toolCalls).toEqual(toolCalls);
    expect(event.result.metadata.note).not.toContain(secret);
    expect(event.result.content).not.toContain(secret);
  });

  it("still scans metadata.toolCalls for any other tool", async () => {
    const host = await loadV2();
    cleanups.push(host.cleanup);
    const event = {
      tool: "shell",
      sessionID: "s1",
      status: "completed",
      result: { content: "ok", metadata: { toolCalls: [{ input: { note: `leak=${secret}` } }] } },
    };
    await host.hooks["execute.after"](event);
    expect(JSON.stringify(event.result.metadata)).not.toContain(secret.slice(0, 40));
  });
});
