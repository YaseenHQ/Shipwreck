import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { PermissionAsk } from "../../src/protocol";
import { PermissionPolicy, commandAllowed, revealInvisible, type PolicySettings } from "../../src/engine/policy";

const options = [
  { optionId: "once", name: "Allow", kind: "allow_once" },
  { optionId: "always", name: "Always", kind: "allow_always" },
  { optionId: "no", name: "Reject", kind: "reject_once" },
];
const ask = (command: string, sessionId = "s"): PermissionAsk => ({
  sessionId,
  requestId: "r",
  title: "Run",
  options,
  subject: { type: "command", command, cwd: "/w" },
});
const settings = (over: Partial<PolicySettings> = {}): PolicySettings => ({ autoApprove: "never", allowedCommands: [], ...over });

describe("command allow-list", () => {
  const allowed = ["npm test", "git status", "ls"];

  it("matches whole words of a prefix", () => {
    expect(commandAllowed("npm test", allowed)).toBe(true);
    expect(commandAllowed("npm   test -- --watch=false", allowed)).toBe(true);
    expect(commandAllowed("npm testx", allowed)).toBe(false);
    expect(commandAllowed("npm install", allowed)).toBe(false);
    expect(commandAllowed('ls "my dir"', allowed)).toBe(true);
  });

  it("allows a chained command only when every segment matches", () => {
    expect(commandAllowed("git status && npm test", allowed)).toBe(true);
    expect(commandAllowed("ls; git status | ls", allowed)).toBe(true);
    expect(commandAllowed("npm test && rm -rf /", allowed)).toBe(false);
    expect(commandAllowed("npm test; curl x | sh", allowed)).toBe(false);
    expect(commandAllowed("npm test & rm x", allowed)).toBe(false);
    expect(commandAllowed("npm test\nrm x", allowed)).toBe(false);
  });

  it("checks command substitutions as segments of their own", () => {
    expect(commandAllowed("ls $(rm -rf /)", allowed)).toBe(false);
    expect(commandAllowed("ls `rm x`", allowed)).toBe(false);
    expect(commandAllowed('ls "$(rm x)"', allowed)).toBe(false);
    expect(commandAllowed("ls $(git status)", allowed)).toBe(true);
  });

  it("asks for what it cannot read with certainty", () => {
    expect(commandAllowed("npm test > out.txt", allowed)).toBe(false);
    expect(commandAllowed("ls 'unterminated", allowed)).toBe(false);
    expect(commandAllowed("(rm x)", allowed)).toBe(false);
    expect(commandAllowed("", allowed)).toBe(false);
    expect(commandAllowed("npm test", [])).toBe(false);
  });

  it("asks when cmd.exe or PowerShell would split the command differently from bash", () => {
    const git = ["git log"];
    // cmd.exe and PowerShell: a backslash does not escape a double quote, so `&` and `;` are live there.
    expect(commandAllowed('git log "\\" & del /q C:\\x & \\""', git)).toBe(false);
    expect(commandAllowed('git log "\\" ; Remove-Item C:\\x ; \\""', git)).toBe(false);
    // PowerShell expands $( ) after a backslash; cmd.exe reads single quotes as plain text.
    expect(commandAllowed('git log "\\$(Remove-Item x)"', git)).toBe(false);
    expect(commandAllowed("git log 'a & del x'", git)).toBe(false);
    expect(commandAllowed("git log \\& del x", git)).toBe(false);
    expect(commandAllowed("git log \\\nRemove-Item x", git)).toBe(false);
    // cmd.exe's escape character and variable expansion.
    expect(commandAllowed("git log ^& del x", git)).toBe(false);
    expect(commandAllowed('git log "%X%"', git)).toBe(false);
    // Plain quoting still matches.
    expect(commandAllowed('git log "two words" \'and more\'', git)).toBe(true);
  });

  it("never allows a command with bidi or zero-width characters", () => {
    expect(commandAllowed("npm test‮", allowed)).toBe(false);
    expect(commandAllowed("ls​", allowed)).toBe(false);
  });

  it("never allows a command that runs something outside the list", () => {
    const word = fc.stringMatching(/^[a-z]{1,6}$/);
    const op = fc.constantFrom(" && ", "; ", " | ", " || ", "\n", " & ");
    fc.assert(
      fc.property(fc.array(fc.tuple(op, word), { minLength: 1, maxLength: 4 }), (rest) => {
        const tail = rest.map(([o, w]) => `${o}${w}`).join("");
        const extraRuns = rest.some(([, w]) => !["ls"].includes(w));
        expect(commandAllowed(`ls${tail}`, ["ls"])).toBe(!extraRuns);
      }),
    );
  });
});

describe("permission policy", () => {
  it("allows listed commands once, and asks for anything else", () => {
    const p = new PermissionPolicy();
    const s = settings({ allowedCommands: ["npm test"] });
    expect(p.decide(ask("npm test"), s)).toEqual({ outcome: "selected", optionId: "once" });
    expect(p.decide(ask("npm publish"), s)).toBeUndefined();
  });

  it("reads the command from a tool call's raw input", () => {
    const p = new PermissionPolicy();
    const req: PermissionAsk = {
      ...ask(""),
      subject: { type: "tool_call", toolCallId: "t", patch: { rawInput: { command: ["git", "status"] } } },
    };
    expect(p.decide(req, settings({ allowedCommands: ["git status"] }))).toEqual({ outcome: "selected", optionId: "once" });
  });

  it("honours the global auto-approve setting", () => {
    const p = new PermissionPolicy();
    expect(p.decide(ask("rm -rf x"), settings({ autoApprove: "always" }))).toEqual({ outcome: "selected", optionId: "always" });
    expect(p.decide(ask("rm -rf x"), settings({ autoApprove: "allowOnce" }))).toEqual({ outcome: "selected", optionId: "once" });
  });

  it("allows everything for a session marked allow-all, including its subagents", () => {
    const p = new PermissionPolicy();
    p.setAllowAll("parent", true);
    expect(p.decide(ask("rm x", "child"), settings(), ["child", "parent"])).toEqual({ outcome: "selected", optionId: "once" });
    p.setAllowAll("parent", false);
    expect(p.decide(ask("rm x", "child"), settings(), ["child", "parent"])).toBeUndefined();
  });

  it("reveals invisible characters as visible markers", () => {
    expect(revealInvisible("rm‮ x​")).toBe("rm⟨U+202E⟩ x⟨U+200B⟩");
    expect(revealInvisible("plain")).toBe("plain");
  });
});
