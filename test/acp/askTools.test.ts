import { describe, expect, it } from "vitest";
import { ReportedTools, subjectTool } from "../../src/acp/askTools";

const options = [
  { optionId: "y", name: "Allow", kind: "allow_once" },
  { optionId: "n", name: "Reject", kind: "reject_once" },
] as const;

describe("permission subjects", () => {
  it("gives a command the agent asks about before reporting it a card, closed if refused", () => {
    const t = subjectTool(new ReportedTools(), "s", "run-1", { title: "npm test", kind: "execute" });
    expect(t.open).toMatchObject({ t: "tool.upsert", toolCallId: "run-1", patch: { title: "npm test" } });
    expect(t.close({ outcome: "selected", optionId: "y" }, options)).toBeUndefined();
    expect(t.close({ outcome: "selected", optionId: "n" }, options)).toMatchObject({ patch: { status: "cancelled" } });
  });

  it("makes no card for a question or plan approval the agent never reports", () => {
    for (const kind of ["think", "switch_mode"] as const) {
      const t = subjectTool(new ReportedTools(), "s", `ask-${kind}`, { title: "Ready to code?", kind });
      expect(t.open).toBeUndefined();
      expect(t.close({ outcome: "selected", optionId: "n" }, options)).toBeUndefined();
    }
  });

  it("only patches a reported call and leaves closing it to the agent", () => {
    const reported = new ReportedTools();
    reported.note({ t: "tool.upsert", sessionId: "s", toolCallId: "e", patch: { title: "Edit", kind: "think" } });
    const t = subjectTool(reported, "s", "e", { kind: "think" });
    expect(t.open).toBeDefined();
    expect(t.close({ outcome: "cancelled" }, options)).toBeUndefined();
  });
});
