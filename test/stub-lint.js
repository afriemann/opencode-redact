import { vi } from "vitest";

export const SECRET = "secret-value-123";

/** A stub linter flagging every occurrence of SECRET. */
export function stubLint() {
  return vi.fn(async (text) => {
    const messages = [];
    let from = 0;
    for (;;) {
      const at = text.indexOf(SECRET, from);
      if (at < 0) break;
      messages.push({ ruleId: "stub", range: [at, at + SECRET.length] });
      from = at + SECRET.length;
    }
    return messages;
  });
}
