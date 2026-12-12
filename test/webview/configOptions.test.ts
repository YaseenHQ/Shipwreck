import { describe, expect, it } from "vitest";
import { getComposerConfig } from "../../webview/configOptions";
import type { ConfigOptionInfo } from "../../src/types";

const opt = (value: string, name: string) => ({ value, name });
const sel = (id: string, category: string, options: { value: string; name: string }[], currentValue: string): ConfigOptionInfo =>
  ({ id, name: id, category, type: "select", currentValue, options }) as ConfigOptionInfo;
const bool = (id: string, category: string, currentValue: boolean): ConfigOptionInfo =>
  ({ id, name: id, category, type: "boolean", currentValue }) as ConfigOptionInfo;

describe("composer config", () => {
  it("never treats an unknown category as the model or mode", () => {
    const c = getComposerConfig([sel("weird", "_custom", [opt("a", "A")], "a")], false);
    expect(c.primaryModel).toBeUndefined();
    expect(c.primaryMode).toBeUndefined();
    expect(c.primaryPills).toEqual([]);
  });

  it("takes the first option of a category and keeps the rest", () => {
    const opts = [sel("m1", "model", [opt("a", "A")], "a"), sel("m2", "model", [opt("b", "B")], "b")];
    expect(getComposerConfig(opts, false).primaryModel?.id).toBe("m1");
    expect(opts).toHaveLength(2);
  });

  it("lists model parameters of both kinds", () => {
    const c = getComposerConfig(
      [sel("m", "model", [opt("a", "A")], "a"), sel("temp", "model_config", [opt("1", "1")], "1"), bool("cache", "model_config", true)],
      false,
    );
    expect(c.modelParameters.map((o) => o.id)).toEqual(["temp", "cache"]);
  });

  it("prefers a mode option over the agent's legacy modes, and falls back to them", () => {
    const c = getComposerConfig([sel("mode", "mode", [opt("x", "X")], "x")], true);
    expect(c.primaryMode?.id).toBe("mode");
    expect(c.useLegacyModes).toBe(false);
    expect(getComposerConfig([], true).useLegacyModes).toBe(true);
    expect(getComposerConfig([], false).useLegacyModes).toBe(false);
  });

  it("shows primary pills in the agent's order", () => {
    const c = getComposerConfig(
      [sel("t", "thought_level", [opt("h", "High")], "h"), sel("m", "model", [opt("a", "A")], "a"), sel("mo", "mode", [opt("x", "X")], "x")],
      false,
    );
    expect(c.primaryPills.map((o) => o.id)).toEqual(["t", "m", "mo"]);
  });

  it("turns a collaboration mode with a plan choice into the plan toggle", () => {
    const c = getComposerConfig(
      [
        sel("mode", "mode", [opt("agent", "Auto review")], "agent"),
        sel("collaboration_mode", "collaboration_mode", [opt("default", "Default"), opt("plan", "Plan")], "plan"),
        sel("effort", "thought_level", [opt("low", "Low")], "low"),
      ],
      true,
    );
    expect(c.planToggle).toMatchObject({ option: { id: "collaboration_mode" }, planValue: "plan", offValue: "default", on: true });
    expect(c.traits).toEqual([]);
  });

  it("keeps a collaboration mode without a plan choice as a trait", () => {
    const c = getComposerConfig([sel("collaboration_mode", "collaboration_mode", [opt("a", "Pair"), opt("b", "Solo")], "a")], false);
    expect(c.planToggle).toBeUndefined();
    expect(c.traits.map((o) => o.id)).toEqual(["collaboration_mode"]);
  });
});
